// POST /api/admin/sellers — seller performance, for admins only.
// Body: { days, sellerId, view }
//   days      7, 30, 90 or 0 (= all time)
//   sellerId  optional: one seller's details, plus every order they took in the period
//   view      'alliances': alliance statistics instead (lib/alliance-stats.js), for every seller
//             'coverage': admins only: which sellers have airlines in / sell to which division (lib/coverage.js)
//             'cup': the Sellers' Cup (lib/cup.js) with live scores, for every seller (also moves it forward)
//   action    admins only: 'cup-start' { name, roundDays, seedingDays, bracketSize, pairing, channelId },
//             'cup-cancel' { reason }, 'cup-disqualify' { sellerId },
//             'unrank' { sellerId, unranked, note }: move a seller off (or back onto) the leaderboard. Unranked
//             sellers are listed separately and are left out of the Sellers' Cup and the activity alerts.
//             'vacation-grant' { sellerId, days, note }: Lead Ambassador or Alliance Leader only (lib/vacation.js).
//             'seller-announce' { title, body } / 'seller-announce-delete' { id }: pop-up messages for every seller
//             (table seller_announcements; the desk shows each once as a pop-up, and as a banner until deleted).
//   Every seller, for themselves: view 'me' (their profile statistics and vacation, lib/profile.js),
//             action 'vacation-start' { days | all: true }, 'vacation-end', 'vacation-seen'.
//
// Worked out from the order timeline (order_events), so it can be limited to a period:
//   ordersTaken   times the seller took an order (CLAIMED)
//   ordersDone    times the seller's delivery update completed an order (FULFILLED)
//   aircraftSold  aircraft delivered by the seller: each delivery update records the order's new
//                 delivered total, so the increase since the previous update is what that seller sold
//                 (a correction downwards counts as negative)
//   saleValue     those aircraft × the order's average price per aircraft (exact for single-type orders)
import { allianceStats } from '../../lib/alliance-stats.js';
import { divisionCoverage } from '../../lib/coverage.js';
import { sellerProfile } from '../../lib/profile.js';
import { grantVacation, startVacation, endVacation, seenVacationNews, canGrantVacation, vacationView } from '../../lib/vacation.js';
import { advanceCup, cupView, startCup, cancelCup, disqualify, eligibleSellers, PAIRINGS } from '../../lib/cup.js';
import { admin, handler, requireUser, requireActiveSeller, requireAdminTraining, isAdminSeller, accountName, body, rateLimit, discordStanding, deskRank, getSetting, RANKS, HttpError } from '../../lib/server.js';

// Ranks come from Discord roles, but are normally only refreshed when that seller opens the desk.
// Opening the Sellers tab refreshes every role-based seller whose check is older than this, so the
// leaderboard always shows current ranks (and switches off anyone who lost all seller roles).
const REFRESH_MINUTES = 10;
const MAX_REFRESH = 60;   // Discord lookups per load, to stay well inside Discord's rate limits
async function refreshRanks(db, sellers, accounts) {
    const discordIdOf = new Map(accounts.map((a) => [a.id, a.discord_id]));
    const stale = sellers.filter((s) => s.active && discordIdOf.get(s.user_id) &&
        (!s.role_checked_at || Date.now() - new Date(s.role_checked_at).getTime() > REFRESH_MINUTES * 60e3)).slice(0, MAX_REFRESH);
    for (const s of stale) {
        const st = await discordStanding(discordIdOf.get(s.user_id));
        if (st === null) continue;                         // Discord didn't answer: leave as is
        const rank = deskRank(st);
        let patch;
        if (s.source === 'discord_role') {
            patch = rank ? { rank, market_admin: st.marketAdmin, role_checked_at: new Date().toISOString() } : { active: false };
        } else {
            // Added by hand: access stays; the look follows the roles (never 'admin' without the Market Admin role).
            patch = { rank: rank || (s.rank === 'admin' ? 'verified' : s.rank), market_admin: st.marketAdmin, role_checked_at: new Date().toISOString() };
        }
        const { error } = await db.from('sellers').update(patch).eq('user_id', s.user_id).eq('source', s.source);
        if (error) { console.warn('rank refresh failed:', error.message); continue; }
        Object.assign(s, patch);
    }
}

const PAGE = 1000;
async function all(query) {
    const rows = [];
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await query().range(from, from + PAGE - 1);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < PAGE) return rows;
    }
}

// List value of an order: every aircraft at 100% of its list price (same as orderListValue in js/ui.js). Orders
// without line list prices are worked back from the price level.
const listValueOf = (o) => (Array.isArray(o.items) ? o.items : []).reduce((sum, it) => {
    if (Number(it.listPriceUSD) > 0) return sum + Number(it.listPriceUSD) * (Number(it.qty) || 0);
    return sum + Math.round((Number(it.totalUSD) || 0) * 100 / (Number(it.pricePercent) || 100));
}, 0) || Number(o.total_usd) || 0;

export default handler(['POST'], async (req, res) => {
    const account = await requireUser(req);
    const me = await requireActiveSeller(account);
    await rateLimit('admin-stats:' + account.id, 60, 600);
    const input = body(req);
    const days = [7, 30, 90].includes(Number(input.days)) ? Number(input.days) : 0;
    // Alliance statistics: every seller. Seller performance: admins only.
    if (input.view === 'alliances') return res.json(await allianceStats(days));
    if (input.view === 'cup') {
        const cup = await advanceCup();
        const active = cup && ['seeding', 'running'].includes(cup.status);
        return res.json({ ok: true, ...(await cupView(cup)), now: new Date().toISOString(), pairings: PAIRINGS,
            eligible: me.is_admin && !active ? (await eligibleSellers()).length : undefined });
    }
    // Every seller: their own profile and vacation.
    if (input.view === 'me') return res.json(await sellerProfile(me, days));
    if (input.action === 'vacation-start') return res.json(await startVacation(account, input));
    if (input.action === 'vacation-end') return res.json(await endVacation(account));
    if (input.action === 'vacation-seen') return res.json(await seenVacationNews(account));
    if (!me.is_admin) throw new HttpError(403, 'Only admins can see seller performance or manage the Cup.');
    requireAdminTraining(me);
    if (input.view === 'coverage') return res.json(await divisionCoverage(days));
    if (input.action === 'vacation-grant') return res.json(await grantVacation(account, me, input));
    if (input.action === 'seller-announce' || input.action === 'seller-announce-delete') {
        const db = admin();
        const ready = (error) => { if (error) throw new HttpError(503, /seller_announcements|relation|schema cache/i.test(error.message || '') ? 'Seller announcements need a database update: re-run supabase/schema.sql.' : error.message); };
        if (input.action === 'seller-announce-delete') {
            const { error } = await db.from('seller_announcements').delete().eq('id', Number(input.id) || 0);
            ready(error);
            return res.json({ ok: true });
        }
        const text = String(input.body || '').trim().slice(0, 1500);
        if (!text) throw new HttpError(400, 'Write the message first.');
        const title = String(input.title || '').replace(/\s+/g, ' ').trim().slice(0, 100) || null;
        const { data, error } = await db.from('seller_announcements').insert({ title, body: text, created_by: account.id, created_by_name: accountName(account) }).select().single();
        ready(error);
        return res.json({ ok: true, announcement: data });
    }
    if (input.action === 'cup-start') return res.json({ ok: true, cup: await startCup(account, input) });
    if (input.action === 'cup-cancel') return res.json({ ok: true, cup: await cancelCup(account, input.reason) });
    if (input.action === 'cup-disqualify') return res.json({ ok: true, cup: await disqualify(account, input.sellerId) });
    if (input.action === 'unrank') {
        const id = typeof input.sellerId === 'string' && /^[0-9a-f-]{36}$/i.test(input.sellerId) ? input.sellerId : null;
        if (!id) throw new HttpError(400, 'Choose a seller.');
        const on = input.unranked === true;
        const why = String(input.note || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        const note = on ? `${why ? why + ' · ' : ''}unranked by ${accountName(account)} on ${new Date().toISOString().slice(0, 10)}` : null;
        const { data, error } = await admin().from('sellers').update({ unranked: on, unranked_note: note, activity_alert_at: null })
            .eq('user_id', id).select('user_id');
        if (error) throw new HttpError(503, 'Unranked needs a database update: re-run supabase/schema.sql.');
        if (!data?.length) throw new HttpError(404, 'That person is not on the seller list.');
        return res.json({ ok: true, unranked: on, note });
    }
    const one = typeof input.sellerId === 'string' && /^[0-9a-f-]{36}$/i.test(input.sellerId) ? input.sellerId : null;
    // A fresh start (e.g. the public launch): market_settings 'stats_reset_at' = when the leaderboard starts
    // counting. Older activity stays in the order timelines but no longer counts here, not even for "all time".
    const resetAt = new Date(await getSetting('stats_reset_at', 0) || 0).getTime() || 0;
    const since = Math.max(days ? Date.now() - days * 864e5 : 0, resetAt);
    const db = admin();

    const [events, orders, sellers] = await Promise.all([
        all(() => db.from('order_events').select('order_id, kind, actor_id, filled, created_at')
            .in('kind', ['CLAIMED', 'JOINED', 'PROGRESS', 'FULFILLED', 'HANDOFF', 'RELEASED'])
            .order('created_at', { ascending: true }).order('id', { ascending: true })),
        all(() => db.from('orders').select('id, serial, total_qty, total_usd, items, filled, seller_id, status, airline_name, alliance, airlines, buyer_name, created_at')),
        db.from('sellers').select('*').then((r) => { if (r.error) throw r.error; return r.data || []; })
    ]);
    const ids = [...new Set([...sellers.map((s) => s.user_id), ...events.map((e) => e.actor_id).filter(Boolean)])];
    const { data: accounts, error: accErr } = ids.length
        ? await db.from('accounts').select('id, display_name, discord_username, discord_id, avatar_url').in('id', ids)
        : { data: [] };
    if (accErr) throw accErr;
    await refreshRanks(db, sellers, accounts || []);

    const orderById = new Map(orders.map((o) => [o.id, o]));
    const stats = new Map();
    const row = (id) => {
        if (!stats.has(id)) stats.set(id, { ordersTaken: 0, ordersDone: 0, aircraftSold: 0, saleValue: 0, listValue: 0, lastActive: null });
        return stats.get(id);
    };
    const lastFilled = new Map();   // order id → delivered total after its latest update
    const taken = [];               // for one seller: [{ orderId, at }] orders they took in the period
    const deliveredOn = new Map();  // for one seller: order id → aircraft they delivered on it in the period
    for (const e of events) {
        const prev = lastFilled.get(e.order_id) || 0;
        const filled = typeof e.filled === 'number' ? e.filled : prev;
        lastFilled.set(e.order_id, filled);
        if (!e.actor_id) continue;
        const inPeriod = !since || new Date(e.created_at).getTime() >= since;
        if (!inPeriod) continue;
        const s = row(e.actor_id);
        s.lastActive = e.created_at;
        if (e.kind === 'CLAIMED' || e.kind === 'JOINED') {   // JOINED: took over part of an order
            s.ordersTaken++;
            if (e.actor_id === one) taken.push({ orderId: e.order_id, at: e.created_at });
        }
        if (e.kind === 'FULFILLED') s.ordersDone++;
        if (e.kind === 'PROGRESS' || e.kind === 'FULFILLED') {
            const delta = filled - prev;
            const o = orderById.get(e.order_id);
            s.aircraftSold += delta;
            if (e.actor_id === one) deliveredOn.set(e.order_id, (deliveredOn.get(e.order_id) || 0) + delta);
            if (o && o.total_qty > 0) {
                s.saleValue += Math.round(delta * (o.total_usd / o.total_qty));
                s.listValue += Math.round(delta * (listValueOf(o) / o.total_qty));   // at 100% list price
            }
        }
    }

    const sellerById = new Map(sellers.map((s) => [s.user_id, s]));
    const accById = new Map((accounts || []).map((a) => [a.id, a]));
    const list = ids
        .filter((id) => sellerById.has(id) || stats.has(id))
        .map((id) => {
            const s = sellerById.get(id);
            const a = accById.get(id);
            const st = stats.get(id) || row(id);
            return {
                id,
                name: a ? accountName(a) : 'Unknown account',
                discordUsername: a?.discord_username || null,
                avatarUrl: a?.avatar_url || null,
                isAdmin: isAdminSeller(s),
                marketAdmin: Boolean(s?.market_admin),
                rank: s?.rank || null,
                active: Boolean(s?.active),
                onList: Boolean(s),
                unranked: Boolean(s?.unranked),
                unrankedNote: s?.unranked_note || null,
                vacation: s ? (({ days, until, away }) => ({ days, until, away }))(vacationView(s)) : null,
                source: s?.source || null,
                inProgress: orders.filter((o) => o.seller_id === id && ['CLAIMED', 'PARTIAL'].includes(o.status)).length,
                ...st
            };
        })
        // Seller-desk actions only: drop buyers whose only events are their own orders.
        .filter((x) => (x.onList && x.rank !== 'cm') || x.ordersTaken || x.aircraftSold)   // Community Managers don't sell
        // Ranked by orders taken, then aircraft delivered (sale value is only shown, never ranked on:
        // it would favour sellers of expensive types).
        .sort((x, y) => y.ordersTaken - x.ordersTaken || y.aircraftSold - x.aircraftSold || x.name.localeCompare(y.name));

    const totals = list.reduce((t, x) => ({
        ordersTaken: t.ordersTaken + x.ordersTaken, ordersDone: t.ordersDone + x.ordersDone,
        aircraftSold: t.aircraftSold + x.aircraftSold, saleValue: t.saleValue + x.saleValue, listValue: t.listValue + x.listValue
    }), { ordersTaken: 0, ordersDone: 0, aircraftSold: 0, saleValue: 0, listValue: 0 });

    if (one) {
        const seller = list.find((x) => x.id === one);
        if (!seller) throw new HttpError(404, 'Seller not found.');
        const row = sellerById.get(one);
        const acc = accById.get(one);
        const latestTake = new Map();   // an order taken twice (after a hand-back) is listed once, latest take
        for (const t of taken) latestTake.set(t.orderId, t.at);
        const takenOrders = [...latestTake].map(([orderId, at]) => {
            const o = orderById.get(orderId);
            return o && {
                id: o.id, serial: o.serial, status: o.status, filled: o.filled, total_qty: o.total_qty, total_usd: o.total_usd,
                airline_name: o.airline_name, alliance: o.alliance, airlines: o.airlines, buyer_name: o.buyer_name,
                created_at: o.created_at, takenAt: at, deliveredBySeller: deliveredOn.get(orderId) || 0,
                stillTheirs: o.seller_id === one
            };
        }).filter(Boolean).sort((a, b) => b.takenAt.localeCompare(a.takenAt));
        return res.json({
            ok: true, days, canGrantVacation: canGrantVacation(me),
            seller: { ...seller, discordId: acc?.discord_id || null, addedAt: row?.added_at || null,
                roleCheckedAt: row?.role_checked_at || null, note: row?.note || null },
            orders: takenOrders
        });
    }

    res.json({ ok: true, days, sellers: list, totals, canGrantVacation: canGrantVacation(me), statsSince: resetAt ? new Date(resetAt).toISOString() : null, generatedAt: new Date().toISOString() });
});
