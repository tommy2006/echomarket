// Quiet-seller check-ins: a friendly bot DM to a seller who hasn't delivered anything for QUIET_DAYS days, in their
// own language (lib/dm-i18n.js 'quiet.*'). Run by the scheduled job (api/cron/bans.js), just before the activity
// alert to the admins, which says whether the check-in reached them. Who is quiet: quietSellers in lib/activity.js
// (never sellers on vacation, Unranked sellers, tech-only admins or Community Managers).
//
// One DM per quiet stretch: the next one only comes after a new delivery (or vacation) and another quiet stretch.
// When each seller was last checked on is kept in market_settings 'quiet_checkins' ({ user id: ISO time }), so no
// database update is needed. It is separate from sellers.activity_alert_at (when the ADMINS were told).
import { admin, accountName, md, sendDM, setSetting, SELLER_URL, EN } from './server.js';
import { quietSellers, HONEY } from './activity.js';

const KEY = 'quiet_checkins';
const MAX_PER_RUN = 20;   // keeps the job inside its 60 seconds; the rest follow in the next run
const ms = (t) => (t ? new Date(t).getTime() || 0 : 0);

export async function quietCheckins({ now = Date.now() } = {}) {
    const db = admin();
    const { data: sellers, error } = await db.from('sellers').select('*').eq('active', true);
    if (error) throw error;
    if (sellers.length && !('unranked' in sellers[0])) return { skipped: 're-run supabase/schema.sql' };
    // Read directly, not with getSetting: that returns the fallback on an error, and everyone would be DMed again.
    const { data: saved, error: readErr } = await db.from('market_settings').select('value').eq('key', KEY).maybeSingle();
    if (readErr) throw readErr;
    const state = { ...(saved?.value || {}) };

    const { quiet } = await quietSellers(sellers, { now, db });
    for (const id of Object.keys(state)) if (!sellers.some((s) => s.user_id === id)) delete state[id];
    // A new stretch: they delivered, or came back from a vacation, since the last check-in.
    const due = [...quiet.values()]
        .filter(({ seller: s, stretchStart }) => {
            const back = ms(s.vacation_until) <= now ? ms(s.vacation_until) : 0;
            return ms(state[s.user_id]) <= Math.max(stretchStart, back);
        })
        .sort((a, b) => b.quietMs - a.quietMs);
    const batch = due.slice(0, MAX_PER_RUN);
    if (!batch.length) return { quiet: quiet.size, due: 0, results: {} };

    const { data: accounts, error: accErr } = await db.from('accounts').select('*').in('id', batch.map((q) => q.seller.user_id));
    if (accErr) throw accErr;
    const acc = new Map((accounts || []).map((a) => [a.id, a]));
    // Saved before sending, so a run that is cut off can never send the same check-ins again.
    for (const q of batch) state[q.seller.user_id] = new Date(now).toISOString();
    await setSetting(KEY, state, 'scheduled job');

    const results = {};   // user id → sent | off | blocked | vacation | error | unavailable
    for (const { seller: s, quietMs } of batch) {
        const a = acc.get(s.user_id);
        const message = (L) => ({
            title: L('quiet.title'),
            description: L('quiet.body', { name: md(a ? accountName(a) : ''), days: Math.floor(quietMs / 864e5) })
        });
        results[s.user_id] = a ? await sendDM(a, { ...message(EN), local: message, color: HONEY, url: SELLER_URL || undefined }) : 'error';
    }
    // Discord trouble (not closed or switched-off DMs): try again in the next run.
    const retry = Object.keys(results).filter((id) => ['error', 'unavailable', 'vacation'].includes(results[id]));
    if (retry.length) {
        for (const id of retry) delete state[id];
        await setSetting(KEY, state, 'scheduled job');
    }
    return { quiet: quiet.size, due: due.length, results };
}
