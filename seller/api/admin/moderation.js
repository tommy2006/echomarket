// POST /api/admin/moderation — market bans, messages to buyers, and warnings sellers propose.
// Body: { action, ... }
// Every active seller:
//   message  { accountId | discordId, body }   an information message (never a warning) from an ordinary
//            seller: shown in the person's notifications, DMed ("from the seller team", signed) and logged.
//   propose  { accountId | discordId, body, note }   propose a formal warning. Nothing is sent to the person: it
//            waits for an admin (warning_proposals, PENDING), is posted to the moderation log, and shows on the
//            desk (Moderation tab and the person's record). body = the warning as they would read it; note =
//            for the admins only (what happened, evidence).
//   withdraw { proposalId }   take back your own proposal while it is still pending.
// Market Admins and Community Managers (after the admin training):
//   ban      { accountId | discordId, duration: 'week'|'month'|'permanent', reason }
//            Bans the Discord account from the buyer market (all its airlines). Replaces an earlier active
//            ban. Gives the Market Banned role, DMs the person, logs it in DISCORD_LOG_CHANNEL_ID.
//   unban    { banId, note }   lifts a ban early (removes the role if no other ban is active)
//   message  { accountId | discordId, kind: 'info'|'warning', body }
//            Shown in the buyer's notifications, DMed, and logged. A warning can trigger an automatic ban
//            (warning policy, lib/moderation.js): the reply then has autoBan: { step, ban }.
//   decide   { proposalId, decision: 'approve'|'reject', body?, note? }   a proposed warning: approve (sent as a
//            normal market warning, optionally reworded; counts towards the warning policy) or reject (with an
//            optional note). The seller who proposed it is DMed either way.
//   strikes  { apply }   people whose existing warnings already reach the policy: a preview list, or
//            (apply: true) give them their automatic bans now.
// The rules themselves live in lib/moderation.js (shared with the Discord bot).
// Reading bans, messages and proposals: the seller desk reads market_bans / market_messages / warning_proposals
// directly (RLS: sellers).
import {
    admin, handler, requireUser, requireActiveSeller, requireAdminTraining, isStaff, accountName, body, rateLimit,
    cleanText, md, logModeration, dmDiscordUser, EMBED_COLORS, SELLER_URL, HttpError, saveLang
} from '../../lib/server.js';
import { resolveTarget, issueBan, liftBan, sendMarketMessage, strikeBacklog } from '../../lib/moderation.js';

// Before schema.sql has been re-run, the proposals table doesn't exist yet.
const proposalsReady = (error) => {
    if (error && /warning_proposals|relation|does not exist|schema cache/i.test(error.message || '')) {
        throw new HttpError(503, 'Proposed warnings need a database update: an admin must re-run supabase/schema.sql.');
    }
    if (error) throw error;
};

export default handler(['POST'], async (req, res) => {
    const account = await requireUser(req);
    const me = await requireActiveSeller(account);
    const input = body(req);
    const by = { accountId: account.id, name: accountName(account) };
    const staff = isStaff(me);
    const db = admin();

    // ---- every seller
    // { action: 'lang', discordId, lang }: the language someone gets their DMs in (lib/dm-i18n.js), e.g. for a
    // newcomer who never opened the market. Refused when they chose one themselves on the market.
    if (input.action === 'lang') {
        await rateLimit('seller-lang:' + account.id, 60, 3600);
        const target = await resolveTarget(input);
        const row = await saveLang(target.discordId, String(input.lang || ''), { by: by.name });
        if (!row) throw new HttpError(409, "They chose their language themselves on the market, so it can't be changed here.");
        return res.json({ ok: true, lang: row });
    }
    if ((input.action === 'message' && !staff) || input.action === 'propose' || input.action === 'withdraw') {
        await rateLimit('seller-mod:' + account.id, 20, 3600, 'You sent a lot of messages and proposals this hour. Wait a while, or ask an admin.');
        if (input.action === 'message') {
            const target = await resolveTarget(input);
            if (target.discordId === account.discord_id) throw new HttpError(400, "You can't message yourself.");
            return res.json({ ok: true, ...(await sendMarketMessage({ target, kind: 'info', body: input.body, by, source: 'seller', lang: input.lang || null })) });
        }
        if (input.action === 'propose') {
            const target = await resolveTarget(input);
            if (target.discordId === account.discord_id) throw new HttpError(400, "You can't propose a warning for yourself.");
            const text = cleanText(input.body, 1500);
            if (!text) throw new HttpError(400, 'Write the warning as they would read it.');
            const note = cleanText(input.note, 1000) || null;
            const { data: row, error } = await db.from('warning_proposals').insert({
                discord_id: target.discordId, account_id: target.account?.id || null, target_name: target.name,
                body: text, note, proposed_by: account.id, proposed_by_name: by.name, status: 'PENDING'
            }).select().single();
            proposalsReady(error);
            const logged = await logModeration({
                title: '📝 Warning proposed · waiting for an admin', color: 0xF59E0B,
                fields: [
                    { name: 'User', value: `<@${target.discordId}> (${md(target.name)})`, inline: true },
                    { name: 'Proposed by', value: md(by.name), inline: true },
                    { name: 'Proposed warning', value: md(text).slice(0, 1000) },
                    ...(note ? [{ name: 'Note for the admins', value: md(note).slice(0, 1000) }] : []),
                    { name: 'Next', value: `An admin approves or rejects it on the seller desk (Moderation tab${SELLER_URL ? `: ${SELLER_URL}` : ''}). Nothing has been sent to the user yet.` }
                ]
            });
            return res.json({ ok: true, proposal: row, logged });
        }
        // withdraw: your own, while it is still pending
        const { data: gone, error } = await db.from('warning_proposals').update({
            status: 'WITHDRAWN', decided_by: account.id, decided_by_name: by.name, decided_at: new Date().toISOString()
        }).eq('id', Math.floor(Number(input.proposalId)) || 0).eq('proposed_by', account.id).eq('status', 'PENDING').select();
        proposalsReady(error);
        if (!gone?.length) throw new HttpError(409, 'That proposal was already decided (or is not yours).');
        return res.json({ ok: true, proposal: gone[0] });
    }

    // ---- admins and Community Managers
    if (!staff) throw new HttpError(403, 'Only Market Admins and Community Managers can ban, warn or decide on proposed warnings.');
    requireAdminTraining(me);
    await rateLimit('moderation:' + account.id, 60, 600);

    switch (input.action) {
        case 'ban': {
            const target = await resolveTarget(input);
            if (target.discordId === account.discord_id) throw new HttpError(400, "You can't ban yourself.");
            return res.json({ ok: true, ...(await issueBan({ target, duration: input.duration, reason: input.reason, by, lang: input.lang || null })) });
        }
        case 'unban': {
            const { data: ban } = await db.from('market_bans').select('*').eq('id', Number(input.banId)).maybeSingle();
            return res.json({ ok: true, ...(await liftBan({ ban, note: input.note, by })) });
        }
        case 'message': {
            const target = await resolveTarget(input);
            return res.json({ ok: true, ...(await sendMarketMessage({ target, kind: input.kind, body: input.body, by, lang: input.lang || null })) });
        }
        case 'decide': {
            const approve = input.decision === 'approve';
            if (!approve && input.decision !== 'reject') throw new HttpError(400, 'Approve or reject.');
            const { data: p, error } = await db.from('warning_proposals').select('*').eq('id', Math.floor(Number(input.proposalId)) || 0).maybeSingle();
            proposalsReady(error);
            if (!p) throw new HttpError(404, 'Proposal not found.');
            if (p.status !== 'PENDING') throw new HttpError(409, `This proposal was already ${p.status.toLowerCase()}${p.decided_by_name ? ` by ${p.decided_by_name}` : ''}.`);
            if (p.discord_id === account.discord_id) throw new HttpError(400, 'A warning proposed about you is for another admin to decide.');
            const note = cleanText(input.note, 500) || null;
            const text = approve ? (cleanText(input.body, 1500) || p.body) : p.body;
            // Decide first (once, even if two admins press at the same moment), then send.
            const { data: done } = await db.from('warning_proposals').update({
                status: approve ? 'APPROVED' : 'REJECTED', decided_by: account.id, decided_by_name: by.name,
                decided_at: new Date().toISOString(), decision_note: note, ...(approve ? { body: text } : {})
            }).eq('id', p.id).eq('status', 'PENDING').select();
            if (!done?.length) throw new HttpError(409, 'Another admin decided on this proposal just now.');
            let result = done[0], sent = null;
            if (approve) {
                const target = await resolveTarget(p.account_id ? { accountId: p.account_id } : { discordId: p.discord_id, name: p.target_name || undefined });
                sent = await sendMarketMessage({ target, kind: 'warning', body: text, by, source: 'proposal', proposedBy: p.proposed_by_name || 'a seller' });
                const { data: linked } = await db.from('warning_proposals').update({ message_id: sent.message.id }).eq('id', p.id).select();
                if (linked?.length) result = linked[0];
            } else {
                await logModeration({
                    title: '🗑️ Proposed warning rejected', color: EMBED_COLORS.progress,
                    fields: [
                        { name: 'User', value: `<@${p.discord_id}> (${md(p.target_name || '-')})`, inline: true },
                        { name: 'Proposed by', value: md(p.proposed_by_name || '-'), inline: true },
                        { name: 'Rejected by', value: md(by.name), inline: true },
                        { name: 'Proposed warning', value: md(p.body).slice(0, 1000) },
                        ...(note ? [{ name: 'Note', value: md(note).slice(0, 1000) }] : [])
                    ]
                });
            }
            // Tell the seller who proposed it.
            const { data: proposer } = p.proposed_by ? await db.from('accounts').select('discord_id').eq('id', p.proposed_by).maybeSingle() : { data: null };
            if (proposer?.discord_id) {
                await dmDiscordUser(proposer.discord_id, {
                    title: approve ? '✅ Your proposed warning was approved' : '🗑️ Your proposed warning was not approved',
                    color: approve ? EMBED_COLORS.progress : EMBED_COLORS.request,
                    description: `**${md(p.target_name || 'Discord user ' + p.discord_id)}**: ${approve ? `approved by **${md(by.name)}** and sent as a market warning.` : `rejected by **${md(by.name)}**.`}${note ? `\n> ${md(note)}` : ''}`,
                    url: SELLER_URL || undefined
                }).catch(() => null);
            }
            return res.json({ ok: true, proposal: result, ...(sent ? { delivery: sent.delivery, autoBan: sent.autoBan } : {}) });
        }
        case 'strikes':
            return res.json({ ok: true, due: await strikeBacklog({ apply: input.apply === true }) });
        default:
            throw new HttpError(400, 'Unknown action.');
    }
});
