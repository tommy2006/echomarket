// Server helpers shared by every /api function of BOTH apps.
// Source of truth: shared/lib/server.js. Run "npm run sync" at the repo root after editing;
// it copies this file to buyer/lib and seller/lib (each Vercel project only sees its own folder).
import { createClient } from '@supabase/supabase-js';
import { APP } from './site.js';
import { DM_LANGS, EN, forLang, dmText } from './dm-i18n.js';
export { EN, discordDate } from './dm-i18n.js';

const env = (...names) => names.map((n) => process.env[n]).find(Boolean) || '';

// Supabase. New projects issue "publishable" + "secret" keys; older ones "anon" + "service_role".
// Either pair works. The NEXT_PUBLIC_* names are what Vercel's Supabase integration creates.
export const SUPABASE_URL = env('SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL');
export const SUPABASE_PUBLIC_KEY = env('SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_ANON_KEY',
    'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'NEXT_PUBLIC_SUPABASE_ANON_KEY');
const SUPABASE_SECRET_KEY = env('SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY');

// Public addresses of the two apps. This app's own address is detected on Vercel;
// the other app's address comes from BUYER_URL / SELLER_URL (set both in both Vercel projects).
const OWN_URL = process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '';
const clean = (u) => (u || '').replace(/\/$/, '');
export { APP };
export const BUYER_URL = clean(env('BUYER_URL') || (APP === 'buyer' ? OWN_URL : ''));
export const SELLER_URL = clean(env('SELLER_URL') || (APP === 'seller' ? OWN_URL : ''));

let adminClient = null;
// Secret-key client: bypasses Row Level Security. Server-side only, never sent to browsers.
export function admin() {
    if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
        throw new HttpError(500, 'Server is not configured: SUPABASE_URL / SUPABASE_SECRET_KEY are missing in this Vercel project. Open /api/health for details.');
    }
    if (!adminClient) {
        adminClient = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
            auth: { persistSession: false, autoRefreshToken: false }
        });
    }
    return adminClient;
}

export class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

// Wraps a handler: JSON errors, no caching, method check.
export function handler(methods, fn) {
    return async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!methods.includes(req.method)) {
            res.setHeader('Allow', methods.join(', '));
            return res.status(405).json({ ok: false, error: 'Method not allowed' });
        }
        try {
            await fn(req, res);
        } catch (err) {
            const status = err instanceof HttpError ? err.status : 500;
            if (status >= 500) console.error(err);
            // Our own errors (HttpError) are written for players. Anything else (database, Discord, bugs) can
            // reveal internals, so the browser only gets a generic message; the details are in the Vercel logs.
            const message = err instanceof HttpError ? err.message : 'Something went wrong on the server. Try again in a moment.';
            res.status(status).json({ ok: false, error: message });
        }
    };
}

// Reads "Authorization: Bearer <supabase access token>" and returns the account row.
export async function requireUser(req) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) throw new HttpError(401, 'Please sign in.');

    const db = admin();
    const { data, error } = await db.auth.getUser(token);
    if (error || !data?.user) throw new HttpError(401, 'Your session has expired. Please sign in again.');

    const { data: account } = await db.from('accounts').select('*').eq('id', data.user.id).maybeSingle();
    if (!account) throw new HttpError(403, 'Market account not found. Sign out and sign in with Discord again.');

    // SECURITY: who someone is on Discord comes only from their Discord login (auth identities, written by
    // Supabase during OAuth). user_metadata is editable by the user, so it is never used. If the stored row
    // disagrees (an account tampered with before the schema fix), trust the login and repair the row.
    const identity = discordIdentity(data.user);
    if (account.discord_id !== identity.id) {
        console.warn(`Account ${account.id}: stored Discord ID ${account.discord_id} != login ${identity.id}. Using the login.`);
        if (identity.id) await db.from('accounts').update({ discord_id: null }).eq('discord_id', identity.id).neq('id', account.id);
        await db.from('accounts').update({ discord_id: identity.id }).eq('id', account.id);
        account.discord_id = identity.id;
        // Seller access that came from the borrowed ID's Discord role is gone until the real one has the role.
        await db.from('sellers').update({ active: false }).eq('user_id', account.id).eq('source', 'discord_role');
    }
    if (identity.name) account.display_name = identity.name;
    if (identity.username) account.discord_username = identity.username;
    return account;
}

// The Discord account a Supabase user signed in with. Only fields Supabase sets during the OAuth login.
export function discordIdentity(user) {
    const ident = (user?.identities || []).find((i) => i.provider === 'discord');
    const d = ident?.identity_data || {};
    const id = String(d.provider_id || d.sub || ident?.id || '').trim();
    return {
        id: /^\d{5,25}$/.test(id) ? id : null,
        name: d.custom_claims?.global_name || d.full_name || d.name || null,
        username: d.user_name || d.name || d.full_name || null
    };
}

// Per-account rate limit, counted in the database (public.hit_rate_limit). Throws 429 when over.
// If the database function isn't installed yet (schema not re-run), it lets the request through.
export async function rateLimit(key, max, seconds, message = 'Too many tries. Wait a few minutes and try again.') {
    const { data, error } = await admin().rpc('hit_rate_limit', { p_key: key, p_max: max, p_seconds: seconds });
    if (error) { console.warn('rate limit unavailable:', error.message); return; }
    if (data === false) throw new HttpError(429, message);
}

// Seller ranks (Echo hierarchy): 'lead' = Lead Ambassador, 'ambassador' = Ambassador,
// 'verified' = Verified Seller, plus 'admin' = Market Admin without any seller role (a black-and-white
// look on the seller desk) and 'cm' = Community Manager without any seller role (lime look, no selling).
// Admins: Market Admins (Discord role, sellers.market_admin), Lead Ambassadors, and anyone made admin by hand
// (sellers.is_admin, see SETUP.md 8.2). Community Managers (sellers.community_manager) are below admin: they get
// the Theft reports, Alliances, Moderation and Community tools, not the Sellers tab or the Cup.
export const RANKS = ['lead', 'ambassador', 'verified'];
export const isAdminSeller = (row) => Boolean(row && (row.is_admin || row.rank === 'lead' || row.market_admin));
export const isCommunityManager = (row) => Boolean(row && (row.community_manager || row.rank === 'cm'));
// Admins and Community Managers: the buyer-facing tools (moderation, community, every theft report).
export const isStaff = (row) => Boolean(row && (row.is_admin || isCommunityManager(row)));
// Taking and delivering orders: everyone on the desk except a Community Manager with no seller role.
export const canSell = (row) => Boolean(row && row.rank !== 'cm');
// Seller desk rank from Discord standing: the highest seller role, else 'admin' for a Market Admin, else
// 'cm' for a Community Manager; false = no access through roles.
export const deskRank = (st) => (st ? st.rank || (st.marketAdmin ? 'admin' : st.communityManager ? 'cm' : false) : null);

export async function getSeller(accountId) {
    const { data } = await admin().from('sellers').select('*').eq('user_id', accountId).maybeSingle();
    return data && data.active ? { ...data, is_admin_manual: data.is_admin, is_admin: isAdminSeller(data), is_cm: isCommunityManager(data) } : null;
}

// For seller ACTIONS: like getSeller(), but checked with Discord on EVERY action. Anyone no longer in the
// Echo server (left or banned) is refused; people who are sellers because of their Discord role must still
// have that role, and losing it switches the seller off immediately. If Discord can't be reached, a role
// check from the last hour still counts.
export async function requireActiveSeller(account) {
    const seller = await getSeller(account.id);
    if (!seller) throw new HttpError(403, 'You are not on the seller list.');
    const st = account.discord_id ? await discordStanding(account.discord_id) : null;
    if (st && !st.inGuild && MEMBERSHIP_CHECK) {
        await admin().from('accounts').update({ in_guild: false, guild_checked_at: new Date().toISOString() }).eq('id', account.id);
        throw new HttpError(403, 'You are no longer a member of the Echo Alliances Discord server, so you cannot use the seller desk.');
    }
    seller.standing = st;   // this check's Discord standing (null = Discord didn't answer), e.g. for vacation grants
    if (seller.source !== 'discord_role') return seller;
    const age = seller.role_checked_at ? Date.now() - new Date(seller.role_checked_at).getTime() : Infinity;
    if (!account.discord_id) {
        await admin().from('sellers').update({ active: false }).eq('user_id', account.id).eq('source', 'discord_role');
        throw new HttpError(403, 'You are not on the seller list.');
    }
    const rank = deskRank(st);
    if (rank === false) {
        await admin().from('sellers').update({ active: false }).eq('user_id', account.id).eq('source', 'discord_role');
        throw new HttpError(403, 'You no longer have a seller, Market Admin or Community Manager role on Discord, so your seller desk access was switched off.');
    }
    if (rank === null) {
        if (age < 60 * 60e3) return seller;
        throw new HttpError(503, "Couldn't confirm your seller role with Discord right now. Try again in a minute.");
    }
    await markRoleChecked(account.id, rank, st.marketAdmin, st.communityManager);
    const row = { ...seller, rank, market_admin: st.marketAdmin, community_manager: st.communityManager };
    return { ...row, is_admin: isAdminSeller({ ...row, is_admin: seller.is_admin_manual }), is_cm: isCommunityManager(row) };
}

// Admins (Market Admins, Lead Ambassadors, admins added by hand) use the admin tools only after the admin training in
// the sellers' welcome (seller/lib/training.js). Older databases (no admin_training_at column): no gate.
export function requireAdminTraining(seller) {
    if (isAdminSeller(seller) && 'admin_training_at' in seller && !seller.admin_training_at) {
        throw new HttpError(403, `Finish the admin training first (a few short videos): ${SELLER_URL || ''}/welcome.html`);
    }
}

// ---------------- Vacation (seller/lib/vacation.js): a seller on vacation gets nothing from the bot.
export const onVacation = (row, now = Date.now()) => Boolean(row?.vacation_until && new Date(row.vacation_until).getTime() > now);
// Which of these market account ids are sellers on vacation right now. Never throws (older database: none).
export async function vacationingIds(ids) {
    const list = [...new Set((ids || []).filter(Boolean))];
    if (!list.length) return new Set();
    const { data, error } = await admin().from('sellers').select('user_id, vacation_until').in('user_id', list)
        .gt('vacation_until', new Date().toISOString());
    return new Set(error ? [] : (data || []).map((r) => r.user_id));
}
async function accountOnVacation(account) {
    let id = account?.id;
    if (!id && account?.discord_id) {
        const { data } = await admin().from('accounts').select('id').eq('discord_id', account.discord_id).maybeSingle();
        id = data?.id;
    }
    return id ? (await vacationingIds([id])).has(id) : false;
}
// Records a successful role check: the rank, Market Admin and Community Manager flags the Discord roles give.
export async function markRoleChecked(accountId, rank, marketAdmin, communityManager) {
    const patch = {
        role_checked_at: new Date().toISOString(),
        ...([...RANKS, 'admin', 'cm'].includes(rank) ? { rank } : {}),
        ...(typeof marketAdmin === 'boolean' ? { market_admin: marketAdmin } : {}),
        ...(typeof communityManager === 'boolean' ? { community_manager: communityManager } : {})
    };
    const { error } = await admin().from('sellers').update(patch).eq('user_id', accountId);
    if (error) console.warn('role check not saved (re-run schema.sql?):', error.message);
}

export function accountName(account) {
    return account.display_name || account.discord_username || 'Unknown';
}

export function body(req) {
    if (req.body && typeof req.body === 'object') return req.body;
    try { return JSON.parse(req.body || '{}'); } catch { return {}; }
}

export function cleanText(value, max = 500) {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export async function loadOrder(orderId) {
    const { data, error } = await admin().from('orders').select('*').eq('id', orderId).maybeSingle();
    if (error) throw error;
    if (!data) throw new HttpError(404, `Order ${orderId} not found.`);
    return data;
}

export async function addEvent(order, kind, actor, extra = {}) {
    const { error } = await admin().from('order_events').insert({
        order_id: order.id,
        buyer_id: order.buyer_id,
        kind,
        actor_id: actor?.id || null,
        actor_name: actor ? accountName(actor) : 'System',
        filled: extra.filled ?? null,
        message: extra.message || null
    });
    if (error) console.error('addEvent failed:', error.message);
}

// Order lines with per-type delivery. Each line carries:
//   filled  aircraft of that type delivered so far
//   locked  delivered before the current seller took over (they cannot lower it)
// Orders from before per-type delivery only have a total, so it is spread over the lines in order.
export function orderItems(order) {
    const items = Array.isArray(order.items) ? order.items : [];
    const hasPerLine = items.some((it) => typeof it.filled === 'number');
    let rest = hasPerLine ? 0 : Number(order.filled) || 0;
    return items.map((it) => {
        let filled = Number(it.filled);
        if (!hasPerLine) { filled = Math.min(it.qty, rest); rest -= filled; }
        filled = Math.max(0, Math.min(it.qty, Math.floor(filled) || 0));
        const locked = Math.max(0, Math.min(filled, Math.floor(Number(it.locked)) || 0));
        return { ...it, filled, locked };
    });
}
export const sumFilled = (items) => items.reduce((s, it) => s + it.filled, 0);

// Take over: once an order has been taken for TAKEOVER_HOURS without being fully delivered, other sellers
// can join it. The order's seller stays on it; each seller records only the aircraft they listed in-game,
// so the buyer knows exactly how many to buy from whom.
export const TAKEOVER_HOURS = 12;
export const MAX_HELPERS = 3;
// Sellers who joined an order: [{ seller_id, seller_name, seller_airline_id, seller_airline_name, seller_alliance, joined_at, items: [n per line] }]
export const orderHelpers = (order) => (Array.isArray(order.helpers) ? order.helpers : []).filter((h) => h && h.seller_id);
// Who listed how many of each aircraft type: earlier sellers, the order's seller, and sellers who joined.
//   role 'earlier' | 'seller' | 'helper', items: [n per line] (null for very old hand-offs: total only)
export function deliveryShares(order) {
    const items = orderItems(order);
    const helpers = orderHelpers(order);
    const counts = (arr) => items.map((it, i) => Math.max(0, Math.min(it.qty, Math.floor(Number(arr?.[i])) || 0)));
    const helperSum = items.map((_, i) => helpers.reduce((sum, h) => sum + (Math.floor(Number(h.items?.[i])) || 0), 0));
    const shares = (Array.isArray(order.previous_sellers) ? order.previous_sellers : []).map((p) => ({
        role: 'earlier', sellerId: p.seller_id, name: p.seller_name, airline: p.seller_airline_name, alliance: p.seller_alliance,
        items: Array.isArray(p.items) ? counts(p.items) : null, total: Number(p.delivered) || 0
    }));
    if (order.seller_id) shares.push({
        role: 'seller', sellerId: order.seller_id, name: order.seller_name, airline: order.seller_airline_name, alliance: order.seller_alliance,
        items: items.map((it, i) => Math.max(0, it.filled - it.locked - helperSum[i]))
    });
    helpers.forEach((h) => shares.push({
        role: 'helper', sellerId: h.seller_id, name: h.seller_name, airline: h.seller_airline_name, alliance: h.seller_alliance, items: counts(h.items)
    }));
    shares.forEach((sh) => { if (sh.items) sh.total = sh.items.reduce((a, b) => a + b, 0); });
    return shares;
}
// "2× Airbus A320neo, 1× Boeing 777-9" (or "nothing listed yet").
export function shareText(order, share) {
    if (!share.items) return `${share.total} aircraft`;
    const items = orderItems(order);
    const parts = share.items.map((n, i) => (n > 0 ? `${n}× ${items[i].model}` : null)).filter(Boolean);
    return parts.length ? parts.join(', ') : 'nothing listed yet';
}
// One line per seller for Discord: "**Airline** (Alliance): 2× A320neo". Only when 2+ sellers are involved.
// minSellers 1: also when a single seller delivered (missing-plane reports).
export function sharesLines(order, minSellers = 2) {
    const shares = deliveryShares(order).filter((sh) => sh.role !== 'earlier' || sh.total > 0);
    if (!shares.length || shares.length < minSellers) return null;
    return shares.map((sh) => `**${md(sh.airline || sh.name)}**${sh.alliance ? ` (${md(sh.alliance)})` : ''}${sh.role === 'earlier' ? ' _(earlier)_' : sh.role === 'helper' ? ' _(also delivering)_' : ''}: ${shareText(order, sh)}`).join('\n').slice(0, 1000);
}

const usd = (n) => '$' + Number(n || 0).toLocaleString('en-US');
// Player-typed text shown on Discord: escape markdown so nobody can post masked links ([text](url)),
// fake formatting or mentions inside an official Echo Market message.
// Discord turns "https://…", "www.…" and "discord.gg/…" into clickable links even inside embeds.
// An invisible zero-width space after "://" and after dots between letters stops that, so player text
// (airline names, notes, reasons) always shows as plain text. Use plain() where markdown isn't parsed
// (embed titles), md() everywhere else.
export const plain = (value) => String(value ?? '')
    .replace(/:\/\//g, ':\u200b//')
    .replace(/([A-Za-z0-9])\.(?=[A-Za-z0-9])/g, '$1.\u200b')
    .replace(/@/g, '@\u200b');
export const md = (value) => plain(value).replace(/([\\*_~`|>\[\]()#<-])/g, '\\$1');
// All buyer airlines an order may be delivered to (older orders: just the one).
export function orderAirlines(order) {
    const list = Array.isArray(order.airlines) ? order.airlines.filter((a) => a && a.name) : [];
    return list.length ? list : [{ id: order.airline_id, name: order.airline_name, alliance: order.alliance }];
}
const airlineList = (order) => orderAirlines(order).map((a) => `**${md(a.name)}**${a.alliance ? ` (${md(a.alliance)})` : ''}`);
// "#42 · ECH-1A2B3C4D": the order's serial number (counts up from 1) plus its code.
export const orderRef = (order) => (order.serial ? `#${order.serial} · ${order.id}` : order.id);

// =====================================================================
//  Discord channel messages (webhooks) — one message per order, moved
//  between channels as its status changes.
// =====================================================================
const FALLBACK_WEBHOOK = env('DISCORD_WEBHOOK_URL');
export const WEBHOOKS = {
    request: env('DISCORD_WEBHOOK_REQUEST') || FALLBACK_WEBHOOK,
    progress: env('DISCORD_WEBHOOK_PROGRESS', 'DISCORD_WEBHOOK_PARTIAL') || FALLBACK_WEBHOOK,
    fulfilled: env('DISCORD_WEBHOOK_FULFILLED') || FALLBACK_WEBHOOK
};
const SELLER_ROLE_ID = env('DISCORD_ROLE_ID');
// The role pinged for new orders: the bot-managed "Order Pings" role when set (sellers on vacation don't have it,
// see seller/lib/discord-sync.js), otherwise DISCORD_ROLE_ID.
export const PING_ROLE_ID = env('DISCORD_ORDER_PINGS_ROLE_ID') || SELLER_ROLE_ID;

// Embed side-bar colours, used for channel posts and DMs alike.
// Black is 0x010101: Discord treats 0x000000 as "no colour" and would show its default grey.
export const EMBED_COLORS = {
    request: 0xFFFFFF,     // new / back in the queue: white
    progress: 0x808080,    // taken / partly delivered: grey, halfway between black and white
    fulfilled: 0x010101,   // fully delivered: black
    declined: 0xED4245,    // declined for everyone: Discord red
    cancelled: 0x64748B
};
const STATUS_META = {
    PENDING:   { label: '⏳ Waiting for a seller', color: EMBED_COLORS.request,   channel: 'request' },
    CLAIMED:   { label: '🤝 Taken by a seller',    color: EMBED_COLORS.progress,  channel: 'progress' },
    PARTIAL:   { label: '🟡 Partially delivered',  color: EMBED_COLORS.progress,  channel: 'progress' },
    FULFILLED: { label: '✅ Fulfilled',            color: EMBED_COLORS.fulfilled, channel: 'fulfilled' },
    CANCELLED: { label: '✖️ Cancelled by buyer',   color: EMBED_COLORS.cancelled, channel: null },
    DECLINED:  { label: '⛔ Declined',             color: EMBED_COLORS.declined,  channel: null }
};

function buildEmbed(order, title, flag, declines = []) {
    const handoff = order.status === 'PENDING' && order.filled > 0;
    const meta = handoff ? { ...STATUS_META.PENDING, label: '🔁 Partly delivered — needs a new seller' } : (STATUS_META[order.status] || STATUS_META.PENDING);
    const items = orderItems(order);
    const fields = [
        { name: 'Order', value: orderRef(order), inline: true },
        { name: orderAirlines(order).length > 1 ? 'Deliver to any of' : 'Buyer airline', value: airlineList(order).join('\n').slice(0, 1000), inline: true },
        { name: 'Buyer', value: /^\d+$/.test(order.buyer_discord_id || '') ? `<@${order.buyer_discord_id}>` : md(order.buyer_name || '-'), inline: true },
        {
            name: `Aircraft (${items.length} type${items.length === 1 ? '' : 's'})`,
            value: items.map((it) => `• **${it.qty}×** ${it.model} @ ${it.pricePercent}% — ${usd(it.totalUSD)}${it.note ? `\n  _${md(it.note)}_` : ''}`)
                .join('\n').slice(0, 1000) || '-',
            inline: false
        },
        { name: 'Total', value: usd(order.total_usd), inline: true },
        { name: 'Delivered', value: `${order.filled} / ${order.total_qty}`, inline: true },
        { name: 'Status', value: meta.label, inline: true }
    ];
    const listed = sharesLines(order);
    if (listed) {
        fields.push({ name: 'Listed by each seller', value: listed, inline: false });
    } else if (order.seller_airline_name) {
        fields.push({ name: 'Seller', value: `${md(order.seller_airline_name)}${order.seller_alliance ? ` (${md(order.seller_alliance)})` : ''} — ${md(order.seller_name || '')}`, inline: false });
    }
    const prev = Array.isArray(order.previous_sellers) ? order.previous_sellers : [];
    if (prev.length && !listed) {
        fields.push({ name: 'Earlier sellers', value: prev.map((p) => `${md(p.seller_airline_name)} — ${p.delivered} delivered`).join('\n').slice(0, 1000), inline: false });
    }
    if (declines.length && order.status === 'PENDING') {
        fields.push({ name: `Passed by ${declines.length} seller${declines.length === 1 ? '' : 's'}`, value: declines.map((d) => md(d.seller_name)).join(', ').slice(0, 1000), inline: false });
    }
    if (order.buyer_note) fields.push({ name: '📝 Buyer note', value: md(order.buyer_note).slice(0, 1000), inline: false });
    if (order.seller_note) fields.push({ name: '🔖 Seller note', value: md(order.seller_note).slice(0, 1000), inline: false });
    if (order.closed_reason) fields.push({ name: 'Reason', value: md(order.closed_reason).slice(0, 1000), inline: false });
    if (flag && flag.status !== 'NORMAL') {
        fields.push({ name: flag.status === 'BLACKLISTED' ? '🚫 BLACKLISTED' : '🚩 SUSPICIOUS', value: md(flag.reason || '-').slice(0, 900) + `\n— ${md(flag.flagged_by)}`, inline: false });
    }
    return {
        title,
        url: SELLER_URL ? `${SELLER_URL}/#${order.id}` : undefined,
        color: meta.color,
        fields,
        footer: { text: `Echo Market • ${orderRef(order)}` },
        timestamp: new Date().toISOString()
    };
}

async function webhookCall(url, method, payload) {
    try {
        let res;
        // Rate limited (e.g. a seller taking many orders at once): wait as Discord asks (up to 5 s) and retry twice.
        for (let attempt = 0; attempt < 3; attempt++) {
            res = await fetch(url, {
                method,
                headers: payload ? { 'Content-Type': 'application/json' } : undefined,
                body: payload ? JSON.stringify(payload) : undefined
            });
            if (res.status !== 429 || attempt === 2) break;
            const data = await res.json().catch(() => ({}));
            const wait = Number(data.retry_after ?? res.headers.get('retry-after')) || 1;
            await new Promise((r) => setTimeout(r, Math.min(5, wait) * 1000 + 100));
        }
        if (!res.ok) return null;
        return method === 'DELETE' ? {} : await res.json().catch(() => ({}));
    } catch (err) {
        console.error(`Discord webhook ${method} failed:`, err.message);
        return null;
    }
}

// A one-off post in the new-orders channel (DISCORD_WEBHOOK_REQUEST), optionally pinging the seller role.
// Returns true when posted. Never throws.
export async function postToSellers({ title, description, color = EMBED_COLORS.request, url, fields = [] }, { pingRole = false } = {}) {
    if (!WEBHOOKS.request) return false;
    const ping = pingRole && PING_ROLE_ID;
    const posted = await webhookCall(WEBHOOKS.request, 'POST', {
        content: ping ? `<@&${PING_ROLE_ID}> ${title}` : undefined,
        embeds: [{ title, description, color, url, fields, timestamp: new Date().toISOString() }],
        allowed_mentions: { parse: [], roles: ping ? [PING_ROLE_ID] : [], users: [] }
    });
    return Boolean(posted);
}

// Posts / edits / moves the order's Discord message to match its current status.
// Never throws: Discord being down must not break the order itself.
// Shown to sellers (Discord post and seller desk) on orders from buyers on the alert list.
export const CAUTION_TEXT = 'This buyer is on the alert list. Be cautious and check with the admins if necessary when taking this order.';
export async function syncDiscord(order, title, { pingSellers = false } = {}) {
    try {
        const meta = STATUS_META[order.status] || STATUS_META.PENDING;
        const target = meta.channel;
        const current = order.discord_channel;
        const msgId = order.discord_message_id;

        const { data: flag } = await admin().from('order_flags').select('*').eq('order_id', order.id).maybeSingle();
        const { data: declines } = await admin().from('order_declines').select('seller_name').eq('order_id', order.id);
        // Buyer on the alert list (admins / Lead Ambassadors): the post says to be careful, with the alert-list entry
        // in full (reason, who added it, when). The buyer never sees it.
        const { data: alert } = await admin().from('order_alerts').select('order_id, discord_id').eq('order_id', order.id).maybeSingle();
        const alertDiscordId = alert && (alert.discord_id || order.buyer_discord_id);
        const { data: entry } = alertDiscordId
            ? await admin().from('watchlist').select('reason, added_by_name, created_at').eq('discord_id', alertDiscordId).maybeSingle()
            : { data: null };
        const ping = pingSellers && PING_ROLE_ID;
        const embed = buildEmbed(order, title, flag, declines || []);
        if (alert && !['FULFILLED', 'CANCELLED', 'DECLINED'].includes(order.status)) {
            const since = entry && new Date(entry.created_at).toISOString().slice(0, 10);
            const why = entry ? `\n**Reason:** ${md(entry.reason)}\n— on the alert list since ${since}${entry.added_by_name ? `, added by ${md(entry.added_by_name)}` : ''}` : '';
            embed.fields.unshift({ name: '⚠️ Caution: buyer on the alert list', value: (CAUTION_TEXT + why).slice(0, 1024), inline: false });
            embed.color = EMBED_COLORS.declined;
        }
        const payload = {
            content: ping ? `<@&${PING_ROLE_ID}> ${alert ? '⚠️ ' : ''}${title}` : undefined,
            embeds: [embed],
            allowed_mentions: { parse: [], roles: ping ? [PING_ROLE_ID] : [], users: [] }
        };

        // Same channel → edit in place (a ping needs a fresh message, so repost then).
        if (msgId && current && current === target && WEBHOOKS[target] && !ping) {
            const edited = await webhookCall(`${WEBHOOKS[target]}/messages/${msgId}`, 'PATCH', payload);
            if (edited) return;
        }
        // Remove the old message (different channel, closed order, or failed edit).
        if (msgId && current && WEBHOOKS[current]) {
            await webhookCall(`${WEBHOOKS[current]}/messages/${msgId}`, 'DELETE');
        }
        let newId = null;
        if (target && WEBHOOKS[target]) {
            const posted = await webhookCall(`${WEBHOOKS[target]}?wait=true`, 'POST', {
                username: 'Echo Market',
                avatar_url: (BUYER_URL || SELLER_URL) ? `${BUYER_URL || SELLER_URL}/echo_logo.png` : undefined,
                ...payload
            });
            newId = posted?.id || null;
        }
        await admin().from('orders')
            .update({ discord_channel: newId ? target : null, discord_message_id: newId })
            .eq('id', order.id);
    } catch (err) {
        console.error('syncDiscord failed:', err.message);
    }
}

// =====================================================================
//  Discord DMs to buyers (via a bot). Needs DISCORD_BOT_TOKEN, and the
//  bot must be in the same Discord server as the buyer.
// =====================================================================
const BOT_TOKEN = env('DISCORD_BOT_TOKEN');
export const DISCORD_API = process.env.DISCORD_API_BASE || 'https://discord.com/api/v10';
export const DM_AVAILABLE = Boolean(BOT_TOKEN);

export async function discordBot(path, method = 'GET', payload, { reason } = {}) {
    const res = await fetch(DISCORD_API + path, {
        method,
        headers: { Authorization: `Bot ${BOT_TOKEN}`, ...(payload ? { 'Content-Type': 'application/json' } : {}),
            ...(reason ? { 'X-Audit-Log-Reason': encodeURIComponent(String(reason).slice(0, 400)) } : {}) },
        body: payload ? JSON.stringify(payload) : undefined
    });
    const json = await res.json().catch(() => ({}));
    // Rate-limit state (Discord's X-RateLimit headers), for callers that make many changes in a row.
    const rate = { remaining: res.headers.get('x-ratelimit-remaining'), resetAfter: Number(res.headers.get('x-ratelimit-reset-after')) || 0 };
    return { ok: res.ok, status: res.status, json, rate };
}

// Returns 'sent' | 'blocked' | 'off' | 'vacation' | 'unavailable' | 'error'. Never throws.
// local: optional (L) => { title, description, fields? } built from lib/dm-i18n.js; with it, people who chose
// another language get it first and the English (official) text below. lang: a language for this DM only.
export async function sendDM(account, { title, description, color = EMBED_COLORS.progress, url, fields = [], local = null, lang = null }) {
    if (!BOT_TOKEN) return 'unavailable';
    if (!account?.discord_id) return 'error';
    if (account.dm_enabled === false) return 'off';
    // Sellers on vacation get no DMs at all, of any kind.
    if (await accountOnVacation(account).catch(() => false)) return 'vacation';
    let footer = 'Echo Market · turn these off in the 🔔 menu';
    if (local) {
        const code = DM_LANGS.includes(lang) ? lang : await langFor(account.discord_id);
        if (code !== 'en') {
            try {
                const loc = local(forLang(code));
                const cut = (s, n) => (String(s || '').length > n ? String(s).slice(0, n - 1) + '…' : String(s || ''));
                description = `${cut(loc.description, 2200)}\n\n-# 🇬🇧 English\n**${cut(title, 200)}**\n${cut(description, 1600)}`;
                title = loc.title || title;
                if (loc.fields) fields = loc.fields;
                footer = dmText(code, 'footer');
            } catch (err) { console.error('DM translation failed:', err.message); }
        }
    }
    try {
        const ch = await discordBot('/users/@me/channels', 'POST', { recipient_id: account.discord_id });
        let result = 'error';
        if (ch.ok && ch.json.id) {
            const msg = await discordBot(`/channels/${ch.json.id}/messages`, 'POST', {
                embeds: [{ title: String(title).slice(0, 256), description: String(description || '').slice(0, 4096), color, url, fields, footer: { text: footer }, timestamp: new Date().toISOString() }]
            });
            if (msg.ok) result = 'sent';
            // 50007 = user has DMs closed, or shares no server with the bot.
            else if (msg.json?.code === 50007) result = 'blocked';
            else console.error('DM send failed:', msg.status, JSON.stringify(msg.json));
        } else if (ch.json?.code === 50007) {
            result = 'blocked';
        } else {
            console.error('DM channel failed:', ch.status, JSON.stringify(ch.json));
        }
        if (result === 'sent' || result === 'blocked') {
            const dm_status = result === 'sent' ? 'ok' : 'blocked';
            if (account.dm_status !== dm_status) await admin().from('accounts').update({ dm_status }).eq('id', account.id);
        }
        return result;
    } catch (err) {
        console.error('sendDM failed:', err.message);
        return 'error';
    }
}

// DMs the buyer of an order about a status change. Never throws.
export async function dmBuyer(order, kind, extra = '', by = '') {
    if (!BOT_TOKEN || !order.buyer_id) return;
    const { data: buyer } = await admin().from('accounts').select('*').eq('id', order.buyer_id).maybeSingle();
    if (!buyer) return;
    const url = BUYER_URL ? `${BUYER_URL}/#orders` : undefined;
    const buyerAirlines = airlineList(order).join(', ');
    const note = md(extra);
    const ref = orderRef(order);
    const listed = sharesLines(order);
    const rest = order.total_qty - order.filled;
    // In any language (lib/dm-i18n.js): L = EN for the English text, or the buyer's language.
    const build = (L) => {
        const seller = order.seller_airline_name ? `**${md(order.seller_airline_name)}**${order.seller_alliance ? ` (${md(order.seller_alliance)})` : ''}` : L('aSeller');
        const v = { ref, n: order.total_qty, airlines: buyerAirlines, total: usd(order.total_usd) };
        const msg = {
            CREATED: { title: L('created.title', v), color: EMBED_COLORS.request,
                description: L('created.body', v) + (isSeaNight(order.created_at) ? `\n\n🌙 ${L('seaNight')}` : '') },
            CLAIMED: { title: L('claimed.title', v), color: EMBED_COLORS.progress, description: L('claimed.body', { ...v, seller }) },
            PROGRESS: { title: L('progress.title', { ...v, filled: order.filled }), color: EMBED_COLORS.progress,
                description: L('progress.body', { ...v, seller: by ? `**${md(by)}**` : seller }) + (extra ? `\n> ${note}` : '') },
            JOINED: { title: L('joined.title', { ref, name: plain(by) }), color: EMBED_COLORS.progress, description: L('joined.body', { name: md(by), n: rest }) },
            HANDOFF: { title: L('handoff.title', v), color: EMBED_COLORS.request, description: L('handoff.body', { seller: extra ? note : L('yourSeller'), n: rest }) },
            FULFILLED: { title: L('fulfilled.title', v), color: EMBED_COLORS.fulfilled, description: L('fulfilled.body', { ...v, sellers: listed ? L('yourSellers') : seller }) },
            DECLINED: { title: L('declined.title', v), color: EMBED_COLORS.declined, description: L('declined.body', { reason: extra ? note : L('notGiven') }) }
        }[kind];
        if (msg) msg.fields = listed && ['JOINED', 'PROGRESS', 'FULFILLED'].includes(kind) ? [{ name: L('listedEach'), value: listed }] : [];
        return msg;
    };
    const lines = build(EN);
    if (!lines) return;
    await sendDM(buyer, { ...lines, url, local: build });
}

// =====================================================================
//  Discord roles → seller desk access and rank. Anyone with one of these roles in the Discord server
//  (DISCORD_GUILD_ID; otherwise every server the bot is in) can use the seller desk:
//    DISCORD_LEAD_ROLE_ID             Lead Ambassador   → rank 'lead' (also an admin)
//    DISCORD_AMBASSADOR_ROLE_ID       Ambassador        → rank 'ambassador'
//    DISCORD_VERIFIED_SELLER_ROLE_ID  Verified Seller   → rank 'verified'
//  The highest one wins. If none of the three is set, DISCORD_ROLE_ID (the role new orders ping)
//  counts as the Verified Seller role, which is how it worked before the hierarchy.
// =====================================================================
//    DISCORD_MARKET_ADMIN_ROLE_ID     Market Admin      → admin rights (seller desk access too)
//    DISCORD_COMMUNITY_MANAGER_ROLE_ID Community Manager → desk access with the moderation / community / theft
//                                                          tools, below admin; no selling without a seller role
//    DISCORD_MARKET_BANNED_ROLE_ID    Market Banned     → no access to the buyer market (like a market ban)
//    DISCORD_RESONANTS_ROLE_ID        Resonants         → optional: when set, ONLY members with this role may use the
//                                                          buyer market (temporarily inactive members lose it)
export const ROLE_IDS = {
    lead: env('DISCORD_LEAD_ROLE_ID'),
    ambassador: env('DISCORD_AMBASSADOR_ROLE_ID'),
    verified: env('DISCORD_VERIFIED_SELLER_ROLE_ID'),
    marketAdmin: env('DISCORD_MARKET_ADMIN_ROLE_ID'),
    communityManager: env('DISCORD_COMMUNITY_MANAGER_ROLE_ID'),
    marketBanned: env('DISCORD_MARKET_BANNED_ROLE_ID'),
    resonant: env('DISCORD_RESONANTS_ROLE_ID'),
    // Optional: Alliance Leader. With the Lead Ambassador, the only people who may grant sellers vacation days.
    allianceLeader: env('DISCORD_ALLIANCE_LEADER_ROLE_ID'),
    // Optional, seller site: given by the bot while a seller is on vacation (seller/lib/discord-sync.js).
    vacation: env('DISCORD_VACATION_ROLE_ID'),
    // Optional: "Order Pings", kept by the bot on every active, ranked seller who isn't on vacation; new orders ping it.
    orderPings: env('DISCORD_ORDER_PINGS_ROLE_ID'),
    // Optional: the "Server Booster" role. Without it, boosters are found from Discord's own boost status
    // (the member's premium_since), which is exactly when Discord gives that role.
    booster: env('DISCORD_BOOSTER_ROLE_ID'),
    // Optional: Discord roles that give budget Tier 1 ($25B) and Tier 2 ($40B) automatically.
    tier1: env('DISCORD_TIER1_ROLE_ID'),
    tier2: env('DISCORD_TIER2_ROLE_ID')
};
if (!ROLE_IDS.lead && !ROLE_IDS.ambassador && !ROLE_IDS.verified) ROLE_IDS.verified = SELLER_ROLE_ID;
export const SELLER_ROLE_SYNC = Boolean(BOT_TOKEN && (ROLE_IDS.lead || ROLE_IDS.ambassador || ROLE_IDS.verified || ROLE_IDS.marketAdmin));
// The Echo Alliances server: membership is required to use the market (see requireMarketAccess).
export const GUILD_IDS = env('DISCORD_GUILD_ID').split(',').map((x) => x.trim()).filter(Boolean);
export const MEMBERSHIP_CHECK = Boolean(BOT_TOKEN && GUILD_IDS.length);

// Someone's standing in the Echo server, from ONE Discord lookup:
//   { inGuild, rank: 'lead'|'ambassador'|'verified'|null, marketAdmin, marketBanned, timedOutUntil }
// timedOutUntil: when a Discord timeout (e.g. from the Sapphire bot) ends, or null when not timed out.
// null = couldn't tell (Discord down, bad token…). Never throws.
export async function discordStanding(discordId) {
    if (!BOT_TOKEN || !discordId) return null;
    try {
        let guildIds = GUILD_IDS;
        if (!guildIds.length) {
            const guilds = await discordBot('/users/@me/guilds');
            if (!guilds.ok) return null;
            guildIds = (guilds.json || []).map((g) => g.id);
        }
        // resonant: has the Resonants role (always true when DISCORD_RESONANTS_ROLE_ID isn't set).
        // roles: the member's role ids in the first (main) server.
        const st = { inGuild: false, roles: null, rank: null, marketAdmin: false, communityManager: false, marketBanned: false, resonant: !ROLE_IDS.resonant, allianceLeader: false, booster: false, roleTier: 0, timedOutUntil: null };
        let known = false;
        for (const id of guildIds) {
            const m = await discordBot(`/guilds/${id}/members/${discordId}`);
            if (m.ok) {
                known = true;
                st.inGuild = true;
                const roles = m.json.roles || [];
                if (!st.roles) st.roles = roles;
                const rank = RANKS.find((r) => ROLE_IDS[r] && roles.includes(ROLE_IDS[r]));
                if (rank && (!st.rank || RANKS.indexOf(rank) < RANKS.indexOf(st.rank))) st.rank = rank;
                if (ROLE_IDS.marketAdmin && roles.includes(ROLE_IDS.marketAdmin)) st.marketAdmin = true;
                if (ROLE_IDS.communityManager && roles.includes(ROLE_IDS.communityManager)) st.communityManager = true;
                if (ROLE_IDS.marketBanned && roles.includes(ROLE_IDS.marketBanned)) st.marketBanned = true;
                if (ROLE_IDS.resonant && roles.includes(ROLE_IDS.resonant)) st.resonant = true;
                if (ROLE_IDS.allianceLeader && roles.includes(ROLE_IDS.allianceLeader)) st.allianceLeader = true;
                if (ROLE_IDS.booster ? roles.includes(ROLE_IDS.booster) : Boolean(m.json.premium_since)) st.booster = true;
                const roleTier = ROLE_IDS.tier2 && roles.includes(ROLE_IDS.tier2) ? 2 : ROLE_IDS.tier1 && roles.includes(ROLE_IDS.tier1) ? 1 : 0;
                st.roleTier = Math.max(st.roleTier, roleTier);
                const until = m.json.communication_disabled_until;
                if (until && new Date(until).getTime() > Date.now() && (!st.timedOutUntil || until > st.timedOutUntil)) st.timedOutUntil = until;
            } else if (m.status === 404) {
                known = true;   // not in this server
            }
        }
        return known ? st : null;
    } catch (err) {
        console.error('discordStanding failed:', err.message);
        return null;
    }
}

// Seller desk rank from the Discord roles ('lead' | 'ambassador' | 'verified' | 'admin'),
// false = no seller or Market Admin role, null = couldn't tell.
export async function sellerRankFromDiscord(discordId) {
    if (!SELLER_ROLE_SYNC) return null;
    return deskRank(await discordStanding(discordId));
}
export async function hasSellerRole(discordId) {
    const rank = await sellerRankFromDiscord(discordId);
    return rank === null ? null : Boolean(rank);
}

// =====================================================================
//  Market access for buyers: member of the Echo server, not market-banned (a ban record or the
//  Market Banned role) and not timed out on the server (Discord timeouts, given by the Sapphire bot).
//  Membership is re-checked with Discord at most every 10 minutes.
// =====================================================================
const MEMBERSHIP_RECHECK_MINUTES = 10;
export async function activeBan(discordId) {
    if (!discordId) return null;
    const { data, error } = await admin().from('market_bans').select('*').eq('discord_id', discordId)
        .is('revoked_at', null).order('created_at', { ascending: false });
    if (error) { console.warn('ban lookup failed (re-run schema.sql?):', error.message); return null; }
    const now = Date.now();
    return (data || []).find((b) => !b.ends_at || new Date(b.ends_at).getTime() > now) || null;
}
// { inGuild, bannedRole, ban, timedOutUntil } — refreshes the stored membership when it's old (or when fresh = true).
export async function marketStanding(account, { fresh = false } = {}) {
    let inGuild = account.in_guild;
    let bannedRole = Boolean(account.market_banned_role);
    let booster = account.booster === true;
    let roleTier = Number(account.role_tier) || 0;
    let timedOutUntil = account.timed_out_until || null;
    let resonant = !ROLE_IDS.resonant || account.resonant !== false;
    if (MEMBERSHIP_CHECK) {
        const age = account.guild_checked_at ? Date.now() - new Date(account.guild_checked_at).getTime() : Infinity;
        if (fresh || inGuild == null || age > MEMBERSHIP_RECHECK_MINUTES * 60e3) {
            const st = await discordStanding(account.discord_id);
            if (st) {
                inGuild = st.inGuild;
                bannedRole = st.marketBanned;
                booster = st.booster;
                const { error } = await admin().from('accounts').update({
                    in_guild: inGuild, market_banned_role: bannedRole, guild_checked_at: new Date().toISOString()
                }).eq('id', account.id);
                if (error) console.warn('membership not saved (re-run schema.sql?):', error.message);
                // Server booster → budget Tier 3 (saved separately: an older database has no "booster" column).
                if (account.booster !== booster) await admin().from('accounts').update({ booster }).eq('id', account.id);
                // Tier 1 / Tier 2 Discord roles → budget tier (also saved on its own, for the same reason).
                roleTier = st.roleTier;
                if ((Number(account.role_tier) || 0) !== roleTier && 'role_tier' in account) {
                    await admin().from('accounts').update({ role_tier: roleTier }).eq('id', account.id);
                }
                // Discord timeout (saved on its own too: an older database has no "timed_out_until" column).
                if ((account.timed_out_until || null) !== st.timedOutUntil && 'timed_out_until' in account) {
                    await admin().from('accounts').update({ timed_out_until: st.timedOutUntil }).eq('id', account.id);
                }
                timedOutUntil = st.timedOutUntil;
                // Resonants role (saved on its own too: an older database has no "resonant" column).
                resonant = st.resonant;
                if ('resonant' in account && account.resonant !== st.resonant) {
                    await admin().from('accounts').update({ resonant: st.resonant }).eq('id', account.id);
                }
            } else if (inGuild == null) {
                inGuild = true;   // Discord unreachable and never checked: don't lock people out
            }
        }
    } else if (account.in_guild !== true) {
        // Membership check not set up (no DISCORD_GUILD_ID): everyone counts as a member.
        inGuild = true;
        await admin().from('accounts').update({ in_guild: true }).eq('id', account.id);
    }
    const ban = await activeBan(account.discord_id);
    // A market ban that has run out: take the Market Banned role away again (it was given with the ban).
    if (bannedRole && !ban && await endLapsedBanRole(account.discord_id)) {
        bannedRole = false;
        await admin().from('accounts').update({ market_banned_role: false }).eq('id', account.id);
    }
    if (timedOutUntil && new Date(timedOutUntil).getTime() <= Date.now()) timedOutUntil = null;   // ran out
    if (inGuild === false) resonant = false;
    return { inGuild: inGuild !== false, bannedRole, ban, booster, roleTier, timedOutUntil, resonant };
}

// =====================================================================
//  Daily budget (24-hour limit, counted at list price). Everyone starts at Tier 0. Admins can grant
//  Tier 1 / 2 / 3 as a reward (budget_rewards, optional end date); server boosters get Tier 3 automatically.
//  The highest tier that applies wins. Custom rewards (tier 0 + bonus_usd) add an extra amount on top of it.
// =====================================================================
export const BUDGET_TIERS = {
    0: { limit: 10_000_000_000, label: 'Standard' },
    1: { limit: 25_000_000_000, label: 'Tier 1 · active member' },
    2: { limit: 40_000_000_000, label: 'Tier 2 · big contribution' },
    3: { limit: 50_000_000_000, label: 'Tier 3 · server booster' }
};
// Tier 1 / Tier 2 also come automatically from Discord roles (DISCORD_TIER1_ROLE_ID / DISCORD_TIER2_ROLE_ID).
// { tier, limit, bonus, source: 'standard' | 'reward' | 'role' | 'booster', expiresAt, key } — limit includes the
// custom extra (bonus); key changes whenever a new reward starts, so the buyer site knows when to celebrate.
export async function budgetFor(account, { booster, roleTier } = {}) {
    const base = await baseBudget(account, { booster, roleTier });
    const extras = account?.discord_id ? await activeRewards(account.discord_id).then((list) => list.filter((r) => Number(r.bonus_usd) > 0)) : [];
    if (!extras.length) return { ...base, bonus: 0 };
    const bonus = extras.reduce((sum, r) => sum + Number(r.bonus_usd), 0);
    const newest = extras.reduce((a, b) => (b.id > a.id ? b : a));
    return {
        ...base, bonus, limit: base.limit + bonus,
        // A custom reward on its own: its end date. With a tier as well, the tier's.
        expiresAt: base.source === 'standard' ? newest.expires_at : base.expiresAt,
        key: `${base.key || 'standard'}+extra:${newest.id}`
    };
}
async function activeRewards(discordId) {
    const { data, error } = await admin().from('budget_rewards').select('*')
        .eq('discord_id', discordId).is('revoked_at', null)
        .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`);
    return error ? [] : data || [];
}
async function baseBudget(account, { booster, roleTier } = {}) {
    let best = null;
    if (account?.discord_id) {
        best = (await activeRewards(account.discord_id)).filter((r) => r.tier > 0)
            .sort((a, b) => b.tier - a.tier || (a.expires_at ? 1 : 0) - (b.expires_at ? 1 : 0))[0] || null;
    }
    const isBooster = booster ?? account?.booster === true;
    if (isBooster && (!best || best.tier < 3)) return { tier: 3, limit: BUDGET_TIERS[3].limit, source: 'booster', expiresAt: null, key: 'booster' };
    // A role tier wins over a granted reward of the same tier (it has no end date).
    const fromRole = Math.min(2, Math.max(0, Number(roleTier ?? account?.role_tier) || 0));
    if (fromRole && (!best || best.tier <= fromRole)) return { tier: fromRole, limit: BUDGET_TIERS[fromRole].limit, source: 'role', expiresAt: null, key: `role:${fromRole}` };
    if (best) return { tier: best.tier, limit: BUDGET_TIERS[best.tier].limit, source: 'reward', expiresAt: best.expires_at, key: `reward:${best.id}` };
    return { tier: 0, limit: BUDGET_TIERS[0].limit, source: 'standard', expiresAt: null, key: null };
}

// Most sellers are in Southeast Asia: orders placed between 21:00 and 06:00 UTC+8 are told to expect a wait.
export const SEA_NIGHT_TEXT = "Heads-up: most of our sellers live in Southeast Asia, where it's night right now (21:00–06:00, UTC+8). Your order is safe in the queue, but it will probably be taken and delivered later than usual, once our sellers are back online. Thanks for your patience!";
export const isSeaNight = (when = new Date()) => {
    const h = (new Date(when).getUTCHours() + 8) % 24;
    return h >= 21 || h < 6;
};
// If this person's last market ban has ended (not lifted early, no other ban active), removes the Market
// Banned role. Returns true only when they still had the role and it was removed: Discord answers "OK" to
// removing a role someone doesn't have, so without this check the twice-daily /api/cron/bans logged
// "Market ban ended" again on every run for 3 days. Used on visits and by /api/cron/bans.
export async function endLapsedBanRole(discordId) {
    if (await activeBan(discordId)) return false;
    const { data: lapsed } = await admin().from('market_bans').select('id').eq('discord_id', discordId)
        .is('revoked_at', null).lt('ends_at', new Date().toISOString()).limit(1);
    if (!lapsed?.length) return false;
    if (BOT_TOKEN && ROLE_IDS.marketBanned && GUILD_IDS.length) {
        const m = await discordBot(`/guilds/${GUILD_IDS[0]}/members/${discordId}`).catch(() => null);
        if (m && (m.status === 404 || (m.ok && !(m.json.roles || []).includes(ROLE_IDS.marketBanned)))) {
            await admin().from('accounts').update({ market_banned_role: false }).eq('discord_id', discordId).eq('market_banned_role', true);
            return false;   // not in the server, or the role is already gone: nothing to do, nothing to log
        }
    }
    return setMarketBannedRole(discordId, false, 'Market ban ended');
}
export const banText = (ban) => ban?.ends_at ? `until ${new Date(ban.ends_at).toUTCString().replace(/:\d\d GMT/, ' UTC')}` : 'permanently';
// Always asks Discord fresh (one quick lookup), so someone banned from the server, given the Market Banned
// role or timed out can't place or change an order a moment later. If Discord can't be reached, the last check counts.
export async function requireMarketAccess(account) {
    const st = await marketStanding(account, { fresh: true });
    if (!st.inGuild) throw new HttpError(403, 'Echo Market is only for members of the Echo Alliances Discord server. Join the server, then try again.');
    if (st.ban) throw new HttpError(403, `You are banned from Echo Market ${banText(st.ban)}. Reason: ${st.ban.reason}`);
    if (st.bannedRole) throw new HttpError(403, 'You have the Market Banned role on the Echo Discord server, so you cannot use Echo Market.');
    if (st.timedOutUntil) {
        const ends = banText({ ends_at: st.timedOutUntil }).replace(/^until /, '');
        throw new HttpError(403, `You are timed out on the Echo Alliances Discord server, so you cannot use Echo Market until your timeout ends (${ends}).`);
    }
    if (!st.resonant) throw new HttpError(403, 'Echo Market is for active members: you need the Resonants role on the Echo Alliances Discord server. Once you have it again, try again.');
    return st;
}

// =====================================================================
//  Moderation helpers: DMs that ignore the DM switch (bans and warnings must arrive), the Market
//  Banned role, and the moderation log channel (DISCORD_LOG_CHANNEL_ID).
// =====================================================================
// ---- Language for DMs (lib/dm-i18n.js), per Discord account (table member_langs). 'en' when none is known.
// self: chosen by the person on the market (a seller or admin can't change that); otherwise set by the team.
export async function langFor(discordId) {
    if (!discordId) return 'en';
    const { data, error } = await admin().from('member_langs').select('lang').eq('discord_id', String(discordId)).maybeSingle();
    if (error) return 'en';   // (no table until schema.sql is re-run)
    return DM_LANGS.includes(data?.lang) ? data.lang : 'en';
}
// Returns the saved row, or null when nothing changed (team choice over the person's own one, or bad input).
export async function saveLang(discordId, lang, { self = false, by = null } = {}) {
    if (!discordId || !DM_LANGS.includes(lang)) return null;
    const db = admin();
    const { data: cur, error } = await db.from('member_langs').select('*').eq('discord_id', String(discordId)).maybeSingle();
    if (error) throw new HttpError(503, 'Languages need a database update: an admin must re-run supabase/schema.sql.');
    if (cur?.self && !self) return null;
    if (cur && cur.lang === lang && cur.self === self) return cur;
    const { data } = await db.from('member_langs').upsert({ discord_id: String(discordId), lang, self, set_by_name: by, updated_at: new Date().toISOString() }).select().single();
    return data;
}

export async function dmDiscordUser(discordId, embed) {
    const { data: account } = await admin().from('accounts').select('*').eq('discord_id', discordId).maybeSingle();
    return sendDM({ ...(account || { discord_id: discordId }), dm_enabled: true }, embed);
}
// Adds or removes the Market Banned role. Needs the bot's role to have "Manage Roles" and to sit above
// Market Banned in Server Settings → Roles. Returns true / false. Never throws.
export async function setMarketBannedRole(discordId, on, reason) {
    if (!BOT_TOKEN || !ROLE_IDS.marketBanned || !GUILD_IDS.length || !discordId) return false;
    try {
        const r = await fetch(`${DISCORD_API}/guilds/${GUILD_IDS[0]}/members/${discordId}/roles/${ROLE_IDS.marketBanned}`, {
            method: on ? 'PUT' : 'DELETE',
            headers: { Authorization: `Bot ${BOT_TOKEN}`, 'X-Audit-Log-Reason': encodeURIComponent(String(reason || 'Echo Market').slice(0, 400)) }
        });
        if (!r.ok && r.status !== 404) console.error('Market Banned role change failed:', r.status, await r.text().catch(() => ''));
        // Keep the stored copy in step, so the market doesn't wait for its next membership check.
        if (r.ok) await admin().from('accounts').update({ market_banned_role: on }).eq('discord_id', discordId);
        return r.ok;
    } catch (err) {
        console.error('Market Banned role change failed:', err.message);
        return false;
    }
}
// Market settings (public.market_settings), cached for a minute per server instance.
const settingsCache = new Map();
export async function getSetting(key, fallback = null) {
    const hit = settingsCache.get(key);
    if (hit && Date.now() - hit.at < 60e3) return hit.value;
    const { data, error } = await admin().from('market_settings').select('value').eq('key', key).maybeSingle();
    if (error) { console.warn('setting not read (re-run schema.sql?):', error.message); return fallback; }
    const value = data ? data.value : fallback;
    settingsCache.set(key, { value, at: Date.now() });
    return value;
}
export async function setSetting(key, value, by) {
    const { error } = await admin().from('market_settings').upsert({ key, value, updated_at: new Date().toISOString(), updated_by: by || null });
    if (error) throw error;
    settingsCache.set(key, { value, at: Date.now() });
}

export const LOG_CHANNEL_ID = env('DISCORD_LOG_CHANNEL_ID');
// Missing-plane reports: who to alert. Every seller who delivered on the order (now or earlier) and every
// admin (admin flag, Lead Ambassador or Market Admin) and Community Manager, each once. Returns their market accounts.
export async function missingReportRecipients(order) {
    const ids = new Set(deliveryShares(order).map((sh) => sh.sellerId).filter(Boolean));
    const { data: team } = await admin().from('sellers').select('*').eq('active', true);
    (team || []).filter((s) => isAdminSeller(s) || isCommunityManager(s)).forEach((s) => ids.add(s.user_id));
    if (!ids.size) return [];
    const { data } = await admin().from('accounts').select('*').in('id', [...ids]);
    return data || [];
}

export async function logModeration(embed) {
    if (!BOT_TOKEN || !LOG_CHANNEL_ID) return false;
    try {
        const r = await discordBot(`/channels/${LOG_CHANNEL_ID}/messages`, 'POST', {
            embeds: [{ ...embed, timestamp: new Date().toISOString(), footer: { text: 'Echo Market moderation' } }],
            allowed_mentions: { parse: [] }
        });
        if (!r.ok) console.error('moderation log failed:', r.status, JSON.stringify(r.json));
        return r.ok;
    } catch (err) {
        console.error('moderation log failed:', err.message);
        return false;
    }
}

// =====================================================================
//  Web push ("order delivered" alerts on phones and browsers, even with
//  the site closed). Needs VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY.
// =====================================================================
export const VAPID_PUBLIC_KEY = env('VAPID_PUBLIC_KEY');
const VAPID_PRIVATE_KEY = env('VAPID_PRIVATE_KEY');
export const PUSH_AVAILABLE = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
let webpushLib = null;
async function webpush() {
    if (!webpushLib) {
        webpushLib = (await import('web-push')).default;
        webpushLib.setVapidDetails(env('VAPID_SUBJECT') || BUYER_URL || 'mailto:admin@example.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    }
    return webpushLib;
}

// Sends a notification to every device the account enabled alerts on.
// Returns how many devices accepted it. Never throws.
// Browser push services. Subscriptions pointing anywhere else are refused, so the server can't be made
// to send requests to arbitrary addresses. PUSH_EXTRA_HOSTS (comma-separated) is for local testing only.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/,
    /(^|\.)push\.apple\.com$/, /\.notify\.windows\.com$/];
export function pushEndpointAllowed(endpoint) {
    try {
        const u = new URL(endpoint);
        if (u.protocol !== 'https:') return false;
        const extra = env('PUSH_EXTRA_HOSTS').split(',').map((h) => h.trim()).filter(Boolean);
        return PUSH_HOSTS.some((re) => re.test(u.hostname)) || extra.includes(u.host);
    } catch { return false; }
}

// local: optional (L) => { title, body } (lib/dm-i18n.js): the alert in the person's language instead.
export async function sendPush(accountId, { title, body, tag, url, local = null }) {
    if (!PUSH_AVAILABLE || !accountId) return 0;
    try {
        if ((await vacationingIds([accountId])).has(accountId)) return 0;   // on vacation: no notifications
        const { data: subs } = await admin().from('push_subscriptions').select('*').eq('account_id', accountId);
        if (!subs?.length) return 0;
        if (local) {
            const { data: acc } = await admin().from('accounts').select('discord_id').eq('id', accountId).maybeSingle();
            const code = await langFor(acc?.discord_id);
            if (code !== 'en') { const loc = local(forLang(code)); title = loc.title || title; body = loc.body || body; }
        }
        const wp = await webpush();
        const payload = JSON.stringify({ title, body, tag, url: url || (BUYER_URL ? `${BUYER_URL}/#orders` : '/#orders') });
        let sent = 0;
        await Promise.all(subs.filter((sub) => pushEndpointAllowed(sub.endpoint)).map(async (sub) => {
            try {
                await wp.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, { TTL: 60 * 60 * 24 });
                sent++;
            } catch (err) {
                // 404/410: the browser dropped this subscription (app uninstalled, permission revoked…)
                if (err.statusCode === 404 || err.statusCode === 410) {
                    await admin().from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
                } else {
                    console.error('push failed:', err.statusCode, err.body || err.message);
                }
            }
        }));
        return sent;
    } catch (err) {
        console.error('sendPush failed:', err.message);
        return 0;
    }
}
