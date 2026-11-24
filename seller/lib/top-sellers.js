// "A big seller is on vacation": when a seller in the top 3 of the weekly leaderboard starts a vacation
// (lib/vacation.js → startVacation), every other seller gets a bot DM, and the desk home page shows a pop-up
// (market_settings 'top_vacation_alert', read by js/seller.js; one pop-up per alert, while the vacation lasts).
//
// The weekly leaderboard is the Sellers tab with "7 days": the same rule as api/admin/sellers.js — ranked by
// orders taken (CLAIMED + JOINED) in the last 7 days, then aircraft delivered; since market_settings
// 'stats_reset_at' at the earliest; Unranked sellers and Community Managers are not on it. Only sellers with
// at least one order taken or aircraft delivered in the week can be in the top 3.
import { admin, getSetting, setSetting, sendDM, accountName, SELLER_URL, EMBED_COLORS } from './server.js';
import { isCountedSeller } from './activity.js';

export const TOP_N = 3;
const WEEK = 7 * 864e5;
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

// [{ id, ordersTaken, aircraftSold, place }] for the top TOP_N of the weekly leaderboard.
export async function weeklyTop(db = admin(), now = Date.now()) {
    const resetAt = new Date(await getSetting('stats_reset_at', 0) || 0).getTime() || 0;
    const since = Math.max(now - WEEK, resetAt);
    const [events, sellers] = await Promise.all([
        all(() => db.from('order_events').select('order_id, kind, actor_id, filled, created_at')
            .in('kind', ['CLAIMED', 'JOINED', 'PROGRESS', 'FULFILLED', 'HANDOFF', 'RELEASED'])
            .order('created_at', { ascending: true }).order('id', { ascending: true })),
        db.from('sellers').select('*').then((r) => { if (r.error) throw r.error; return r.data || []; })
    ]);
    const ranked = new Map(sellers.filter((s) => !s.unranked && s.rank !== 'cm' && !s.community_manager).map((s) => [s.user_id, s]));
    const stats = new Map();
    const lastFilled = new Map();
    for (const e of events) {
        const prev = lastFilled.get(e.order_id) || 0;
        const filled = typeof e.filled === 'number' ? e.filled : prev;
        lastFilled.set(e.order_id, filled);
        if (!e.actor_id || !ranked.has(e.actor_id) || new Date(e.created_at).getTime() < since) continue;
        if (!stats.has(e.actor_id)) stats.set(e.actor_id, { id: e.actor_id, ordersTaken: 0, aircraftSold: 0 });
        const s = stats.get(e.actor_id);
        if (e.kind === 'CLAIMED' || e.kind === 'JOINED') s.ordersTaken++;
        if (e.kind === 'PROGRESS' || e.kind === 'FULFILLED') s.aircraftSold += filled - prev;
    }
    return [...stats.values()].filter((s) => s.ordersTaken > 0 || s.aircraftSold > 0)
        .sort((x, y) => y.ordersTaken - x.ordersTaken || y.aircraftSold - x.aircraftSold)
        .slice(0, TOP_N).map((s, i) => ({ ...s, place: i + 1 }));
}

// Called right after a vacation starts. Never throws (the vacation itself already went through).
export async function announceTopVacation(sellerRow, account, { now = Date.now() } = {}) {
    try {
        const db = admin();
        const top = await weeklyTop(db, now);
        const me = top.find((s) => s.id === sellerRow.user_id);
        if (!me) return { top: false };
        const name = accountName(account);
        const until = sellerRow.vacation_until;
        const alert = { id: `${sellerRow.user_id}:${sellerRow.vacation_from}`, sellerId: sellerRow.user_id, name,
            place: me.place, ordersTaken: me.ordersTaken, aircraftSold: me.aircraftSold, from: sellerRow.vacation_from, until, at: new Date(now).toISOString() };
        await setSetting('top_vacation_alert', alert, 'vacation');

        // Everyone else on the desk who sells: counted sellers (switched on, a seller rank, not Unranked).
        // sendDM skips sellers on vacation themselves and those who turned DMs off.
        const { data: sellers } = await db.from('sellers').select('*').eq('active', true);
        const others = (sellers || []).filter((s) => s.user_id !== sellerRow.user_id && isCountedSeller(s));
        const ids = others.map((s) => s.user_id);
        const { data: accounts } = ids.length ? await db.from('accounts').select('*').in('id', ids) : { data: [] };
        const back = new Date(until).toUTCString().replace(/:\d\d GMT$/, ' UTC');
        const results = { sent: 0 };
        for (const acc of accounts || []) {
            const r = await sendDM(acc, {
                title: `🏝️ A big seller is on vacation: lock in!`,
                description: `**${name}** (#${me.place} on this week's leaderboard, ${me.ordersTaken} ${me.ordersTaken === 1 ? 'order' : 'orders'} taken) is on vacation until **${back}**.\n\nThat's a lot of orders without their usual seller. Keep an eye on the open queue and take what you can deliver.\n\n> *"Whose gonna do the do the orders"*\n> -May`,
                color: EMBED_COLORS.request,
                url: SELLER_URL || undefined
            });
            results[r] = (results[r] || 0) + 1;
        }
        return { top: true, place: me.place, dms: results };
    } catch (err) {
        console.error('top-seller vacation alert failed:', err);
        return { top: null, error: err.message };
    }
}
