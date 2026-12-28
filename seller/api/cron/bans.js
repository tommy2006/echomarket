// GET /api/cron/bans — run six times a day by Vercel (see "crons" in vercel.json): removes the Market Banned role
// from everyone whose market ban ended in the last 3 days (people who come back to the market get it
// removed right away anyway). Also DMs Market Admins about sellers who haven't delivered for 5 days
// (lib/activity.js), moves the Sellers' Cup forward (lib/cup.js), in case nobody opened the desk, and brings the
// Vacation / Order Pings roles and vacation-hidden order channels in step for every seller (lib/discord-sync.js), and
// DMs sellers about orders waiting 12+ hours in their divisions (lib/wait-reminders.js). Before the admins'
// alert, quiet sellers get one friendly check-in DM themselves (lib/quiet-checkin.js). Runs every 4 hours: 02, 06, 10,
// 14, 18 and 22:00 UTC, within the hour (six once-a-day entries in vercel.json, because Vercel's free plan refuses a
// schedule that runs more than once a day; everything here is safe to run often: each step only acts on what changed). Vercel sends "Authorization: Bearer <CRON_SECRET>"; without CRON_SECRET
// set in this project, nothing runs.
import { admin, handler, endLapsedBanRole, logModeration, HttpError } from '../../lib/server.js';
import { timingSafeEqual } from 'crypto';
import { advanceCup } from '../../lib/cup.js';
import { activityAlerts } from '../../lib/activity.js';
import { syncAllSellers } from '../../lib/discord-sync.js';
import { quietCheckins } from '../../lib/quiet-checkin.js';
import { waitReminders } from '../../lib/wait-reminders.js';

export default handler(['GET'], async (req, res) => {
    const secret = process.env.CRON_SECRET || '';
    const given = Buffer.from(String(req.headers.authorization || ''));
    const want = Buffer.from(`Bearer ${secret}`);
    if (secret.length < 16 || given.length !== want.length || !timingSafeEqual(given, want)) throw new HttpError(401, 'Not allowed.');

    const now = Date.now();
    const { data: ended, error } = await admin().from('market_bans').select('discord_id')
        .is('revoked_at', null).lt('ends_at', new Date(now).toISOString()).gt('ends_at', new Date(now - 3 * 864e5).toISOString());
    if (error) throw error;
    let removed = 0;
    for (const discordId of [...new Set((ended || []).map((b) => b.discord_id))]) {
        if (await endLapsedBanRole(discordId)) {
            removed++;
            await logModeration({ title: '⌛ Market ban ended', color: 0xFFFFFF, description: `<@${discordId}>: the ban ran out and the Market Banned role was removed.` });
        }
    }
    let cup = null;
    try { cup = (await advanceCup())?.status || null; } catch (err) { console.error('cup advance failed:', err.message); }
    let checkins = null;
    try { checkins = await quietCheckins({ now }); } catch (err) { console.error('quiet check-ins failed:', err.message); }
    let activity = null;
    try { activity = await activityAlerts({ checkins: checkins?.results || {} }); } catch (err) { console.error('activity alerts failed:', err.message); }
    let reminders = null;
    try { reminders = await waitReminders({ now }); } catch (err) { console.error('wait reminders failed:', err.message); }
    // The role sync gets what is left of the function's 60 seconds (unfinished sellers are done on the next run).
    let discord = null;
    const budgetMs = Math.max(10e3, 50e3 - (Date.now() - now));
    try { discord = await syncAllSellers({ budgetMs }); } catch (err) { console.error('discord sync failed:', err.message); }
    res.json({ ok: true, checked: (ended || []).length, removed, cup, checkins, activity, reminders, discord });
});
