// GET /api/health — setup checklist. Shows WHAT is configured, never the secret values.
// Open https://<your-site>/api/health in a browser after every setup step.
//
// Public view: every check with ✅ / ❌ / ➖ and how to fix it, but no names, counts or addresses
// (no Discord server names, bot name, account numbers…), so it's no use for reconnaissance.
// Full view: set HEALTH_TOKEN in this Vercel project to any long random text, then open
// /api/health?token=<that text>. The full view is never cached.
import { timingSafeEqual } from 'crypto';
import { APP, admin, SUPABASE_URL, SUPABASE_PUBLIC_KEY, BUYER_URL, SELLER_URL, WEBHOOKS, DM_AVAILABLE, PUSH_AVAILABLE, discordBot, ROLE_IDS } from '../lib/server.js';
import { syncHealth } from '../lib/discord-sync.js';

const has = (n) => Boolean(process.env[n]);

function tokenMatches(given) {
    const want = process.env.HEALTH_TOKEN || '';
    if (want.length < 16 || typeof given !== 'string') return false;
    const a = Buffer.from(given), b = Buffer.from(want);
    return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req, res) {
    const full = tokenMatches(req.query?.token);
    // Public view: cached for a minute on Vercel's edge, so reloading can't run the bot into Discord's
    // rate limit. Full view: never stored anywhere.
    res.setHeader('Cache-Control', full ? 'private, no-store' : 'public, max-age=0, s-maxage=60');
    const checks = [];
    // private: the detail is only shown in the full view (names, counts, error texts)
    const add = (step, name, ok, detail, fix, { private: priv = false } = {}) =>
        checks.push({ step, check: name, ok, detail, priv, ...(ok ? {} : { fix }) });

    // --- Supabase settings
    const secretSet = has('SUPABASE_SECRET_KEY') || has('SUPABASE_SERVICE_ROLE_KEY');
    add('Vercel env', 'SUPABASE_URL', Boolean(SUPABASE_URL), SUPABASE_URL ? SUPABASE_URL.replace(/^https:\/\/([a-z0-9]{4}).*/, 'https://$1…supabase.co') : 'missing',
        'Add SUPABASE_URL in Vercel → Settings → Environment Variables, then redeploy.', { private: Boolean(SUPABASE_URL) });
    add('Vercel env', 'SUPABASE_PUBLISHABLE_KEY', Boolean(SUPABASE_PUBLIC_KEY), SUPABASE_PUBLIC_KEY ? 'set' : 'missing',
        'Add SUPABASE_PUBLISHABLE_KEY (Supabase → Project Settings → API Keys → publishable key), then redeploy.');
    add('Vercel env', 'SUPABASE_SECRET_KEY', secretSet, secretSet ? 'set' : 'missing',
        'Add SUPABASE_SECRET_KEY (Supabase → Project Settings → API Keys → secret key), then redeploy.');

    // --- Links between the two apps (public addresses anyway)
    add('Vercel env', 'BUYER_URL', Boolean(BUYER_URL), BUYER_URL || 'missing',
        'Add BUYER_URL (the buyer site address, e.g. https://echomarket-buyer.vercel.app) in this Vercel project, then redeploy.');
    add('Vercel env', 'SELLER_URL', Boolean(SELLER_URL), SELLER_URL || 'missing',
        'Add SELLER_URL (the seller site address, e.g. https://echomarket-seller.vercel.app) in this Vercel project, then redeploy.');

    // --- Database schema
    if (SUPABASE_URL && secretSet) {
        try {
            const db = admin();
            const { count: alliances, error } = await db.from('alliances').select('name', { count: 'exact', head: true });
            if (error) throw error;
            const { count: accounts } = await db.from('accounts').select('id', { count: 'exact', head: true });
            const { count: sellers } = await db.from('sellers').select('user_id', { count: 'exact', head: true }).eq('active', true);
            const { count: airlines } = await db.from('airlines').select('id', { count: 'exact', head: true });
            add('Database', 'schema.sql installed', true, `${alliances} alliances, ${accounts} accounts, ${airlines} airlines`, null, { private: true });
            // The newest parts of schema.sql (November 2026: Community Managers, custom budget rewards):
            // tell whether it has been re-run since.
            const { error: newest } = await db.from('sellers').select('community_manager').limit(1)
                .then((r) => (r.error ? r : db.from('budget_rewards').select('bonus_usd').limit(1)))
                .then((r) => (r.error ? r : db.from('market_bans').select('auto_step').limit(1)))
                .then((r) => (r.error ? r : db.from('sellers').select('unranked, activity_alert_at').limit(1)))
                .then((r) => (r.error ? r : db.from('accounts').select('resonant').limit(1)))
                .then((r) => (r.error ? r : db.from('sellers').select('vacation_days, vacation_until, vacation_news').limit(1)))
                .then((r) => (r.error ? r : db.from('missing_reports').select('vacation_sellers, relist_asked_at').limit(1)))
                .then((r) => (r.error ? r : db.from('vacation_grants').select('id').limit(1)))
                .then((r) => (r.error ? r : db.from('sellers').select('training, admin_training_at').limit(1)));
            add('Database', 'schema.sql up to date', !newest, newest ? 'older version' : 'latest',
                'Re-run supabase/schema.sql in the Supabase SQL Editor (safe to run again).');
            add('Database', 'at least one seller', sellers > 0, `${sellers} active seller(s)`,
                'Sign in on the seller site once, then add yourself to public.sellers (see the guide, step 5.3).', { private: true });
        } catch (err) {
            add('Database', 'schema.sql installed', false, err.message,
                'Run supabase/schema.sql in Supabase → SQL Editor (or ask Claude to run it through the Supabase connector).', { private: true });
        }
    }

    // --- Discord login (public auth settings endpoint)
    if (SUPABASE_URL && SUPABASE_PUBLIC_KEY) {
        try {
            const r = await fetch(`${SUPABASE_URL}/auth/v1/settings`, { headers: { apikey: SUPABASE_PUBLIC_KEY } });
            const s = await r.json();
            const others = Object.entries(s.external || {}).filter(([k, v]) => v && k !== 'discord' && k !== 'email').map(([k]) => k);
            add('Discord login', 'Discord provider enabled', Boolean(s.external?.discord), s.external?.discord ? 'enabled' : 'disabled',
                'Supabase → Authentication → Sign In / Providers → Discord: enable and paste the Discord Client ID + Secret.');
            add('Discord login', 'Email sign-up disabled', !s.external?.email, s.external?.email ? 'email sign-up is ON' : 'off',
                'Supabase → Authentication → Sign In / Providers → Email: turn it off so Discord is the only way in (one account per Discord user).');
            // One market account = one Discord user: no other way in.
            add('Discord login', 'No other sign-in methods', others.length === 0, others.length ? `also on: ${others.join(', ')}` : 'Discord only',
                'Supabase → Authentication → Sign In / Providers (and "Allow anonymous sign-ins"): turn off everything except Discord.');
        } catch (err) {
            add('Discord login', 'Supabase auth reachable', false, err.message, 'Check SUPABASE_URL.', { private: true });
        }
    }

    // --- Discord channel webhooks
    for (const [channel, url] of Object.entries(WEBHOOKS)) {
        if (!url) {
            add('Discord channels', `webhook: ${channel}`, false, 'not set (optional)',
                `Create a webhook in the "${channel}" channel and add DISCORD_WEBHOOK_${channel.toUpperCase()} in Vercel.`);
            continue;
        }
        try {
            const r = await fetch(url);
            const j = await r.json().catch(() => ({}));
            add('Discord channels', `webhook: ${channel}`, r.ok, r.ok ? `posts as "${j.name}"` : `Discord says HTTP ${r.status}`,
                'The webhook URL is wrong or the webhook was deleted. Create a new one and update the Vercel env var.', { private: r.ok });
        } catch (err) {
            add('Discord channels', `webhook: ${channel}`, false, err.message, 'Check the webhook URL.', { private: true });
        }
    }
    // Without the bot the role can't be looked up, so only say whether it's set (with the bot, see 'Discord roles').
    if (!DM_AVAILABLE || !has('DISCORD_ROLE_ID')) {
        add('Discord channels', 'DISCORD_ROLE_ID (pinged for new orders)', has('DISCORD_ROLE_ID'), has('DISCORD_ROLE_ID') ? 'set' : 'not set (optional)',
            'Discord → Server Settings → Roles → right-click the Verified Seller role → Copy Role ID (needs Developer Mode). Add as DISCORD_ROLE_ID in BOTH projects.');
    }

    // --- DM bot
    if (!DM_AVAILABLE) {
        add('Discord DMs', 'DISCORD_BOT_TOKEN', false, 'not set (optional)', 'Create a bot (guide step "DM bot") and add DISCORD_BOT_TOKEN in Vercel.');
    } else {
        try {
            const me = await discordBot('/users/@me');
            add('Discord DMs', 'bot token valid', me.ok, me.ok ? `bot is "${me.json.username}"` : `Discord says HTTP ${me.status}`,
                'The token is wrong or was reset. Discord Developer Portal → Bot → Reset Token, then update DISCORD_BOT_TOKEN.', { private: me.ok });
            if (me.ok) {
                const guilds = await discordBot('/users/@me/guilds');
                const list = guilds.ok ? guilds.json || [] : [];
                add('Discord DMs', 'bot is in your server', list.length > 0, list.length ? `in: ${list.map((g) => g.name).join(', ')}` : 'in no servers',
                    'Ask a server admin to open the bot invite link (guide step "Invite the bot").', { private: list.length > 0 });
                // The seller role is only looked up in this one server (recommended; see SETUP.md 8.2).
                const pinned = (process.env.DISCORD_GUILD_ID || '').split(',').map((x) => x.trim()).filter(Boolean);
                const pinnedOk = pinned.length > 0 && pinned.every((id) => list.some((g) => g.id === id));
                // Both sites need it: only members of this server may use the market, and roles are read here.
                add('Discord DMs', 'DISCORD_GUILD_ID (Echo server: members only)', pinnedOk,
                    pinned.length ? (pinnedOk ? 'set, bot is in it' : 'set, but the bot is not in that server') : 'not set (optional, recommended): anyone can sign in',
                    'Discord → right-click the Echo Alliances server icon → Copy Server ID (Developer Mode on). Add it as DISCORD_GUILD_ID in BOTH Vercel projects, then redeploy.');
                // Discord roles: the one new orders ping, and the three that give seller desk access.
                const roleNames = new Map();   // role id → "@name in server"
                for (const g of pinned.length ? list.filter((x) => pinned.includes(x.id)) : list) {
                    const roles = await discordBot(`/guilds/${g.id}/roles`);
                    for (const r of (roles.ok && roles.json) || []) roleNames.set(r.id, `@${r.name} in ${g.name}`);
                }
                const pingRole = process.env.DISCORD_ROLE_ID;
                // Order Pings: the bot-managed role new orders ping instead (sellers on vacation don't have it).
                {
                    const id = ROLE_IDS.orderPings;
                    add('Discord roles', 'DISCORD_ORDER_PINGS_ROLE_ID (Order Pings: pinged for new orders)', Boolean(id) && roleNames.has(id),
                        !id ? 'not set (optional): DISCORD_ROLE_ID is pinged' : roleNames.get(id) ? `${roleNames.get(id)}: pinged for new orders, kept on active sellers by the bot` : 'role not found in the server',
                        'Create an "Order Pings" role (no permissions, give it to nobody). Copy its ID and add it as DISCORD_ORDER_PINGS_ROLE_ID in BOTH Vercel projects, then redeploy.',
                        { private: Boolean(id) && roleNames.has(id) });
                }
                if (pingRole) {
                    add('Discord roles', 'DISCORD_ROLE_ID (pinged for new orders)', roleNames.has(pingRole), roleNames.get(pingRole) || 'role not found in the server',
                        'Set DISCORD_ROLE_ID to the Verified Seller role ID (Server Settings → Roles → right-click → Copy Role ID) in BOTH Vercel projects.', { private: roleNames.has(pingRole) });
                }
                // Moderation roles. Market Banned is read by both sites (it blocks the market).
                const modRoles = [['marketBanned', 'DISCORD_MARKET_BANNED_ROLE_ID', 'Market Banned', 'blocks the buyer market', 'BOTH']];
                // Optional gate: only members with the Resonants role (active members) may use the buyer market.
                if (APP === 'buyer') modRoles.push(['resonant', 'DISCORD_RESONANTS_ROLE_ID', 'Resonants', 'only members with it may use the market', 'BUYER']);
                // Optional: Alliance Leader. With the Lead Ambassador, the only people who may grant vacation days.
                if (APP === 'seller') modRoles.push(['allianceLeader', 'DISCORD_ALLIANCE_LEADER_ROLE_ID', 'Alliance Leader', 'may grant sellers vacation days (with the Lead Ambassador)', 'SELLER']);
                if (APP === 'seller') modRoles.push(['vacation', 'DISCORD_VACATION_ROLE_ID', 'Vacation', 'given by the bot while a seller is on vacation', 'SELLER']);
                modRoles.unshift(['marketAdmin', 'DISCORD_MARKET_ADMIN_ROLE_ID', 'Market Admin', APP === 'seller' ? 'admin rights on the seller desk' : 'may use the bot\'s /market commands', 'BOTH']);
                modRoles.splice(1, 0, ['communityManager', 'DISCORD_COMMUNITY_MANAGER_ROLE_ID', 'Community Manager', APP === 'seller' ? 'moderation, community and theft tools on the seller desk (no selling)' : 'may use the bot\'s /market commands', 'BOTH']);
                for (const [key, env, label, effect, where] of modRoles) {
                    const id = ROLE_IDS[key];
                    add('Discord roles', `${env} (${label})`, Boolean(id) && roleNames.has(id),
                        !id ? 'not set (optional, recommended)' : roleNames.get(id) ? `${roleNames.get(id)}: ${effect}` : 'role not found in the server',
                        `Discord → Server Settings → Roles → right-click "${label}" → Copy Role ID. Add it as ${env} in ${where === 'BOTH' ? 'BOTH Vercel projects' : `the ${where} Vercel project`}, then redeploy.`,
                        { private: Boolean(id) && roleNames.has(id) });
                }
                // Server boosters get budget Tier 3. Works without setup (Discord's own boost status); the role is optional.
                if (APP === 'buyer') {
                    const bid = ROLE_IDS.booster;
                    add('Discord roles', 'Server boosters → budget Tier 3', !bid || roleNames.has(bid),
                        !bid ? "automatic (Discord's boost status)" : roleNames.get(bid) ? `role: ${roleNames.get(bid)}` : 'DISCORD_BOOSTER_ROLE_ID not found in the server',
                        'Remove DISCORD_BOOSTER_ROLE_ID (boosters are detected automatically) or set it to the Server Booster role\'s ID.',
                        { private: true });
                    // Budget Tier 1 ($25B) / Tier 2 ($40B) from two Discord roles (optional: admins can also grant them).
                    for (const [key, env, label] of [['tier1', 'DISCORD_TIER1_ROLE_ID', 'budget Tier 1 · $25B'], ['tier2', 'DISCORD_TIER2_ROLE_ID', 'budget Tier 2 · $40B']]) {
                        const rid = ROLE_IDS[key];
                        add('Discord roles', `${env} (${label})`, Boolean(rid) && roleNames.has(rid),
                            !rid ? 'not set (optional)' : roleNames.get(rid) ? `role: ${roleNames.get(rid)}` : 'role not found in the server',
                            `Discord → Server Settings → Roles → right-click the role → Copy Role ID. Add it as ${env} in the BUYER Vercel project, then redeploy.`,
                            { private: Boolean(rid) && roleNames.has(rid) });
                    }
                }
                // Can the bot give and take the Market Banned role? Needs "Manage Roles" and a higher position.
                if (APP === 'seller' && ROLE_IDS.marketBanned && pinned.length) {
                    const roles = await discordBot(`/guilds/${pinned[0]}/roles`);
                    const botMember = await discordBot(`/guilds/${pinned[0]}/members/${me.json.id}`);
                    const all = (roles.ok && roles.json) || [];
                    const mine = all.filter((r) => (botMember.json?.roles || []).includes(r.id));
                    const perms = mine.reduce((p, r) => p | BigInt(r.permissions || 0), 0n);
                    const canManage = (perms & 0x10000000n) !== 0n || (perms & 0x8n) !== 0n;
                    const top = Math.max(0, ...mine.map((r) => r.position));
                    const target = all.find((r) => r.id === ROLE_IDS.marketBanned);
                    const ok = canManage && target && top > target.position;
                    add('Discord roles', 'bot can give the Market Banned role', Boolean(ok),
                        ok ? 'yes' : !canManage ? 'the bot has no "Manage Roles" permission' : 'the bot\'s role is below Market Banned',
                        'Server Settings → Roles: give the bot\'s role (Echo Market) the "Manage Roles" permission and drag it ABOVE Market Banned.');
                    // Punishment system: 5 warnings → the bot kicks the member (lib/moderation.js).
                    const canKick = (perms & 0x2n) !== 0n || (perms & 0x8n) !== 0n;
                    add('Discord roles', 'bot can kick (punishment system: 5 warnings)', canKick,
                        canKick ? 'yes (members whose top role is below the bot\'s)' : 'no "Kick Members" permission: kicks are logged for a moderator to do by hand',
                        'Server Settings → Roles: give the bot\'s role (Echo Market) the "Kick Members" permission.');
                }
                // Vacation / Order Pings roles and the order channels hidden during vacations (lib/discord-sync.js).
                if (APP === 'seller') {
                    for (const [name, ok, detail, fix] of await syncHealth()) add('Discord roles', name, ok, detail, fix, { private: true });
                }
                {
                    // Moderation log channel: bans, lifted bans and warnings are posted here by the bot
                    // (from the seller desk, and from the bot's /market commands on the buyer site).
                    const logId = process.env.DISCORD_LOG_CHANNEL_ID;
                    if (!logId) {
                        add('Discord roles', 'DISCORD_LOG_CHANNEL_ID (moderation log)', false, 'not set (optional, recommended)',
                            'Right-click the logging channel → Copy Channel ID. Add it as DISCORD_LOG_CHANNEL_ID in BOTH Vercel projects, then redeploy. The bot needs View Channel, Send Messages and Embed Links there.');
                    } else {
                        const ch = await discordBot(`/channels/${logId}`);
                        add('Discord roles', 'DISCORD_LOG_CHANNEL_ID (moderation log)', ch.ok, ch.ok ? `#${ch.json.name}` : `the bot can't see that channel (HTTP ${ch.status})`,
                            'Check the channel ID, and give the bot View Channel, Send Messages and Embed Links in that channel.', { private: ch.ok });
                    }
                }
                if (APP === 'seller') {
                    const explicit = has('DISCORD_LEAD_ROLE_ID') || has('DISCORD_AMBASSADOR_ROLE_ID') || has('DISCORD_VERIFIED_SELLER_ROLE_ID');
                    for (const [rank, key, label] of [['lead', 'DISCORD_LEAD_ROLE_ID', 'Lead Ambassador'],
                        ['ambassador', 'DISCORD_AMBASSADOR_ROLE_ID', 'Ambassador'], ['verified', 'DISCORD_VERIFIED_SELLER_ROLE_ID', 'Verified Seller']]) {
                        const id = ROLE_IDS[rank];
                        if (!has(key)) {
                            add('Discord roles', `${key} (${label} → seller desk)`, false,
                                explicit ? 'not set (optional)' : rank === 'verified' && id ? 'not set (optional, recommended): DISCORD_ROLE_ID is used instead' : 'not set (optional, recommended)',
                                `Discord → Server Settings → Roles → right-click "${label}" → Copy Role ID. Add it as ${key} in the SELLER Vercel project, then redeploy.`);
                            continue;
                        }
                        add('Discord roles', `${key} (${label} → seller desk)`, roleNames.has(id),
                            roleNames.get(id) ? `${roleNames.get(id)}: gets the seller desk${rank === 'lead' ? ' as admin' : ''}` : 'role not found in the server',
                            `Check ${key}: it must be the ID of the ${label} role in the Echo Alliances server.`, { private: roleNames.has(id) });
                    }
                }
            }
        } catch (err) {
            add('Discord DMs', 'bot reachable', false, err.message, 'Check DISCORD_BOT_TOKEN.', { private: true });
        }
    }

    // Discord slash commands (/market, /airline, /order) are answered by the buyer site.
    if (APP === 'buyer') {
        const key = (process.env.DISCORD_PUBLIC_KEY || '').trim();
        add('Discord commands', 'DISCORD_PUBLIC_KEY (bot commands)', /^[0-9a-f]{64}$/i.test(key),
            !key ? 'not set (optional)' : /^[0-9a-f]{64}$/i.test(key) ? 'set' : 'not a valid public key (64 characters, 0-9 and a-f)',
            'Discord Developer Portal → your app → General Information → copy the Public Key. Add it as DISCORD_PUBLIC_KEY in the BUYER Vercel project, redeploy, then set the Interactions Endpoint URL to ' + (BUYER_URL || 'https://<buyer site>') + '/api/discord/interactions.');

        // FFA page (buyer/lib/ffa.js): the bot reads #ffa-listings; a free AI model reads the posts.
        const ffa = (process.env.FFA_CHANNEL_ID || '').trim();
        add('FFA listings', 'FFA_CHANNEL_ID', /^\d{15,22}$/.test(ffa), !ffa ? 'not set (optional)' : /^\d{15,22}$/.test(ffa) ? 'set' : 'not a channel ID (digits only)',
            'Discord → right-click #ffa-listings → Copy Channel ID (turn on Developer Mode first). Add it as FFA_CHANNEL_ID in the BUYER Vercel project, then redeploy.');
        if (ffa && DM_AVAILABLE) {
            try {
                const r = await discordBot(`/channels/${ffa}/messages?limit=10`);
                const list = Array.isArray(r.json) ? r.json : [];
                add('FFA listings', 'bot can read #ffa-listings', r.ok, r.ok ? 'yes' : `Discord answered ${r.status}`,
                    'Ask a Discord admin to let the Echo Market bot (or its role) View Channel and Read Message History in #ffa-listings.');
                // Without the Message Content intent, Discord sends every message with empty text.
                const withText = list.some((m) => m.content || (m.embeds || []).length);
                if (r.ok && list.length) add('FFA listings', 'Message Content Intent', withText, withText ? 'on' : 'off: messages arrive without text',
                    'Discord Developer Portal → your app → Bot → Privileged Gateway Intents → switch on Message Content Intent → Save Changes.');
            } catch (err) {
                add('FFA listings', 'bot can read #ffa-listings', false, err.message, 'Check DISCORD_BOT_TOKEN.', { private: true });
            }
        }
        add('FFA listings', 'FFA_AI_KEY (AI reader)', has('FFA_AI_KEY'), has('FFA_AI_KEY') ? 'set' : 'not set (optional; a basic reader is used)',
            'Get a free API key at https://aistudio.google.com/apikey and add it as FFA_AI_KEY in the BUYER Vercel project, then redeploy.');
        if (ffa) {
            try {
                const { data } = await admin().from('market_settings').select('value').eq('key', 'ffa_sync').maybeSingle();
                const st = data?.value || {};
                if (st.at) add('FFA listings', 'last channel check', !st.error, st.error ? `failed: ${st.error}` : `ok, ${st.ok}${st.aiError ? ` (AI failed: ${String(st.aiError).slice(0, 120)}; the basic reader was used)` : ''}`,
                    'See the message above. Listings are checked again a few minutes after someone opens the FFA page.', { private: true });
                // Why recent posts are NOT on the FFA page (sold out, no aircraft found…). Full view only: post text.
                if (st.at && Array.isArray(st.hidden)) add('FFA listings', 'recent posts not shown', true,
                    st.hidden.length ? st.hidden.map((h) => `${h.at?.slice(0, 16).replace('T', ' ')} ${h.by}: ${h.why} · "${h.text}"`).join(' | ') : 'none',
                    '', { private: true });
            } catch { /* older database */ }
        }
    }

    // Daily clean-up of ended market bans (vercel.json "crons"), seller site only.
    if (APP === 'seller') {
        add('Moderation', 'CRON_SECRET (daily ban clean-up)', (process.env.CRON_SECRET || '').length >= 16,
            has('CRON_SECRET') ? ((process.env.CRON_SECRET || '').length >= 16 ? 'set' : 'too short (16+ characters)') : 'not set (optional, recommended)',
            'Add CRON_SECRET (any random text, 16+ characters) in the SELLER Vercel project, then redeploy. Without it, the Market Banned role is only removed when the person next opens the market.');
    }

    // 'at least one seller' is done in Part 5 (after the sites exist), so it doesn't block 'ready'.
    // --- Phone / browser alerts
    add('Phone alerts', 'VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY', PUSH_AVAILABLE, PUSH_AVAILABLE ? 'set' : 'not set (optional)',
        'Run "npx web-push generate-vapid-keys" and add both keys to BOTH Vercel projects (SETUP.md: "Phone alerts"), then redeploy.');
    // Testing-only switch that lets alerts go to extra addresses; must never be on a live site.
    add('Phone alerts', 'PUSH_EXTRA_HOSTS not set', !has('PUSH_EXTRA_HOSTS'), has('PUSH_EXTRA_HOSTS') ? 'set' : 'not set',
        'Delete PUSH_EXTRA_HOSTS from this Vercel project (it is for local testing only), then redeploy.');

    const required = checks.filter((c) => ['Vercel env', 'Database', 'Discord login'].includes(c.step) && c.check !== 'at least one seller');
    const ready = required.every((c) => c.ok);
    const next = checks.find((c) => !c.ok && !String(c.detail).includes('optional'));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(200).send(JSON.stringify({
        app: APP,
        ready,
        summary: ready ? '✅ Core setup complete. Optional items below add Discord channel posts and DMs.' : `❌ Not ready yet. Next: ${next?.fix || 'see checks'}`,
        ...(full ? {} : { note: 'Public view: names and numbers are hidden. Add ?token=<HEALTH_TOKEN> for full details.' }),
        checks: checks.map(({ priv, ...c }) => ({
            ...c,
            detail: priv && !full ? (c.ok ? 'ok' : 'problem (details in the full view)') : c.detail,
            ok: c.ok ? '✅' : (String(c.detail).includes('optional') ? '➖' : '❌')
        }))
    }, null, 2));
}
