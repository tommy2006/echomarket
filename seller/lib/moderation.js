// Market moderation: bans, lifting bans, and messages/warnings to buyers. Used by the seller desk
// (seller/api/admin/moderation.js) and the Discord bot (buyer/api/discord/interactions.js), so both follow
// exactly the same rules. Source of truth: shared/lib/moderation.js ("npm run sync" copies it).
//
// "by" is the admin doing it: { accountId (or null when they never used the market), name }.
// "target" is { discordId, account (or null), name }: see resolveTarget().
import {
    admin, accountName, cleanText, md, activeBan, banText, dmDiscordUser, setMarketBannedRole, logModeration,
    discordBot, EMBED_COLORS, BUYER_URL, HttpError, GUILD_IDS, EN, discordDate, saveLang, isAdminSeller, sendDM, SELLER_URL
} from './server.js';

// Ban lengths admins can choose (desk and /market ban). 'month' bans from before November 2026 still show.
export const BAN_DAYS = { days3: 3, week: 7, permanent: null };
const lengthWords = (days) => (days === 3 ? 'three days' : days === 7 ? 'one week' : days === 30 ? 'one month' : `${days} days`);

// Finds who a moderation action is about, from a market account ID or a Discord user ID.
export async function resolveTarget({ accountId, discordId, name } = {}) {
    const db = admin();
    if (typeof accountId === 'string' && /^[0-9a-f-]{36}$/i.test(accountId)) {
        const { data } = await db.from('accounts').select('*').eq('id', accountId).maybeSingle();
        if (!data?.discord_id) throw new HttpError(404, 'That market account has no Discord login.');
        return { account: data, discordId: data.discord_id, name: accountName(data) };
    }
    const id = String(discordId || '').trim();
    if (!/^\d{5,25}$/.test(id)) throw new HttpError(400, 'Give a Discord user ID (numbers only, right-click the user → Copy User ID).');
    const { data } = await db.from('accounts').select('*').eq('discord_id', id).maybeSingle();
    if (data) return { account: data, discordId: id, name: accountName(data) };
    if (name) return { account: null, discordId: id, name };
    // Not on the market yet: ask Discord for a name to show in the log.
    const u = await discordBot(`/users/${id}`).catch(() => null);
    return { account: null, discordId: id, name: u?.ok ? (u.json.global_name || u.json.username) : `Discord user ${id}` };
}

const via = (source) => (source === 'bot' ? ' (via Discord)' : '');

// lang (optional): the language to DM them in (lib/dm-i18n.js); saved for them unless they chose one themselves.
export async function issueBan({ target, duration, reason, by, source = 'web', lang = null }) {
    if (!(duration in BAN_DAYS)) throw new HttpError(400, 'Choose a ban length: 3 days, 7 days or permanent.');
    const why = cleanText(reason, 500);
    if (!why) throw new HttpError(400, 'Write the reason for the ban (the person will see it).');
    const db = admin();
    const days = BAN_DAYS[duration];
    const endsAt = days ? new Date(Date.now() + days * 864e5).toISOString() : null;
    // A new ban replaces any active one.
    await db.from('market_bans').update({ revoked_at: new Date().toISOString(), revoked_by_name: `${by.name} (replaced by a new ban)` })
        .eq('discord_id', target.discordId).is('revoked_at', null);
    const { data: ban, error } = await db.from('market_bans').insert({
        discord_id: target.discordId, account_id: target.account?.id || null, reason: why, duration,
        ends_at: endsAt, issued_by: by.accountId || null, issued_by_name: by.name, source
    }).select().single();
    if (error) throw error;
    if (lang) await saveLang(target.discordId, lang, { by: by.name }).catch(() => null);
    const banMsg = (L) => ({ title: L('ban.title'),
        description: `${L('ban.body', { length: days ? L('len.days', { days, date: discordDate(endsAt) }) : L('len.permanent'), reason: md(why) })}\n\n${L('mistake')}` });
    const [dm, role, logged] = await Promise.all([
        dmDiscordUser(target.discordId, { ...banMsg(EN), color: EMBED_COLORS.declined, local: banMsg, lang }),
        setMarketBannedRole(target.discordId, true, `Market ban by ${by.name}: ${why}`),
        logModeration({
            title: '⛔ Market ban', color: EMBED_COLORS.declined,
            fields: [
                { name: 'User', value: `<@${target.discordId}> (${md(target.name)})`, inline: true },
                { name: 'Length', value: days ? `${days} days, ${banText(ban)}` : 'permanent', inline: true },
                { name: 'By', value: md(by.name) + via(source), inline: true },
                { name: 'Reason', value: md(why).slice(0, 1000) }
            ]
        })
    ]);
    return { ban, delivery: { dm, role, logged } };
}

export async function liftBan({ ban, note, by, source = 'web' }) {
    if (!ban) throw new HttpError(404, 'Ban not found.');
    if (ban.revoked_at) throw new HttpError(409, 'This ban was already lifted.');
    const db = admin();
    const text = cleanText(note, 300);
    const { error } = await db.from('market_bans').update({ revoked_at: new Date().toISOString(), revoked_by_name: by.name }).eq('id', ban.id);
    if (error) throw error;
    const stillBanned = await activeBan(ban.discord_id);
    const liftMsg = (L) => ({ title: L('lift.title'), description: `${L('lift.body')}${text ? `\n> ${md(text)}` : ''}` });
    const [dm, role, logged] = await Promise.all([
        stillBanned ? 'skipped' : dmDiscordUser(ban.discord_id, {
            ...liftMsg(EN), color: EMBED_COLORS.progress, url: BUYER_URL || undefined, local: liftMsg
        }),
        stillBanned ? false : setMarketBannedRole(ban.discord_id, false, `Market ban lifted by ${by.name}`),
        logModeration({
            title: '✅ Market ban lifted', color: EMBED_COLORS.progress,
            fields: [
                { name: 'User', value: `<@${ban.discord_id}>`, inline: true },
                { name: 'By', value: md(by.name) + via(source), inline: true },
                { name: 'Original reason', value: md(ban.reason).slice(0, 1000) },
                ...(text ? [{ name: 'Note', value: md(text).slice(0, 1000) }] : [])
            ]
        })
    ]);
    return { delivery: { dm, role, logged } };
}

// source: 'web' (seller desk, admins), 'bot' (/market commands), 'seller' (an ordinary seller's information
// message from the desk: no warnings), 'proposal' (a warning a seller proposed and an admin approved; proposedBy
// is that seller's name, shown in the moderation log).
// localBody: optional (L) => the message in another language, for standard texts (theft warnings); free text is
// never translated, only the title and signature around it. lang: the language to DM them in (saved for them
// unless they chose one themselves).
export async function sendMarketMessage({ target, kind, body, by, source = 'web', proposedBy = null, localBody = null, lang = null }) {
    const k = kind === 'warning' && source !== 'seller' ? 'warning' : 'info';
    const fromSeller = source === 'seller';
    const text = cleanText(body, 1500);
    if (!text) throw new HttpError(400, 'Write the message first.');
    const { data: msg, error } = await admin().from('market_messages').insert({
        account_id: target.account?.id || null, discord_id: target.discordId, kind: k, body: text,
        sent_by: by.accountId || null, sent_by_name: by.name, source
    }).select().single();
    if (error) throw error;
    if (lang) await saveLang(target.discordId, lang, { by: by.name }).catch(() => null);
    const msgFor = (L) => ({
        title: L(k === 'warning' ? 'warning.title' : fromSeller ? 'sellerInfo.title' : 'info.title'),
        description: `${localBody && L !== EN ? localBody(L) : md(text)}${fromSeller ? `\n\n${L('sellerSign', { name: md(by.name) })}` : ''}`
    });
    const [dm, logged] = await Promise.all([
        dmDiscordUser(target.discordId, { ...msgFor(EN), color: k === 'warning' ? EMBED_COLORS.declined : EMBED_COLORS.request,
            url: BUYER_URL || undefined, local: msgFor, lang }),
        logModeration({
            title: k === 'warning' ? '⚠️ Market warning' : fromSeller ? '📣 Market message (from a seller)' : '📣 Market message', color: k === 'warning' ? 0xF59E0B : EMBED_COLORS.request,
            fields: [
                { name: 'User', value: `<@${target.discordId}> (${md(target.name)})`, inline: true },
                { name: proposedBy ? 'Approved by' : 'By', value: md(by.name) + via(source), inline: true },
                ...(proposedBy ? [{ name: 'Proposed by', value: md(proposedBy), inline: true }] : []),
                { name: 'Message', value: md(text).slice(0, 1000) }
            ]
        })
    ]);
    // The warning policy: this warning may be the one that triggers an automatic ban. The warning itself
    // is already saved and sent, so a problem here never undoes it.
    let autoBan = null;
    if (k === 'warning') {
        try { autoBan = await applyStrikes(target); }
        catch (err) { console.error('warning policy check failed:', err.message); }
    }
    return { message: msg, delivery: { dm, logged }, autoBan };
}

// ---------------------------------------------------------------- the punishment system
// Echo's punishment system (server moderators and the market, 27 November 2026), counted on the warnings a
// person has on record right now (a theft warning removed after a re-list no longer counts):
//   3 warnings → automatic 3-day market ban
//   4 warnings → automatic 7-day market ban
//   5 warnings → kicked from the Echo Discord server (and again with every further warning)
// Each step happens once per warning count (market_bans.auto_step = 10 + the count; a kick is stored as a
// market_bans row with duration 'kick' that ends at once). People serving a ban from before keep it: a running
// ban is never shortened, and nobody with a permanent ban is touched. The old policy (auto_step 1 = one-week
// ban at 3 warnings, 2 = permanent) counts as having had the 3-warning step. Buyers never see the number:
// their Account Standing page shows a level (standingLevel) instead.
export const STRIKES = 3;                 // the first automatic ban
export const PUNISHMENTS = { 3: 3, 4: 7 };   // warnings → ban days
export const KICK_AT = 5;
export const AUTO_BY = 'Echo Market (automatic)';
const AUTO_BASE = 10;
export const POLICY_TEXT = '3 warnings → 3-day market ban · 4 → 7-day market ban · 5 → kick from the Echo server';

// Every warning and ban of one person (oldest first), the warning count, and which automatic steps they had.
export async function strikeRecord(discordId) {
    const db = admin();
    const [w, b] = await Promise.all([
        db.from('market_messages').select('id, body, created_at, sent_by_name, source').eq('discord_id', discordId).eq('kind', 'warning').order('created_at'),
        db.from('market_bans').select('*').eq('discord_id', discordId).order('created_at')
    ]);
    if (w.error) throw w.error;
    if (b.error) throw b.error;
    const warnings = w.data || [];
    const bans = b.data || [];
    const applied = new Set();
    for (const x of bans) {
        if (x.auto_step >= AUTO_BASE) applied.add(x.auto_step - AUTO_BASE);
        else if (x.auto_step === 1) applied.add(3);   // the old policy's one-week ban at 3 warnings
    }
    const hadAuto = bans.some((x) => x.auto_step);
    // (counted: kept for older callers = every warning on record)
    return { warnings, bans, count: warnings.length, counted: warnings, applied, hadAuto, step: hadAuto ? 1 : 0 };
}

// 0 All good · 1 Caution · 2 Under watch · 3 At risk · 4 Banned. Deliberately not "n of 3".
export function standingLevel({ count, hadAuto }, banned) {
    if (banned) return 4;
    if (count >= STRIKES - 1) return 3;   // the next warning brings a ban or a kick
    if (hadAuto) return 2;                 // back after an automatic punishment: watched more closely
    return count > 0 ? 1 : 0;
}

// What the punishment system does at this warning count: { kick } or { days }, or null below 3.
export function punishmentFor(count) {
    if (count >= KICK_AT) return { kick: true };
    if (PUNISHMENTS[count]) return { days: PUNISHMENTS[count] };
    return null;
}

// Kicks someone from the Echo Discord server. Needs "Kick Members" and a role above theirs. Never throws.
async function kickMember(discordId, reason) {
    if (!GUILD_IDS.length) return 'off';
    try {
        const r = await discordBot(`/guilds/${GUILD_IDS[0]}/members/${discordId}`, 'DELETE', undefined, { reason });
        if (r.ok) { await admin().from('accounts').update({ in_guild: false }).eq('discord_id', discordId); return 'kicked'; }
        if (r.status === 404) return 'not-in-server';
        console.error('kick failed:', r.status, JSON.stringify(r.json).slice(0, 200));
        return 'failed';
    } catch (err) {
        console.error('kick failed:', err.message);
        return 'failed';
    }
}

// The kick step, when a theft report naming them is closed (seller/api/orders, missing-clear): a bot DM to every
// Market Admin (the admins who get the quiet-seller alerts, lib/activity.js) to kick and ban the person from the
// Echo Discord server by hand. ref: the order. Returns how many admins it reached. Never throws.
export async function dmAdminsKick(target, count, ref) {
    try {
        const db = admin();
        const { data: sellers } = await db.from('sellers').select('*').eq('active', true);
        const ids = (sellers || []).filter(isAdminSeller).map((s) => s.user_id);
        if (!ids.length) return 0;
        const { data: accs } = await db.from('accounts').select('*').in('id', ids);
        // Still in the server? (The bot may have kicked them already, or they left.)
        const m = GUILD_IDS.length ? await discordBot(`/guilds/${GUILD_IDS[0]}/members/${target.discordId}`).catch(() => null) : null;
        const gone = m?.status === 404;
        const ban = await activeBan(target.discordId);
        const embed = {
            title: `👢 Kick and ban needed: ${count} market warnings`, color: 0x7F1D1D, url: SELLER_URL || undefined,
            description: `A theft report on order **${md(ref)}** was just closed. <@${target.discordId}> (**${md(target.name)}**), one of its culprits, has **${count} market warnings** on record: the kick step of the punishment system.\n`
                + `Discord ID: \`${target.discordId}\`\n\n`
                + (gone ? '✅ They are no longer in the server (kicked, or they left).\n' : '⚠️ They are still in the server: the bot can\'t kick them (it needs the "Kick Members" permission).\n')
                + (ban ? `⛔ Banned from the web market ${ban.ends_at ? banText(ban) : 'until an admin lifts it'}.\n` : '⚠️ Not banned from the web market right now.\n')
                + `\n**Please ${gone ? 'ban' : 'kick or ban'} them from the Echo Discord server** (right-click the user → ${gone ? 'Ban' : 'Kick / Ban'}), and tell the server moderators.`
                + '\n-# Their full record: seller desk → Safety → Look up.'
        };
        const sent = await Promise.all((accs || []).filter((a) => a.discord_id && a.discord_id !== target.discordId).map((a) => sendDM(a, embed)));
        return sent.filter((r) => r === 'sent').length;
    } catch (err) {
        console.error('kick DM to admins failed:', err.message);
        return 0;
    }
}

// Applies the punishment for the person's current warning count, if they haven't had it yet.
// Returns { ban, step, count, kick, delivery } or null.
export async function applyStrikes(target) {
    const rec = await strikeRecord(target.discordId);
    const what = punishmentFor(rec.count);
    if (!what || rec.applied.has(rec.count)) return null;
    const db = admin();
    const current = await activeBan(target.discordId);
    if (current && !current.ends_at && !what.kick) return null;   // already banned for good
    const now = Date.now();
    let endsAt = what.kick ? now : now + what.days * 864e5;
    // An automatic ban never shortens a longer ban that is already running.
    if (!what.kick && current?.ends_at) endsAt = Math.max(endsAt, new Date(current.ends_at).getTime());
    const reason = what.kick
        ? `Automatic kick from the Echo server: ${rec.count} market warnings.`
        : `Automatic ${what.days}-day market ban: ${rec.count} market warnings.`;
    const { data: ban, error } = await db.from('market_bans').insert({
        discord_id: target.discordId, account_id: target.account?.id || null, reason,
        duration: what.kick ? 'kick' : what.days === 3 ? 'days3' : 'week',
        ends_at: new Date(endsAt).toISOString(), issued_by: null, issued_by_name: AUTO_BY, source: 'auto', auto_step: AUTO_BASE + Math.min(rec.count, 99 - AUTO_BASE)
    }).select().single();
    if (error) {
        if (error.code === '23505') return null;   // a warning sent at the same moment already did it
        if (/duration|auto_step|check constraint/i.test(error.message || '')) throw new HttpError(503, 'The punishment system needs a database update: an admin must re-run supabase/schema.sql.');
        throw error;
    }
    if (!what.kick) {
        await db.from('market_bans').update({ revoked_at: new Date().toISOString(), revoked_by_name: `${AUTO_BY} (replaced by an automatic ban)` })
            .eq('discord_id', target.discordId).is('revoked_at', null).neq('id', ban.id);
    }

    // 5 warnings and more: also banned from the web market until an admin lifts it (the kick alone doesn't stop
    // them using the market, and the bot may not be allowed to kick yet). Never shortens or doubles a permanent ban.
    let marketBan = null;
    if (what.kick && !(current && !current.ends_at)) {
        const { data: mb, error: mbErr } = await db.from('market_bans').insert({
            discord_id: target.discordId, account_id: target.account?.id || null, duration: 'permanent', ends_at: null,
            reason: `Automatic market ban: ${rec.count} market warnings (kick step of the punishment system). Lasts until a Market Admin lifts it.`,
            issued_by: null, issued_by_name: AUTO_BY, source: 'auto'
        }).select().single();
        if (mbErr) console.error('kick-step market ban failed:', mbErr.message);
        else {
            marketBan = mb;
            await db.from('market_bans').update({ revoked_at: new Date().toISOString(), revoked_by_name: `${AUTO_BY} (replaced by an automatic ban)` })
                .eq('discord_id', target.discordId).is('revoked_at', null).neq('id', mb.id).neq('id', ban.id);
        }
    }
    const strikeMsg = (L) => ({
        title: L(what.kick ? 'kick.title' : 'ban.title'),
        description: (what.kick ? L('auto.kick', { n: rec.count }) : L('auto.ban', { n: rec.count, days: what.days, date: discordDate(endsAt) }))
            + `\n\n${L(what.kick ? 'next.5' : rec.count === 3 ? 'next.3' : 'next.4')}\n\n${L('policy')}\n\n${L('standing')} ${L('mistake')}`
    });
    // DM first: after a kick, the bot may no longer be able to reach them.
    const dm = await dmDiscordUser(target.discordId, { ...strikeMsg(EN), color: EMBED_COLORS.declined, url: BUYER_URL || undefined, local: strikeMsg });
    const role = what.kick ? (marketBan ? await setMarketBannedRole(target.discordId, true, 'Automatic market ban: punishment system (kick step)') : null)
        : await setMarketBannedRole(target.discordId, true, `Automatic ${what.days}-day market ban: punishment system`);
    const kick = what.kick ? await kickMember(target.discordId, `Echo Market: ${rec.count} market warnings (punishment system)`) : null;
    const short = (s) => md(String(s || '')).replace(/\s+/g, ' ').slice(0, 140);
    const list = rec.warnings.slice(-6).map((w, i, all) => `**${rec.count - all.length + i + 1}.** ${new Date(w.created_at).toISOString().slice(0, 10)} · ${md(w.sent_by_name || 'admin')}${w.source === 'theft' ? ' (plane theft)' : ''}: ${short(w.body)}`).join('\n');
    const KICK_TEXT = { kicked: 'kicked ✅', 'not-in-server': 'not in the server (nothing to kick)', off: '⚠️ no server set (DISCORD_GUILD_ID)', failed: '⚠️ failed: kick them by hand (the bot needs "Kick Members" and a role above theirs)' };
    const logged = await logModeration({
        title: what.kick ? `👢 Automatic kick: ${rec.count} warnings` : `⛔ Automatic market ban: ${what.days} days`,
        color: what.kick ? 0x7F1D1D : EMBED_COLORS.declined,
        description: what.kick
            ? `<@${target.discordId}> reached **${rec.count} market warnings**, so the punishment system kicks them from the server and bans them from the market until an admin lifts it.`
            : `<@${target.discordId}> reached **${rec.count} market warnings**, so the punishment system banned them from the market for ${what.days} days.`,
        fields: [
            { name: 'User', value: `<@${target.discordId}> (${md(target.name)})`, inline: true },
            what.kick ? { name: 'Kick', value: KICK_TEXT[kick] || kick, inline: true }
                : { name: 'Length', value: `${what.days} days, ${banText(ban)}`, inline: true },
            ...(what.kick ? [{ name: 'Market ban', value: marketBan ? 'until a Market Admin lifts it ✅' : 'already permanently banned', inline: true }] : []),
            ...(role !== null ? [{ name: 'Market Banned role', value: role ? 'given ✅' : '⚠️ not given (check the bot role / health page)', inline: true }] : []),
            { name: 'Warnings on record', value: list.slice(0, 1024) || '–' },
            { name: 'Punishment system', value: `${POLICY_TEXT}. Lift a ban in the seller desk (Safety → Moderation) or with /market unban if it was a mistake.` }
        ]
    });
    return { ban: marketBan || ban, step: rec.count, count: rec.count, kick: what.kick ? kick : null, days: what.days || null, marketBan: Boolean(marketBan), delivery: { dm, role, logged } };
}

// Everyone whose warnings on record already reach a punishment they haven't had (warnings given before the
// system existed, or while it was off). apply = true punishes them; otherwise it's only a preview list.
export async function strikeBacklog({ apply = false } = {}) {
    const db = admin();
    const { data, error } = await db.from('market_messages').select('discord_id').eq('kind', 'warning').limit(10000);
    if (error) throw error;
    const counts = {};
    for (const r of data || []) counts[r.discord_id] = (counts[r.discord_id] || 0) + 1;
    const due = [];
    for (const id of Object.keys(counts).filter((x) => counts[x] >= STRIKES)) {
        const rec = await strikeRecord(id);
        const what = punishmentFor(rec.count);
        if (!what || rec.applied.has(rec.count)) continue;
        const current = await activeBan(id);
        if (current && !current.ends_at) continue;
        const target = await resolveTarget({ discordId: id });
        const item = { discordId: id, name: target.name, warnings: rec.count, kick: Boolean(what.kick), days: what.days || null };
        if (apply) {
            try { item.done = Boolean(await applyStrikes(target)); } catch (err) { item.error = err.message; }
        }
        due.push(item);
    }
    return due;
}

// What a buyer sees on Account Standing: a level and their record (no names of the admins involved).
export async function accountStanding(discordId, { bannedRole = false } = {}) {
    const rec = await strikeRecord(discordId);
    const now = Date.now();
    const active = (b) => !b.revoked_at && (!b.ends_at || new Date(b.ends_at).getTime() > now);
    const ban = [...rec.bans].reverse().find((b) => b.duration !== 'kick' && active(b)) || null;
    return {
        level: standingLevel(rec, Boolean(ban) || bannedRole),
        ban: ban ? { reason: ban.reason, ends_at: ban.ends_at } : null,
        bannedRole: !ban && bannedRole,
        history: [
            ...rec.warnings.map((w) => ({ type: 'warning', at: w.created_at, text: w.body, theft: w.source === 'theft' })),
            ...rec.bans.map((b) => ({
                type: b.duration === 'kick' ? 'kick' : 'ban', at: b.starts_at || b.created_at, text: b.reason, duration: b.duration, ends_at: b.ends_at,
                state: active(b) ? 'active' : b.revoked_at && !/replaced/.test(b.revoked_by_name || '') ? 'lifted' : 'ended', auto: Boolean(b.auto_step)
            }))
        ].sort((a, b) => b.at.localeCompare(a.at))
    };
}

// Summary for /market info and the seller desk: active ban, warnings, recent orders.
export async function moderationSummary(discordId) {
    const db = admin();
    const [ban, msgs, account, rec] = await Promise.all([
        activeBan(discordId),
        db.from('market_messages').select('kind, created_at').eq('discord_id', discordId),
        db.from('accounts').select('id').eq('discord_id', discordId).maybeSingle(),
        strikeRecord(discordId).catch(() => null)
    ]);
    let orders = [];
    if (account.data) {
        const { data } = await db.from('orders').select('id, serial, status, total_qty, created_at')
            .eq('buyer_id', account.data.id).order('created_at', { ascending: false }).limit(5);
        orders = data || [];
    }
    const list = msgs.data || [];
    return { ban, warnings: list.filter((m) => m.kind === 'warning').length, messages: list.length, onMarket: Boolean(account.data), orders,
        policy: rec ? policyText(rec) : null };
}

// For staff (seller desk, /market info): where the person is on the warning policy.
export function policyText({ count }) {
    const next = count < STRIKES ? `${STRIKES - count} more → 3-day market ban` : count === 3 ? 'next → 7-day market ban' : count === 4 ? 'next → kick from the server' : 'every further warning → another kick';
    return `Punishment system: ${count} warning${count === 1 ? '' : 's'} on record (${next}).`;
}
