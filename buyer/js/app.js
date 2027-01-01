// Echo Market — buyer app.
// Data lives in Supabase. Reads go straight to Supabase (protected by Row Level
// Security); anything that needs validation or Discord (placing / cancelling an
// order) goes through our Vercel API in /api.
import {
    html, useState, useEffect, useMemo, useRef, useCallback, sb, isConfigured, CONFIG, api, dbError, store,
    signInWithDiscord, fmtUSD, fmtUSDShort, fmtDate, fmtDuration, timeAgo, plural, STATUS, ACTIVE_STATUSES, CLOSED_STATUSES,
    StatusBadge, OrderStepper, ProgressBar, Icon, Toasts, toast, Modal, DialogHost, ask, Button, DiscordLogo,
    Spinner, EchoLoader, Avatar, EmptyState, NotConfigured, notifyBrowser, displayStatus, orderListValue, orderLines, ItemProgress,
    pushSupported, needsHomeScreen, pushSubscription, enablePush, disablePush, orderRef, OrderCode, greetingFor,
    orderAirlines, airlineNames, orderAlliances, deliverableTo, orderHelpers, deliveryShares, SellerShares, GuidedTour,
    t, tj, tx, useLang, LanguageMenu, greetingLine, setLang, savedLang, hasSavedLang, currentLang
} from './ui.js';

// Keep in sync with lib/pricing.js (the server re-checks everything).
const PRICE_LEVELS = [50, 60, 70, 80, 90];   // shown left to right, lowest first
const MAX_AIRLINES = 20;
const MAX_QTY = 500;
// Different aircraft types allowed in one order. Set from /api/me when the site opens (lib/pricing.js decides);
// this value is only used until then.
let MAX_TYPES = 5;
const typeCount = (cart) => new Set(cart.map((c) => c.model)).size;
// The buyer's own daily budget (24-hour limit at list price). Tier 0 = $10B; rewards and server boosting raise
// it. Set from /api/me when the site opens (the server checks the same limit on every order).
let DAILY_LIMIT_USD = 10_000_000_000;
let BUDGET_TIER = 0;
const LS_ANNOUNCEMENTS = 'echo_announcements_seen_v1';
// Most sellers are in Southeast Asia (same text and hours as the server's): 21:00–06:00 UTC+8.
const SEA_NIGHT_TEXT = "Heads-up: most of our sellers live in Southeast Asia, where it's night right now (21:00–06:00, UTC+8). Your order is safe in the queue, but it will probably be taken and delivered later than usual, once our sellers are back online. Thanks for your patience!";
// Written out in t('…') so the translation builder finds it (t(SEA_NIGHT_TEXT) with a variable is never translated).
const seaNightText = () => t("Heads-up: most of our sellers live in Southeast Asia, where it's night right now (21:00–06:00, UTC+8). Your order is safe in the queue, but it will probably be taken and delivered later than usual, once our sellers are back online. Thanks for your patience!");
const isSeaNight = (when = new Date()) => { const h = (new Date(when).getUTCHours() + 8) % 24; return h >= 21 || h < 6; };

const LS_CART = 'echo_cart_v2';
const LS_DEFAULT_AIRLINE = 'echo_default_airline_v2';
const LS_PRICE_LEVEL = 'echo_price_level_v3';   // v3 (2 Dec 2026): the default became 50%
const LS_TOUR = 'echo_tour_done_v1:';   // + user id
const LS_RULES = 'echo_rules_seen_v1:'; // + user id (backup for accounts.rules_seen_at)
const LS_PUNISHMENTS = 'echo_punishment_notice_v1';   // the one-time pop-up about the punishment system was shown

// The alliance's market rules (docs/market-rules.txt), word for word.
const MARKET_RULES = [
    'No arguments over the price or amount of aircraft(s).',
    'Do not re-sell the planes that you have bought through the market to outside. (You can sell them back in our alliance if you do not need the planes anymore, but you must sell them back at the percentage which you purchased it at)',
    'Do not buy any planes from the market if you did not order them.',
    'Refrain from having a full-on conversation within the tickets.'
];

const navItem = (id, label, icon) => ({ id, icon, get label() { return t(label); } });
const VIEWS = [navItem('home', 'Home', 'house'), navItem('shop', 'Shop', 'plane'), navItem('orders', 'Orders', 'package'), navItem('ffa', 'FFA', 'tag'), navItem('airlines', 'Airlines', 'building-2')];
const viewFromHash = () => {
    const h = window.location.hash.replace('#', '').split('/')[0];
    return VIEWS.some((v) => v.id === h) ? h : 'home';
};
// Home lives at the plain address (no "#home"); other views use #shop, #orders, #airlines.
const homeUrl = () => window.location.pathname + window.location.search;
const go = (view) => {
    if (view !== 'home') { window.location.hash = view; return; }
    if (window.location.hash) {
        history.pushState(null, '', homeUrl());
        window.dispatchEvent(new HashChangeEvent('hashchange'));   // tell the app the view changed
    }
};
// Click handler for links to a view: Home is switched in place instead of following href="/".
const navTo = (view) => (e) => {
    if (view !== 'home' || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    go('home');
};
const viewHref = (view) => (view === 'home' ? '/' : '#' + view);
// ECH- code → "#42", kept up to date from the loaded orders (notifications only know the code).
let SERIALS = {};
const refFor = (orderId) => (SERIALS[orderId] ? `#${SERIALS[orderId]}` : orderId);

// =========================================================================
function App() {
    const lang = useLang();   // re-render everything when the language changes
    const [authReady, setAuthReady] = useState(false);
    const [session, setSession] = useState(null);
    const [account, setAccount] = useState(null);
    // The language is also saved on the account (/api/me 'lang'), so DMs and phone alerts come in it too, on every
    // device: a device that chose one sends it; a device that never chose one takes the saved one.
    const langSynced = useRef(false);
    useEffect(() => {
        if (!account?.discord_id) return;
        if (!langSynced.current) {
            langSynced.current = true;
            if (hasSavedLang()) api('/api/me', { action: 'lang', lang: currentLang() }).catch(() => {});
            else api('/api/me', { action: 'lang' }).then((r) => { if (r.lang && r.lang !== currentLang()) setLang(r.lang, ['app']); }).catch(() => {});
            return;
        }
        api('/api/me', { action: 'lang', lang }).catch(() => {});
    }, [account?.discord_id, lang]);
    const [isSeller, setIsSeller] = useState(false);
    const [airlines, setAirlines] = useState([]);
    const [alliances, setAlliances] = useState([]);
    const [orders, setOrders] = useState([]);
    const [events, setEvents] = useState([]);
    const [marketMessages, setMarketMessages] = useState([]);   // from Market Admins (info / warning)
    const [orderMessages, setOrderMessages] = useState([]);     // with the seller team, per order
    const [missingReports, setMissingReports] = useState([]);   // "report missing planes", per order
    const [standing, setStanding] = useState(null);             // /api/me: Echo server member? market-banned?
    const [dataReady, setDataReady] = useState(false);
    const [pricelist, setPricelist] = useState([]);
    const [ffa, setFfa] = useState(null);                       // /api/ffa: listings from #ffa-listings

    const [view, setView] = useState(viewFromHash);
    const [cart, setCart] = useState(() => store.get(LS_CART, []));
    const [defaultAirlineId, setDefaultAirlineId] = useState(() => store.get(LS_DEFAULT_AIRLINE, null));
    const [priceLevel, setPriceLevel] = useState(() => store.get(LS_PRICE_LEVEL, 50));

    const [cartOpen, setCartOpen] = useState(false);
    const [notifOpen, setNotifOpen] = useState(false);
    const [sheetModel, setSheetModel] = useState(null);
    const [airlineForm, setAirlineForm] = useState(null); // { airline? }
    const [highlightOrder, setHighlightOrder] = useState(null);
    const [tourOpen, setTourOpen] = useState(false);
    const [rulesOpen, setRulesOpen] = useState(false);
    const [standingOpen, setStandingOpen] = useState(false);   // Account standing
    const [announcements, setAnnouncements] = useState([]);              // pop-ups from the admins, for everyone
    const [seenAnnouncements, setSeenAnnouncements] = useState(() => store.get(LS_ANNOUNCEMENTS, []));
    const [celebrated, setCelebrated] = useState(false);                 // the budget "thank you" was closed
    const [nightNotice, setNightNotice] = useState(false);               // order sent during the SEA night
    const [punishSeen, setPunishSeen] = useState(() => Boolean(store.get(LS_PUNISHMENTS, false)));   // one-time pop-up
    const [rulesFirst, setRulesFirst] = useState(false);   // first time: "I understand" marks them as read

    const userId = session?.user?.id;

    // ---------------- boot
    useEffect(() => {
        // Service worker for phone / browser alerts (also needed to show alerts on Android).
        try { navigator.serviceWorker?.register('/sw.js').catch(() => {}); } catch { /* unsupported */ }
        fetch('aircraft_pricelist.json').then((r) => r.json()).then(setPricelist)
            .catch(() => toast(t('Could not load the aircraft catalog. Refresh the page.'), 'error'));
        if (window.location.hash === '#home') history.replaceState(null, '', homeUrl());
        const onHash = () => {
            if (window.location.hash === '#home') history.replaceState(null, '', homeUrl());
            setView(viewFromHash());
        };
        window.addEventListener('hashchange', onHash);
        window.addEventListener('popstate', onHash);

        sb.auth.getSession().then(({ data }) => { setSession(data.session); setAuthReady(true); });
        const { data: sub } = sb.auth.onAuthStateChange((_event, s) => setSession(s));
        return () => { window.removeEventListener('hashchange', onHash); window.removeEventListener('popstate', onHash); sub.subscription.unsubscribe(); };
    }, []);

    useEffect(() => store.set(LS_CART, cart), [cart]);
    useEffect(() => store.set(LS_PRICE_LEVEL, priceLevel), [priceLevel]);
    useEffect(() => { if (defaultAirlineId) store.set(LS_DEFAULT_AIRLINE, defaultAirlineId); }, [defaultAirlineId]);

    // ---------------- load account data
    const loadAll = useCallback(async () => {
        if (!userId) return;
        const [acc, sel, air, all, ord, ev, mm, om, mr] = await Promise.all([
            sb.from('accounts').select('*').eq('id', userId).maybeSingle(),
            sb.from('sellers').select('active').eq('user_id', userId).maybeSingle(),
            sb.from('airlines').select('*').eq('owner_id', userId).order('created_at'),
            sb.from('alliances').select('name').order('sort_order'),
            sb.from('orders').select('*').eq('buyer_id', userId).order('created_at', { ascending: false }).limit(300),
            sb.from('order_events').select('*').eq('buyer_id', userId).order('created_at', { ascending: false }).limit(200),
            sb.from('market_messages').select('*').eq('account_id', userId).order('created_at', { ascending: false }).limit(100),
            sb.from('order_messages').select('*').eq('buyer_id', userId).order('created_at').limit(500),
            sb.from('missing_reports').select('*').eq('buyer_id', userId).order('created_at').limit(200)
        ]);
        const failed = [acc, air, all, ord, ev].find((r) => r.error);
        if (failed) toast(t('Could not load your data: {msg}', { msg: failed.error.message }), 'error');
        setAccount(acc.data || null);
        setIsSeller(Boolean(sel.data?.active));
        setAirlines(air.data || []);
        setAlliances((all.data || []).map((a) => a.name));
        setOrders(ord.data || []);
        setEvents(ev.data || []);
        setMarketMessages(mm.data || []);
        setOrderMessages(om.data || []);
        setMissingReports(mr.data || []);   // (empty until schema.sql has the table)
        setDataReady(true);
    }, [userId]);

    useEffect(() => {
        if (!userId) { setDataReady(false); setAccount(null); setAirlines([]); setOrders([]); setEvents([]); setStanding(null); return; }
        loadAll();
        // Members of the Echo server only, and not market-banned (checked with Discord by /api/me).
        api('/api/me').then(setStanding).catch(() => setStanding({ inGuild: true, ban: null, unknown: true }));
    }, [userId, loadAll]);

    // ---------------- FFA listings (#ffa-listings on Discord): loaded for the FFA page, and once for the
    // "may be listed on FFA" hints when the buyer has orders waiting for a seller.
    const hasPending = orders.some((o) => o.status === 'PENDING');
    const loadFfa = useCallback(() => api('/api/ffa').then(setFfa)
        .catch((err) => setFfa((f) => ({ ...(f || { available: true, listings: [] }), error: err.message }))), []);
    useEffect(() => {
        if (!userId) { setFfa(null); return; }
        if (view === 'ffa' || hasPending || cartOpen) loadFfa();
        if (view !== 'ffa') return;
        const timer = setInterval(() => { if (!document.hidden) loadFfa(); }, 60e3);
        const back = () => { if (!document.hidden) loadFfa(); };
        document.addEventListener('visibilitychange', back);
        return () => { clearInterval(timer); document.removeEventListener('visibilitychange', back); };
    }, [userId, view === 'ffa', hasPending, cartOpen]);

    // ---------------- live updates
    useEffect(() => {
        if (!userId) return;
        const channel = sb.channel('buyer-' + userId)
            .on('postgres_changes', { event: '*', schema: 'public', table: 'orders', filter: `buyer_id=eq.${userId}` }, (p) => {
                if (p.eventType === 'DELETE') setOrders((list) => list.filter((o) => o.id !== p.old.id));
                else setOrders((list) => [p.new, ...list.filter((o) => o.id !== p.new.id)]
                    .sort((a, b) => b.created_at.localeCompare(a.created_at)));
            })
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'order_events', filter: `buyer_id=eq.${userId}` }, (p) => {
                const ev = p.new;
                setEvents((list) => [ev, ...list.filter((e) => e.id !== ev.id)]);
                if (ev.actor_id !== userId) {
                    const text = describeEvent(ev);
                    toast(text, ev.kind === 'DECLINED' ? 'error' : 'success');
                    notifyBrowser(t('Order {ref}', { ref: refFor(ev.order_id) }), text, ev.order_id);
                }
            })
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'market_messages', filter: `account_id=eq.${userId}` }, (p) => {
                setMarketMessages((list) => [p.new, ...list.filter((m) => m.id !== p.new.id)]);
                const text = describeEvent(asInboxItem.market(p.new));
                toast(text, p.new.kind === 'warning' ? 'error' : 'info');
                notifyBrowser('Echo Market', text, 'mm' + p.new.id);
            })
            .on('postgres_changes', { event: '*', schema: 'public', table: 'announcements' }, (p) => {
                if (p.eventType === 'DELETE') setAnnouncements((list) => list.filter((a) => a.id !== p.old.id));
                else if (p.new?.id) setAnnouncements((list) => [p.new, ...list.filter((a) => a.id !== p.new.id)]);
            })
            .on('postgres_changes', { event: '*', schema: 'public', table: 'missing_reports', filter: `buyer_id=eq.${userId}` }, (p) => {
                if (p.new?.id) setMissingReports((list) => [...list.filter((r) => r.id !== p.new.id), p.new]);
            })
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'order_messages', filter: `buyer_id=eq.${userId}` }, (p) => {
                setOrderMessages((list) => [...list.filter((m) => m.id !== p.new.id), p.new]);
                if (p.new.from_role === 'seller') {
                    const text = describeEvent(asInboxItem.order(p.new));
                    toast(text, 'info');
                    notifyBrowser(t('Order {ref}', { ref: refFor(p.new.order_id) }), text, 'om' + p.new.id);
                }
            })
            .subscribe();
        // Catch up on anything missed while the tab was asleep.
        const onVisible = () => { if (document.visibilityState === 'visible') loadAll(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => { sb.removeChannel(channel); document.removeEventListener('visibilitychange', onVisible); };
    }, [userId, loadAll]);

    // ---------------- announcements from the admins (everyone, signed in or not)
    useEffect(() => {
        sb?.from('announcements').select('*').order('created_at', { ascending: false }).limit(20)
            .then(({ data }) => setAnnouncements(data || []));
    }, []);
    const seeAnnouncement = (id) => setSeenAnnouncements((list) => { const next = [...new Set([...list, id])].slice(-100); store.set(LS_ANNOUNCEMENTS, next); return next; });

    // ---------------- market rules: shown once on the first sign-in (remembered on the account), then in the 📜 menu
    useEffect(() => {
        if (!account || !userId) return;
        if (account.rules_seen_at || store.get(LS_RULES + userId, false)) return;
        setRulesFirst(true);
        setRulesOpen(true);
    }, [account?.id, userId]);
    const closeRules = async () => {
        setRulesOpen(false);
        if (!rulesFirst) return;
        setRulesFirst(false);
        store.set(LS_RULES + userId, true);
        const now = new Date().toISOString();
        setAccount((a) => a && { ...a, rules_seen_at: now });
        await sb.from('accounts').update({ rules_seen_at: now }).eq('id', userId);   // older database: the device remembers
    };

    // ---------------- first-time walkthrough
    // Shown once to new buyers (after the rules): account under 7 days old, no orders yet, not finished/skipped on this device.
    useEffect(() => {
        if (!dataReady || !account || !userId || rulesOpen) return;
        if (store.get(LS_TOUR + userId, false)) return;
        const isNew = Date.now() - new Date(account.created_at).getTime() < 7 * 864e5;
        if (isNew && orders.length === 0) setTourOpen(true);
    }, [dataReady, account?.id, userId, rulesOpen]);
    const endTour = () => { setTourOpen(false); store.set(LS_TOUR + userId, true); };

    // ---------------- derived
    SERIALS = Object.fromEntries(orders.filter((o) => o.serial).map((o) => [o.id, o.serial]));
    const defaultAirline = airlines.find((a) => a.id === defaultAirlineId) || airlines[0] || null;
    const cartCount = cart.reduce((s, it) => s + it.qty, 0);
    const lastSeen = account?.notifications_seen_at || new Date(0).toISOString();
    const inbox = [
        ...events.filter((e) => e.actor_id !== userId),
        ...marketMessages.map(asInboxItem.market),
        ...orderMessages.filter((m) => m.from_role === 'seller').map(asInboxItem.order)
    ].sort((a, b) => b.created_at.localeCompare(a.created_at));
    const adminNotices = marketMessages.filter((m) => m.created_at > (account?.notifications_seen_at || ''));
    const unread = inbox.filter((e) => e.created_at > lastSeen).length;
    const activeOrders = orders.filter((o) => ACTIVE_STATUSES.includes(o.status));
    const spent24h = orders
        .filter((o) => !CLOSED_STATUSES.includes(o.status) && Date.now() - new Date(o.created_at).getTime() < 864e5)
        .reduce((s, o) => s + orderListValue(o), 0);   // 24h limit counts list price

    // ---------------- actions
    const requireAirline = () => {
        if (!session) { signInWithDiscord(); return false; }
        if (!airlines.length) { setAirlineForm({}); toast(t('Create an airline profile first — orders are placed for an airline.')); return false; }
        return true;
    };
    const addToCart = (line) => {
        setCart((c) => {
            const i = c.findIndex((x) => x.model === line.model && x.pricePercent === line.pricePercent && (x.note || '') === (line.note || ''));
            if (i === -1) return [...c, line];
            const next = [...c];
            next[i] = { ...next[i], qty: Math.min(MAX_QTY, next[i].qty + line.qty) };
            return next;
        });
        toast(t('Added {n}× {model} to your order.', { n: line.qty, model: line.model }), 'success');
    };
    const markNotificationsSeen = async () => {
        const now = new Date().toISOString();
        setAccount((a) => a && { ...a, notifications_seen_at: now });
        await sb.from('accounts').update({ notifications_seen_at: now }).eq('id', userId);
    };
    const signOut = async () => { await sb.auth.signOut(); go('home'); };

    if (!authReady) return html`<${FullPageSpinner} />`;
    if (session && !standing) return html`<${FullPageSpinner} />`;
    if (session && standing && (!standing.inGuild || standing.ban || standing.bannedRole || standing.timedOutUntil || standing.resonant === false)) {
        return html`<${MarketGate} standing=${standing} account=${account} onSignOut=${signOut} />`;
    }
    // Everyone goes through the "Cleared for takeoff" welcome once (rules + how not to take others' planes).
    if (session && standing?.welcomeDone === false) {
        window.location.replace('/welcome.html');
        return html`<${FullPageSpinner} />`;
    }

    if (standing?.budget?.limit) { DAILY_LIMIT_USD = standing.budget.limit; BUDGET_TIER = standing.budget.tier || 0; }
    if (standing?.maxTypes) MAX_TYPES = standing.maxTypes;
    const shared = { session, account, airlines, alliances, orders, events, pricelist, cart, priceLevel, dataReady };
    // One pop-up at a time: rules first, then the budget "thank you", then announcements (the tour waits for rules).
    const celebrate = session && standing?.budget?.celebrate && !celebrated && !rulesOpen && !tourOpen;
    // The punishment system and re-list rule (27 November 2026): a one-time pop-up for everyone signed in, after
    // the rules and the tour. New buyers also learn it in the welcome walkthrough; it stays in the rules window.
    const punishNotice = session && account && !punishSeen && !rulesOpen && !celebrate && !tourOpen && !nightNotice;
    const seePunish = () => { store.set(LS_PUNISHMENTS, true); setPunishSeen(true); };
    const nextAnnouncement = !rulesOpen && !celebrate && !tourOpen && !nightNotice && !punishNotice ? announcements.find((a) => !seenAnnouncements.includes(a.id)) : null;

    return html`<div className="min-h-screen pb-28 lg:pb-12">
        <${Header} ...${shared} view=${view} cartCount=${cartCount} unread=${unread} isSeller=${isSeller}
            defaultAirline=${defaultAirline} activeCount=${activeOrders.length}
            onCart=${() => setCartOpen(true)} onBell=${() => setNotifOpen(true)} onSignOut=${signOut} onTour=${() => setTourOpen(true)} onRules=${() => setRulesOpen(true)} onStanding=${() => setStandingOpen(true)} />

        <main className="max-w-6xl mx-auto px-4 md:px-6 pt-4 md:pt-8 space-y-6">
            ${view !== 'home' && html`<${NextStep} ...${shared} view=${view} activeOrders=${activeOrders}
                onCreateAirline=${() => setAirlineForm({})} onOpenCart=${() => setCartOpen(true)} />`}

            ${view === 'home' && html`<${HomeView} ...${shared} activeOrders=${activeOrders} inbox=${inbox} announcements=${announcements} ffa=${ffa}
                spent24h=${spent24h} cartCount=${cartCount} onOpenCart=${() => setCartOpen(true)} adminNotices=${adminNotices}
                onOpenOrder=${(id) => { if (!id) return; setHighlightOrder(id); go('orders'); }}
                guide=${html`<${NextStep} ...${shared} view=${view} activeOrders=${activeOrders}
                    onCreateAirline=${() => setAirlineForm({})} onOpenCart=${() => setCartOpen(true)} />`} />`}

            ${view === 'shop' && html`<${ShopView} ...${shared} setPriceLevel=${setPriceLevel}
                onPick=${(model) => (requireAirline() ? setSheetModel(model) : null)} />`}
            ${view === 'orders' && html`<${OrdersView} ...${shared} highlight=${highlightOrder}
                orderMessages=${orderMessages} onMessage=${(m) => setOrderMessages((list) => [...list.filter((x) => x.id !== m.id), m])}
                missingReports=${missingReports} onReported=${(r) => setMissingReports((list) => [...list.filter((x) => x.id !== r.id), r])}
                onOrderChanged=${(o) => setOrders((list) => list.map((x) => (x.id === o.id ? o : x)))} ffa=${ffa} />`}
            ${view === 'ffa' && html`<${FfaView} ...${shared} ffa=${ffa} onRefresh=${loadFfa} />`}
            ${view === 'airlines' && html`<${AirlinesView} ...${shared}
                defaultAirline=${defaultAirline} setDefaultAirlineId=${setDefaultAirlineId}
                onCreate=${() => setAirlineForm({})} onEdit=${(a) => setAirlineForm({ airline: a })}
                setAirlines=${setAirlines} />`}
        </main>

        <${BottomNav} view=${view} cartCount=${cartCount} activeCount=${activeOrders.length} onCart=${() => setCartOpen(true)} />

        <${AircraftSheet} aircraft=${pricelist.find((a) => a.model === sheetModel)} priceLevel=${priceLevel}
            inCart=${cart.filter((c) => c.model === sheetModel).reduce((s, c) => s + c.qty, 0)}
            typesFull=${typeCount(cart) >= MAX_TYPES && !cart.some((c) => c.model === sheetModel)}
            onClose=${() => setSheetModel(null)}
            onAdd=${(line) => { addToCart(line); setSheetModel(null); }} />

        <${CartDrawer} open=${cartOpen} onClose=${() => setCartOpen(false)} cart=${cart} setCart=${setCart} ffa=${ffa}
            pricelist=${pricelist} airlines=${airlines} defaultAirline=${defaultAirline} spent24h=${spent24h}
            session=${session} onCreateAirline=${() => setAirlineForm({})}
            onPlaced=${(order) => {
                setCart([]); setCartOpen(false);
                setOrders((list) => [order, ...list.filter((o) => o.id !== order.id)]);
                setHighlightOrder(order.id); go('orders'); loadAll();
                toast(t("Order {ref} sent! Sellers have been notified — you'll see here when one takes it.", { ref: orderRef(order) }), 'success');
                if (isSeaNight(order.created_at)) setNightNotice(true);
            }} />

        <${NotificationsPanel} open=${notifOpen} inbox=${inbox} lastSeen=${lastSeen} account=${account} setAccount=${setAccount}
            onClose=${() => { setNotifOpen(false); if (unread) markNotificationsSeen(); }}
            onOpenOrder=${(id) => { if (!id) return; setNotifOpen(false); setHighlightOrder(id); go('orders'); if (unread) markNotificationsSeen(); }} />

        <${AirlineForm} state=${airlineForm} alliances=${alliances} count=${airlines.length} userId=${userId}
            onClose=${() => setAirlineForm(null)}
            onSaved=${(a, isNew) => {
                setAirlines((list) => isNew ? [...list, a] : list.map((x) => (x.id === a.id ? a : x)));
                if (isNew && airlines.length === 0) setDefaultAirlineId(a.id);
                setAirlineForm(null);
                toast(isNew ? t('{name} is ready. Now pick some aircraft!', { name: a.name }) : t('{name} updated.', { name: a.name }), 'success');
                if (isNew && airlines.length === 0) go('shop');
            }} />

        ${rulesOpen && html`<${RulesModal} first=${rulesFirst} onClose=${closeRules} />`}
        ${standingOpen && html`<${StandingModal} account=${account} onClose=${() => setStandingOpen(false)} />`}
        ${celebrate && html`<${BudgetCelebration} budget=${standing.budget} name=${account?.display_name || account?.discord_username || ''}
            onClose=${() => { setCelebrated(true); api('/api/me', { action: 'budget-seen', key: standing.budget.key }).catch(() => {}); }} />`}
        ${nightNotice && html`<${Modal} open=${true} onClose=${() => setNightNotice(false)} title=${t('🌙 Your order is in, expect a wait')} size="sm"
            footer=${html`<${Button} onClick=${() => setNightNotice(false)}>${t('Got it')}<//>`}>
            <p className="text-sm text-slate-200 leading-relaxed">${seaNightText()}</p>
        <//>`}
        ${punishNotice && html`<${Modal} open=${true} onClose=${seePunish} size="sm" title=${t('📢 New: punishment system')}
            subtitle=${t('The Echo server moderators and the market now follow the same rules.')}
            footer=${html`<${LanguageMenu} packs=${['app']} up=${true} className="mr-auto" /><${Button} icon="check" onClick=${seePunish}>${t('Got it')}<//>`}>
            <${PunishmentInfo} />
        <//>`}
        ${nextAnnouncement && html`<${Modal} open=${true} onClose=${() => seeAnnouncement(nextAnnouncement.id)} size="sm"
            title=${nextAnnouncement.title || t('📣 Notice from the Market Admins')} subtitle=${`${nextAnnouncement.created_by_name || t('Market Admins')} · ${timeAgo(nextAnnouncement.created_at)}`}
            footer=${html`<${Button} onClick=${() => seeAnnouncement(nextAnnouncement.id)}>${t('Got it')}<//>`}>
            <p className="text-sm text-slate-200 whitespace-pre-line break-words leading-relaxed">${nextAnnouncement.body}</p>
        <//>`}

        ${tourOpen && html`<${GuidedTour} steps=${TOUR_STEPS} label=${t('Echo Market tour')} name=${account?.display_name || account?.discord_username || ''}
            finishLabel=${airlines.length ? t('Done') : t('Create my airline')} finishIcon=${airlines.length ? 'check' : 'plus'}
            onDone=${(finished) => { endTour(); if (finished && !airlines.length) { go('airlines'); setAirlineForm({}); } }} />`}

        <${Toasts} />
        <${DialogHost} />
    </div>`;
}

// =========================================================================
//  First-time walkthrough: spotlights the real buttons, one short step each.
// =========================================================================
// Step texts are English keys: GuidedTour shows them in the chosen language (tx).
const TOUR_STEPS = [
    { target: null, icon: 'plane-takeoff', title: (n) => (n ? t('Welcome to Echo Market, {name}!', { name: n }) : t('Welcome to Echo Market!')),
      text: 'A 30-second tour of how ordering works. You can skip it any time.' },
    { target: 'airlines', icon: 'building-2', title: () => t('1 · Create your airline'),
      // Phones: Airlines is in the account menu (the tour spotlights the profile picture there), not in the bottom bar.
      get text() { return window.matchMedia('(min-width: 1024px)').matches ? t('Orders are placed on behalf of an airline. Make one here (up to 20), each with its alliance.')
          : t('Orders are placed on behalf of an airline. Tap your profile picture, then My airlines, to make one (up to 20), each with its alliance.'); } },
    { target: 'shop', icon: 'plane', title: () => t('2 · Pick aircraft'),
      text: 'Choose a model, how many, and a price level: the % of the in-game list price you pay.' },
    { target: 'cart', icon: 'shopping-cart', title: () => t('3 · Review and send'),
      text: 'Your picks collect here. Pick which of your airlines can receive them (one or more), then send the order.' },
    { target: 'bell', icon: 'bell', title: () => t('4 · Follow your order'),
      text: "A seller takes it and sells you the aircraft in-game. Updates land here; turn on Discord DMs to get them even when you're away." },
    { target: 'rules', icon: 'scroll-text', title: () => t('5 · Market rules'),
      text: 'The alliance market rules are always one tap away, right here.' }
];

// =========================================================================
//  Budget rewards: a "thank you" with fireworks, once per new reward (or when someone starts boosting).
// =========================================================================
const usdB = (n) => `$${+(n / 1e9).toFixed(1)}B`;   // $25B, $2.5B
function BudgetCelebration({ budget, name, onClose }) {
    const booster = budget.source === 'booster';
    const until = budget.expiresAt ? new Date(budget.expiresAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : null;
    return html`<${Fireworks} />
        <${Modal} open=${true} onClose=${onClose} size="sm" title=${booster ? t('💜 Thank you for boosting!') : t('🎉 Thank you!')}
            footer=${html`<${Button} icon="heart" onClick=${onClose}>${t("You're welcome")}<//>`}>
            <div className="text-center space-y-3">
                <p className="label text-sky-300">${booster ? t('Server booster') : budget.source === 'role' ? t('Role reward · Tier {n}', { n: budget.tier }) : budget.source === 'reward' ? t('Reward · Tier {n}', { n: budget.tier }) : t('Special reward')}${budget.bonus ? ` · ${t('+{amount} extra', { amount: usdB(budget.bonus) })}` : ''}</p>
                <p className="text-4xl font-black text-white tracking-tight">${usdB(budget.limit)}<span className="text-base font-bold text-slate-400"> ${t('daily budget')}</span></p>
                <p className="text-sm text-slate-200 leading-relaxed">${booster
                    ? (name ? t('{name}, thank you for boosting the Echo Alliances server! Your boost keeps our community going. As a thank-you, your daily market budget is {limit} instead of {normal} for as long as you boost.', { name, limit: usdB(budget.limit), normal: usdB(10e9) })
                        : t('Thank you for boosting the Echo Alliances server! Your boost keeps our community going. As a thank-you, your daily market budget is {limit} instead of {normal} for as long as you boost.', { limit: usdB(budget.limit), normal: usdB(10e9) }))
                    : (name ? t('{name}, thank you for your active dedication to our Echo Alliances community! As a thank-you, your daily market budget has been raised to {limit} (normally {normal}).', { name, limit: usdB(budget.limit), normal: usdB(10e9) })
                        : t('Thank you for your active dedication to our Echo Alliances community! As a thank-you, your daily market budget has been raised to {limit} (normally {normal}).', { limit: usdB(budget.limit), normal: usdB(10e9) }))}</p>
                ${!booster && html`<p className="text-xs text-slate-400">${budget.source === 'role' ? t('Comes with your Discord role: it applies for as long as you have it.') : until ? t('Valid until {date}.', { date: until }) : t('No end date.')}</p>`}
            </div>
        <//>`;
}
// A short burst of fireworks over the page (skipped for people who prefer reduced motion).
function Fireworks() {
    const ref = useRef(null);
    useEffect(() => {
        const canvas = ref.current;
        if (!canvas || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
        const ctx = canvas.getContext('2d');
        const dpr = window.devicePixelRatio || 1;
        const size = () => { canvas.width = innerWidth * dpr; canvas.height = innerHeight * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); };
        size(); window.addEventListener('resize', size);
        const colors = ['#c4b5fd', '#a78bfa', '#f9a8d4', '#ffffff', '#fde68a', '#93c5fd'];
        const parts = [];
        const burst = () => {
            const x = innerWidth * (0.15 + Math.random() * 0.7), y = innerHeight * (0.12 + Math.random() * 0.4);
            const color = colors[Math.floor(Math.random() * colors.length)];
            for (let i = 0; i < 70; i++) {
                const a = (Math.PI * 2 * i) / 70, v = 1.5 + Math.random() * 3.5;
                parts.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 1, color });
            }
        };
        const start = performance.now();
        let last = 0, frame;
        const tick = (t) => {
            if (t - start < 3200 && t - last > 380) { burst(); last = t; }
            ctx.clearRect(0, 0, innerWidth, innerHeight);
            for (let i = parts.length - 1; i >= 0; i--) {
                const p = parts[i];
                p.x += p.vx; p.y += p.vy; p.vy += 0.05; p.vx *= 0.985; p.life -= 0.012;
                if (p.life <= 0) { parts.splice(i, 1); continue; }
                ctx.globalAlpha = p.life; ctx.fillStyle = p.color;
                ctx.beginPath(); ctx.arc(p.x, p.y, 2.2, 0, Math.PI * 2); ctx.fill();
            }
            if (parts.length || t - start < 3200) frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
        return () => { cancelAnimationFrame(frame); window.removeEventListener('resize', size); };
    }, []);
    return ReactDOM.createPortal(html`<canvas ref=${ref} className="fixed inset-0 w-full h-full pointer-events-none z-[70]" aria-hidden="true"></canvas>`, document.body);
}

// The market rules. First sign-in: must be acknowledged; afterwards opened from the 📜 button or the account menu.
function RulesModal({ first, onClose }) {
    // The rules themselves stay in English (the official wording); a translated note says so.
    return html`<${Modal} open=${true} onClose=${onClose} title=${t('Echo Market rules')} size="sm"
        subtitle=${first ? t('Please read these before you order.') : t('The alliance market rules.')}
        footer=${html`<${LanguageMenu} packs=${['app']} up=${true} className="mr-auto" />
            <${Button} icon=${first ? 'check' : null} onClick=${onClose}>${first ? t('I understand') : t('Close')}<//>`}>
        ${currentLangNote()}
        <ol className="space-y-3" lang="en">
            ${MARKET_RULES.map((rule, i) => html`<li key=${i} className="flex gap-3 text-sm text-slate-200 leading-relaxed">
                <span className="w-6 h-6 shrink-0 rounded-full bg-sky-400/15 text-sky-300 text-xs font-black flex items-center justify-center">${i + 1}</span>
                <span>${rule}</span>
            </li>`)}
        </ol>
        <div className="mt-5 pt-4 border-t border-slate-800"><${PunishmentInfo} /></div>
    <//>`;
}

// The punishment system and the 24-hour re-list rule (Echo server moderators and the market, 27 November 2026).
// Shown once as a pop-up, and always in the rules window. Seller desk: lib/moderation.js applies it.
function PunishmentInfo() {
    const steps = [[3, t('3-day market ban'), '#FB923C'], [4, t('7-day market ban'), '#F43F5E'], [5, t('Kick from the Echo server'), '#DC2626']];
    return html`<div className="space-y-4">
        <div>
            <p className="text-sm font-extrabold text-white flex items-center gap-2"><${Icon} name="rotate-ccw" className="w-4 h-4 text-sky-300" />${t("Bought planes that weren't ordered for you?")}</p>
            <ul className="mt-2 space-y-1.5 text-sm text-slate-200 leading-relaxed">
                <li className="flex gap-2"><span className="text-amber-300">⚠️</span><span>${t('You get a warning on your Echo Market record (by DM), and a reminder in #market-chat.')}</span></li>
                <li className="flex gap-2"><span className="text-emerald-300">✅</span><span>${t('Re-list the planes for their buyer within 24 hours, and the warning is removed from your record.')}</span></li>
                <li className="flex gap-2"><span className="text-rose-300">⛔</span><span>${t('Re-listed later, or not at all: the warning stays.')}</span></li>
            </ul>
        </div>
        <div>
            <p className="text-sm font-extrabold text-white flex items-center gap-2"><${Icon} name="gavel" className="w-4 h-4 text-rose-300" />${t('Punishments')}</p>
            <ol className="mt-2 grid grid-cols-3 gap-2">${steps.map(([n, label, color]) => html`<li key=${n} className="p-2.5 rounded-2xl border border-slate-800 bg-slate-950/60 text-center">
                <p className="text-lg font-black" style=${{ color }}>${t('{n} warnings', { n })}</p>
                <p className="text-[11px] text-slate-300 leading-tight mt-0.5">${label}</p>
            </li>`)}</ol>
            <p className="text-xs text-slate-500 mt-2">${t('Bans already running stay as they are. Your record is always under Account standing in the menu.')}</p>
        </div>
    </div>`;
}

// "The market rules are in English (the official version)." in the chosen language; nothing in English.
function currentLangNote() {
    const note = t('The market rules are shown in English: that is the official wording.');
    return note === 'The market rules are shown in English: that is the official wording.' ? null
        : html`<p className="text-xs text-sky-300 mb-3 flex gap-1.5"><${Icon} name="languages" className="w-3.5 h-3.5 mt-px shrink-0" />${note}</p>`;
}

function describeEvent(ev) {
    const ev2 = { ...ev, order_id: refFor(ev.order_id) };
    return describe(ev2);
}
// Admin messages and seller replies, shaped like order events for the inbox.
const asInboxItem = {
    market: (m) => ({ id: 'mm' + m.id, created_at: m.created_at, kind: m.kind === 'warning' ? 'ADMIN_WARNING' : m.source === 'seller' ? 'SELLER_INFO' : 'ADMIN_INFO',
        order_id: null, actor_id: null, actor_name: m.sent_by_name || t('Market Admins'), message: m.body }),
    order: (m) => ({ id: 'om' + m.id, created_at: m.created_at, kind: 'SELLER_MESSAGE', order_id: m.order_id,
        actor_id: m.author_id, actor_name: `${m.author_name} · ${t('seller team')}`, message: m.body })
};
function describe(ev) {
    switch (ev.kind) {
        case 'ADMIN_WARNING': return t('⚠️ Warning from the Market Admins: {message}', { message: ev.message });
        case 'ADMIN_INFO': return t('📣 Message from the Market Admins: {message}', { message: ev.message });
        case 'SELLER_INFO': return t('📣 Message from the seller team: {message}', { message: ev.message });
        case 'SELLER_MESSAGE': return t('{ref}: the seller team wrote "{message}"', { ref: ev.order_id, message: ev.message });
        case 'CLAIMED': return `${ev.order_id}: ${ev.message ? tx(ev.message) : t('A seller took your order.')}`;
        case 'RELEASED': return /stopped delivering/.test(ev.message || '') ? `${ev.order_id}: ${tx(ev.message)}` : t('{ref}: the seller released it — waiting for another seller.', { ref: ev.order_id });
        case 'HANDOFF': return `${ev.order_id}: ${ev.message ? tx(ev.message) : t('the seller passed on the rest — waiting for a new seller.')}`;
        case 'PROGRESS': return `${t('{ref}: {n} delivered.', { ref: ev.order_id, n: ev.filled })} ${tx(ev.message || '')}`.trim();
        case 'FULFILLED': return `${t('{ref} is fully delivered!', { ref: ev.order_id })} ${tx(ev.message || '')}`.trim();
        case 'DECLINED': return t('{ref} was declined: {reason}', { ref: ev.order_id, reason: ev.message || '' });
        case 'NOTE': return t('{ref}: new note from the seller — "{message}"', { ref: ev.order_id, message: ev.message });
        case 'CANCELLED': return t('{ref} was cancelled.', { ref: ev.order_id });
        case 'RENAMED': return `${ev.order_id}: ${tx(ev.message)}`;
        case 'JOINED': return `${ev.order_id}: ${tx(ev.message)}`;
        case 'MISSING': return `${ev.order_id}: ${tx(ev.message)}`;
        default: return `${ev.order_id}: ${ev.message ? tx(ev.message) : t('updated')}`;
    }
}

// =========================================================================
//  Layout
// =========================================================================
function FullPageSpinner() {
    return html`<${EchoLoader} full />`;
}

function Header({ session, account, view, cartCount, unread, isSeller, activeCount, onCart, onBell, onSignOut, onTour, onRules, onStanding }) {
    const [menu, setMenu] = useState(false);
    const menuRef = useRef(null);
    // The account menu closes when you click or tap anywhere outside it, or press Escape.
    useEffect(() => {
        if (!menu) return;
        const outside = (e) => { if (menuRef.current && !menuRef.current.contains(e.target)) setMenu(false); };
        const esc = (e) => { if (e.key === 'Escape') setMenu(false); };
        document.addEventListener('pointerdown', outside);
        document.addEventListener('keydown', esc);
        return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', esc); };
    }, [menu]);
    return html`<header className="sticky top-0 z-40 bg-page/85 backdrop-blur border-b border-slate-800/80">
        <div className="max-w-6xl mx-auto px-4 md:px-6 h-14 md:h-16 flex items-center gap-2 sm:gap-3">
            <a href="/" onClick=${navTo('home')} className="flex items-center gap-2.5 shrink-0" aria-label="Echo Market">
                <img src="echo_logo.png" alt="" className="w-8 h-8 rounded-lg" />
                <span className="hidden min-[360px]:inline font-extrabold tracking-tight text-white">Echo Market</span>
            </a>
            <nav className="hidden lg:flex items-center gap-1 ml-6">
                ${VIEWS.map((v) => html`<a key=${v.id} href=${viewHref(v.id)} onClick=${navTo(v.id)} data-tour=${v.id}
                    className=${`px-3.5 py-2 rounded-full text-sm font-bold flex items-center gap-2 transition-colors ${view === v.id ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-white'}`}>
                    ${v.label}
                    ${v.id === 'orders' && activeCount > 0 && html`<span className="text-[10px] px-1.5 rounded-full bg-sky-400 text-slate-950">${activeCount}</span>`}
                </a>`)}
            </nav>
            <div className="flex-1"></div>
            <${LanguageMenu} packs=${['app']} />
            <button onClick=${onRules} className="flex items-center justify-center w-10 h-10 rounded-full hover:bg-slate-800 text-slate-400 hover:text-slate-200" aria-label=${t('Market rules')} title=${t('Market rules')} data-tour="rules">
                <${Icon} name="scroll-text" className="w-[18px] h-[18px]" />
            </button>
            ${session ? html`
                <button onClick=${onCart} className="hidden lg:flex relative items-center justify-center w-10 h-10 rounded-full hover:bg-slate-800 text-slate-300" aria-label=${t('Open your order')} data-tour="cart">
                    <${Icon} name="shopping-cart" className="w-5 h-5" />
                    ${cartCount > 0 && html`<span className="absolute -top-0.5 -right-0.5 min-w-5 h-5 px-1 rounded-full bg-sky-400 text-slate-950 text-[10px] font-black flex items-center justify-center">${cartCount}</span>`}
                </button>
                <button onClick=${onBell} className="relative flex items-center justify-center w-10 h-10 rounded-full hover:bg-slate-800 text-slate-300" aria-label=${t('Notifications')} data-tour="bell">
                    <${Icon} name="bell" className="w-5 h-5" />
                    ${unread > 0 && html`<span className="absolute -top-0.5 -right-0.5 min-w-5 h-5 px-1 rounded-full bg-rose-500 text-white text-[10px] font-black flex items-center justify-center">${unread}</span>`}
                </button>
                <div className="relative" ref=${menuRef}>
                    <button onClick=${() => setMenu(!menu)} aria-label=${t('Account menu')} aria-expanded=${menu} data-tour="airlines" className=${`flex items-center gap-1.5 h-10 pl-1 pr-2 rounded-full hover:bg-slate-800 ${view === 'airlines' ? 'max-lg:bg-slate-800' : ''}`}>
                        <${Avatar} account=${account} />
                        <${Icon} name="chevron-down" className="w-4 h-4 text-slate-500" />
                    </button>
                    ${menu && html`<div className="absolute right-0 mt-2 w-64 bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-2 z-50" onClick=${() => setMenu(false)}>
                        <div className="px-3 py-2.5 border-b border-slate-800 mb-1">
                            <p className="font-bold text-sm text-white truncate">${account?.display_name || account?.discord_username || t('Signed in')}</p>
                            <p className="text-xs text-slate-400 flex items-center gap-1.5 mt-0.5"><${DiscordLogo} className="w-3.5 h-3.5" /> ${account?.discord_username || 'Discord'}</p>
                        </div>
                        <a href="#airlines" className="menu-item"><${Icon} name="building-2" /> ${t('My airlines')}</a>
                        <a href="#orders" className="menu-item"><${Icon} name="package" /> ${t('My orders')}</a>
                        <button onClick=${onTour} className="menu-item w-full"><${Icon} name="compass" /> ${t('Show me around')}</button>
                        <button onClick=${onRules} className="menu-item w-full"><${Icon} name="scroll-text" /> ${t('Market rules')}</button>
                        <button onClick=${onStanding} className="menu-item w-full"><${Icon} name="shield-check" /> ${t('Account standing')}</button>
                        <a href="/welcome.html?replay=1" className="menu-item"><${Icon} name="plane-takeoff" /> ${t('Welcome walkthrough')}</a>
                        ${isSeller && CONFIG.SELLER_URL && html`<a href=${CONFIG.SELLER_URL} className="menu-item"><${Icon} name="store" /> ${t('Seller dashboard')}</a>`}
                        <button onClick=${onSignOut} className="menu-item w-full text-rose-300"><${Icon} name="log-out" /> ${t('Sign out')}</button>
                    </div>`}
                </div>
            ` : html`<${Button} variant="discord" size="md" onClick=${signInWithDiscord}><${DiscordLogo} className="w-4 h-4" /> ${t('Sign in')}<//>`}
        </div>
    </header>`;
}

// Phones and tablets (under 1024 px, where the top bar's tabs don't fit in every language): at most five tabs, the cart in the middle. Airlines is not here (set up once, rarely changed): it is in
// the account menu ("My airlines") and on Home. The desktop top bar still shows every view.
const PHONE_TABS = ['home', 'shop', 'cart', 'orders', 'ffa'];
function BottomNav({ view, cartCount, activeCount, onCart }) {
    const item = (active) => `flex-1 min-w-0 flex flex-col items-center gap-1 py-2 text-[10px] font-bold ${active ? 'text-white' : 'text-slate-500'}`;
    const label = (text) => html`<span className="truncate max-w-full px-0.5">${text}</span>`;
    return html`<nav className="lg:hidden fixed bottom-0 inset-x-0 z-40 bg-page/95 backdrop-blur border-t border-slate-800 flex px-2 pb-[env(safe-area-inset-bottom)]">
        ${PHONE_TABS.map((id) => {
            if (id === 'cart') return html`<button key="cart" onClick=${onCart} className=${item(false)} aria-label=${t('Cart: open your order')} data-tour="cart">
                <span className="relative"><${Icon} name="shopping-cart" className="w-5 h-5" />
                    ${cartCount > 0 && html`<span className="absolute -top-1 -right-2 min-w-4 h-4 px-0.5 rounded-full bg-sky-400 text-slate-950 text-[9px] flex items-center justify-center">${cartCount}</span>`}
                </span>${label(t('Cart'))}
            </button>`;
            const v = VIEWS.find((x) => x.id === id);
            return html`<a key=${id} href=${viewHref(id)} onClick=${navTo(id)} data-tour=${id} className=${item(view === id)}>
                <span className="relative"><${Icon} name=${v.icon} className="w-5 h-5" />
                    ${id === 'orders' && activeCount > 0 && html`<span className="absolute -top-1 -right-2 w-4 h-4 rounded-full bg-sky-400 text-slate-950 text-[9px] flex items-center justify-center">${activeCount}</span>`}
                </span>${label(v.label)}
            </a>`;
        })}
    </nav>`;
}

// The "where do I start?" guide. Always tells the user the single next thing to do.
function NextStep({ session, airlines, cart, orders, activeOrders, view, dataReady, onCreateAirline, onOpenCart }) {
    if (!session) {
        return html`<section className="rounded-3xl border border-slate-800 bg-gradient-to-br from-slate-900 to-slate-950 p-6 md:p-10">
            <p className="label text-sky-300">Echo UA Airliner Market</p>
            <h1 className="text-3xl md:text-5xl font-black tracking-tight text-white mt-3 leading-[1.05]">${t('Order aircraft for your airline')}<br className="hidden md:block" /> <span className="text-slate-500">${t('in three steps.')}</span></h1>
            <ol className="grid md:grid-cols-3 gap-3 mt-7">
                ${[
                    ['1', t('Sign in with Discord'), t('One market account per Discord user. Everything is saved to it.')],
                    ['2', t('Create your airline'), t('Up to 20 airline profiles, each with its alliance.')],
                    ['3', t('Pick aircraft & send'), t('A seller takes your order and delivers in-game. You can follow every step here.')]
                ].map(([n, t, d]) => html`<li key=${n} className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800">
                    <span className="w-7 h-7 rounded-full bg-slate-800 text-sky-300 text-sm font-black flex items-center justify-center">${n}</span>
                    <p className="font-bold text-white mt-3">${t}</p>
                    <p className="text-xs text-slate-400 mt-1 leading-relaxed">${d}</p>
                </li>`)}
            </ol>
            <div className="mt-7 flex flex-wrap items-center gap-3">
                <${Button} variant="discord" size="lg" onClick=${signInWithDiscord}><${DiscordLogo} /> ${t('Sign in with Discord')}<//>
                <span className="text-xs text-slate-500">${t("Browsing the catalog doesn't need an account.")}</span>
            </div>
        </section>`;
    }
    if (!dataReady) return null;

    let step = null;
    if (!airlines.length) {
        step = { n: 2, title: t('Create your first airline profile'), text: t('Orders are placed on behalf of an airline. It takes 10 seconds.'), action: html`<${Button} icon="plus" onClick=${onCreateAirline}>${t('Create airline')}<//>` };
    } else if (cart.length) {
        step = { n: 3, title: t('Review and send your order ({count})', { count: plural(cart.reduce((s, c) => s + c.qty, 0), 'aircraft') }), text: t('Nothing is sent to sellers until you press "Send order".'), action: html`<${Button} icon="arrow-right" onClick=${onOpenCart}>${t('Review order')}<//>` };
    } else if (!orders.length && view !== 'shop') {
        step = { n: 3, title: t('Pick aircraft from the catalog'), text: t('Choose a model, quantity and price level, then send the order.'), action: html`<${Button} icon="plane" onClick=${() => go('shop')}>${t('Open catalog')}<//>` };
    } else if (!orders.length) {
        step = { n: 3, title: t('Pick aircraft below'), text: t('Tap "Add" on any aircraft. When you are done, review and send your order.') };
    } else if (activeOrders.length && view !== 'orders' && view !== 'home') {
        step = { n: null, title: t('{count} in progress', { count: plural(activeOrders.length, 'order') }), text: t('See which seller took them and how many aircraft were delivered.'), action: html`<${Button} variant="secondary" icon="package" onClick=${() => go('orders')}>${t('Track orders')}<//>` };
    }
    if (!step) return null;

    return html`<section className="flex flex-col sm:flex-row sm:items-center gap-4 p-4 md:p-5 rounded-3xl border border-sky-500/25 bg-sky-500/[0.06]">
        <div className="flex items-start gap-3.5 flex-1 min-w-0">
            ${step.n ? html`<div className="shrink-0">
                <p className="label text-sky-300">${t('Step {n} of {total}', { n: step.n, total: 3 })}</p>
                <div className="flex gap-1 mt-1.5">${[1, 2, 3].map((i) => html`<span key=${i} className=${`h-1.5 w-5 rounded-full ${i <= step.n ? 'bg-sky-400' : 'bg-slate-700'}`}></span>`)}</div>
            </div>` : html`<${Icon} name="radar" className="w-6 h-6 text-sky-300 mt-0.5" />`}
            <div className="min-w-0">
                <p className="font-extrabold text-white">${step.title}</p>
                <p className="text-sm text-slate-400">${step.text}</p>
            </div>
        </div>
        ${step.action && html`<div className="shrink-0">${step.action}</div>`}
    </section>`;
}

// =========================================================================
//  Home
// =========================================================================
// A notice on Home (announcement or a message from the Market Admins). Tapping the header folds it to just the
// header and back; folded notices are remembered in this browser (LS_NOTICES_FOLDED), so they stay small.
const LS_NOTICES_FOLDED = 'echo_notices_folded_v1';
function Notice({ id, icon, title, body, meta, warning = false }) {
    const [folded, setFolded] = useState(() => (store.get(LS_NOTICES_FOLDED, []) || []).includes(id));
    const toggle = () => {
        const next = !folded;
        setFolded(next);
        const list = (store.get(LS_NOTICES_FOLDED, []) || []).filter((x) => x !== id);
        store.set(LS_NOTICES_FOLDED, (next ? [...list, id] : list).slice(-100));
    };
    return html`<div className=${`rounded-3xl border ${warning ? 'border-rose-500/40 bg-rose-500/[0.07]' : 'border-sky-500/30 bg-sky-500/[0.06]'}`}>
        <button type="button" onClick=${toggle} aria-expanded=${!folded}
            className=${`w-full flex items-start gap-3 text-left px-4 ${folded ? 'py-3' : 'pt-4 pb-1'}`}>
            <${Icon} name=${icon} className=${`w-5 h-5 mt-0.5 shrink-0 ${warning ? 'text-rose-300' : 'text-sky-300'}`} />
            <span className=${`flex-1 min-w-0 font-extrabold text-white ${folded ? 'truncate' : ''}`}>${title}</span>
            <span className="shrink-0 flex items-center gap-1 text-[11px] font-bold text-slate-400 mt-0.5">
                ${folded ? t('Show') : t('Hide')}
                <${Icon} name="chevron-down" className=${`w-4 h-4 transition-transform ${folded ? '' : 'rotate-180'}`} />
            </span>
        </button>
        ${!folded && html`<div className="pl-12 pr-4 pb-4">
            <p className="text-sm text-slate-200 whitespace-pre-line break-words">${body}</p>
            <p className="text-[11px] text-slate-500 mt-1">${meta}</p>
        </div>`}
    </div>`;
}

function HomeView({ session, account, orders, airlines, activeOrders, inbox, spent24h, cart, cartCount, dataReady, guide, onOpenCart, onOpenOrder, adminNotices = [], announcements = [], ffa = null }) {
    const [now, setNow] = useState(() => new Date());
    useEffect(() => {
        const t = setInterval(() => setNow(new Date()), 30000);
        return () => clearInterval(t);
    }, []);

    if (!session) {
        return html`<section className="space-y-4">
            ${guide}
            <div className="flex flex-wrap gap-2">
                <${Button} variant="secondary" icon="plane" onClick=${() => go('shop')}>${t('Browse the catalog')}<//>
            </div>
        </section>`;
    }

    const g = greetingFor(now);
    const name = account?.display_name || account?.discord_username || '';
    const clock = now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    const date = now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

    const waiting = activeOrders.filter((o) => o.status === 'PENDING').length;  // includes partly delivered orders needing a new seller
    const inDelivery = activeOrders.length - waiting;
    const fulfilled = orders.filter((o) => o.status === 'FULFILLED');
    const received = orders.filter((o) => !CLOSED_STATUSES.includes(o.status)).reduce((s, o) => s + o.filled, 0);
    const activeQty = activeOrders.reduce((s, o) => s + o.total_qty, 0);
    const activeFilled = activeOrders.reduce((s, o) => s + o.filled, 0);
    const activePct = activeQty ? Math.round((activeFilled / activeQty) * 100) : 0;
    const budgetPct = Math.min(100, Math.round((spent24h / DAILY_LIMIT_USD) * 100));

    const tile = (icon, label, value, sub, extra) => html`<div className="card p-4 md:p-5 flex flex-col gap-1 min-w-0">
        <div className="flex items-center justify-between text-slate-400">
            <span className="text-xs font-bold">${label}</span><${Icon} name=${icon} className="w-4 h-4" />
        </div>
        <p className="text-3xl font-black text-white tabular-nums">${value}</p>
        <p className="text-xs text-slate-400 leading-snug">${sub}</p>
        ${extra}
    </div>`;

    return html`<section className="space-y-6">
        <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
            <div className="min-w-0">
                <p className="label text-sky-300 flex items-center gap-2"><${Icon} name=${g.icon} className="w-4 h-4" />${date} · ${clock}</p>
                <h1 className="text-2xl md:text-4xl font-black tracking-tight text-white mt-1.5 md:mt-2 truncate">${greetingLine(g, name)}</h1>
                <p className="text-sm text-slate-400 mt-1">${!dataReady ? t('Loading your fleet…')
                    : activeOrders.length ? t('You have {count} in progress.', { count: plural(activeOrders.length, 'order') })
                    : orders.length ? t('No orders in progress right now.') : t('Welcome to Echo Market.')}</p>
            </div>
            <div className="flex flex-wrap gap-2 shrink-0">
                ${cartCount > 0 && html`<${Button} icon="shopping-cart" onClick=${onOpenCart}>${t('Review order ({n})', { n: cartCount })}<//>`}
                <${Button} variant=${cartCount > 0 ? 'secondary' : 'primary'} icon="plane" onClick=${() => go('shop')}>${t('Buy aircraft')}<//>
            </div>
        </header>

        ${announcements.map((a) => html`<${Notice} key=${'an' + a.id} id=${'an' + a.id} icon="megaphone"
            title=${a.title || t('Notice from the Market Admins')} body=${a.body}
            meta=${`${a.created_by_name || t('Market Admins')} · ${timeAgo(a.created_at)}`} />`)}
        ${adminNotices.map((m) => html`<${Notice} key=${m.id} id=${'msg' + m.id} warning=${m.kind === 'warning'}
            icon=${m.kind === 'warning' ? 'triangle-alert' : 'megaphone'}
            title=${m.kind === 'warning' ? t('Warning from the Market Admins') : m.source === 'seller' ? t('Message from the seller team') : t('Message from the Market Admins')} body=${m.body}
            meta=${`${m.sent_by_name || t('Market Admins')} · ${timeAgo(m.created_at)} · ${t('also in your notifications 🔔')}`} />`)}

        ${guide}

        ${dataReady && orders.length > 0 && html`<div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            ${tile('package', t('Active orders'), activeOrders.length, t('{waiting} waiting · {withSeller} with a seller', { waiting, withSeller: inDelivery }))}
            ${tile('circle-check', t('Delivered orders'), fulfilled.length, t('{count} received in total', { count: plural(received, 'aircraft') }))}
            ${tile('plane-landing', t('Active progress'), activeQty ? `${activePct}%` : '–',
                activeQty ? t('{filled} of {count} delivered', { filled: activeFilled, count: plural(activeQty, 'aircraft') }) : t('nothing in delivery'),
                activeQty > 0 && html`<div className="mt-2"><${ProgressBar} value=${activeFilled} max=${activeQty} /></div>`)}
            ${tile('wallet', BUDGET_TIER ? t('24-hour limit · Tier {n}', { n: BUDGET_TIER }) : t('24-hour limit'), `${budgetPct}%`, t('{used} of {limit} used, at list price', { used: fmtUSDShort(spent24h), limit: fmtUSDShort(DAILY_LIMIT_USD) }),
                html`<div className="mt-2"><${ProgressBar} value=${Math.min(spent24h, DAILY_LIMIT_USD)} max=${DAILY_LIMIT_USD} usage=${true} /></div>`)}
        </div>`}

        ${dataReady && activeOrders.some((o) => ffaMatches(o, ffa?.listings).length) && html`<a href="#ffa"
            className="flex items-center gap-3 p-3.5 rounded-2xl bg-sky-400/[0.06] border border-sky-400/25 text-sm text-slate-200 hover:border-sky-400/50">
            <${Icon} name="tag" className="w-4 h-4 text-sky-300 shrink-0" />
            <span className="flex-1">${t('Some aircraft you are waiting for may be listed on #ffa-listings. They may be gone already, but it is worth a quick look.')}</span>
            <span className="text-xs font-bold text-sky-300 shrink-0">${t('See FFA →')}</span>
        </a>`}

        ${dataReady && orders.length > 0 && html`<div className="grid lg:grid-cols-5 gap-4">
            <div className="lg:col-span-3 space-y-3 min-w-0">
                <div className="flex items-center justify-between">
                    <h2 className="font-extrabold text-white">${t('Orders in progress')}</h2>
                    <a href="#orders" className="text-xs font-bold text-slate-400 hover:text-white">${t('All orders →')}</a>
                </div>
                ${!activeOrders.length ? html`<div className="card p-5 text-sm text-slate-400">${tj('Nothing in progress. Your delivered orders are under {link}.', { link: html`<a href="#orders" className="underline">${t('Orders')}</a>` })}</div>`
                : activeOrders.slice(0, 4).map((o) => html`<button key=${o.id} onClick=${() => onOpenOrder(o.id)}
                    className="card w-full text-left p-4 hover:border-slate-600 space-y-2.5">
                    <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                            <p className="font-bold text-white truncate">${airlineNames(o)}</p>
                            <${OrderCode} order=${o} className="text-[11px]" />
                            <p className="text-xs text-slate-400 truncate">${o.seller_airline_name ? t('Seller: {names}', { names: [o.seller_airline_name, ...orderHelpers(o).map((h) => h.seller_airline_name)].join(' + ') })
                                : o.filled > 0 ? t('Partly delivered · waiting for a new seller') : t('Waiting for a seller to take it')} · ${plural(o.total_qty, 'aircraft')}</p>
                        </div>
                        <${StatusBadge} status=${displayStatus(o)} />
                    </div>
                    <div className="flex items-center gap-3">
                        <div className="flex-1"><${ProgressBar} value=${o.filled} max=${o.total_qty} /></div>
                        <span className="text-xs font-bold text-slate-300 tabular-nums">${o.filled}/${o.total_qty}</span>
                    </div>
                    ${orderLines(o).length > 1 && html`<${ItemProgress} order=${o} compact=${true} />`}
                </button>`)}
                ${activeOrders.length > 4 && html`<a href="#orders" className="block text-center text-xs font-bold text-slate-400 hover:text-white">${t('+ {n} more in progress', { n: activeOrders.length - 4 })}</a>`}
            </div>
            <div className="lg:col-span-2 space-y-3 min-w-0">
                <h2 className="font-extrabold text-white">${t('Latest updates')}</h2>
                <div className="card p-2">
                    ${!inbox.length ? html`<p className="text-sm text-slate-400 p-3">${t("No updates yet. You'll see here when a seller takes or delivers your order.")}</p>`
                    : html`<ul className="divide-y divide-slate-800">${inbox.slice(0, 5).map((e) => html`<li key=${e.id}>
                        <button onClick=${() => onOpenOrder(e.order_id)} className="w-full text-left p-3 rounded-xl hover:bg-slate-800/40">
                            <span className="block text-sm text-slate-200">${describeEvent(e)}</span>
                            <span className="block text-[11px] text-slate-500 mt-0.5">${timeAgo(e.created_at)}</span>
                        </button>
                    </li>`)}</ul>`}
                </div>
                <a href="#airlines" className="card flex items-center gap-3 p-4 hover:border-slate-600">
                    <span className="w-9 h-9 rounded-xl bg-sky-400/10 text-sky-300 flex items-center justify-center"><${Icon} name="building-2" /></span>
                    <span className="flex-1 min-w-0">
                        <span className="block font-bold text-white text-sm">${t('Your airlines')}</span>
                        <span className="block text-xs text-slate-400 truncate">${airlines.length ? airlines.map((a) => a.name).join(', ') : t('None yet')}</span>
                    </span>
                    <span className="text-xs font-bold text-slate-400 tabular-nums">${airlines.length}/${MAX_AIRLINES}</span>
                </a>
            </div>
        </div>`}
    </section>`;
}

// =========================================================================
//  Shop
// =========================================================================
// Manufacturer logos: single-colour cut-outs in img/makers (made from the files in /visuals), painted in the
// surrounding text colour so they stay grey like the rest of the UI. logo = width / height of the file;
// scale shrinks wide wordmarks so they don't dominate; wordmark = the logo spells the name, so the text is hidden. Makers without a logo file get a letter badge.
const MAKERS = {
    AIRBUS: { mark: 'A', name: 'Airbus', logo: 'airbus', ratio: 1.188 },
    BOEING: { mark: 'B', name: 'Boeing', logo: 'boeing', ratio: 1.188 },
    BOMBARDIER: { mark: 'BD', name: 'Bombardier', logo: 'bombardier', ratio: 1.062 },
    EMBRAER: { mark: 'E', name: 'Embraer', logo: 'embraer', ratio: 0.984 },
    ATR: { mark: 'ATR', name: 'ATR', logo: 'atr', ratio: 4.109, scale: 0.6, wordmark: true },   // the logo is the name
    'DE HAVILLAND': { mark: 'DHC', name: 'De Havilland', logo: 'dhc', ratio: 1 },
    COMAC: { mark: 'C', name: 'COMAC', logo: 'comac', ratio: 2.219, scale: 0.8 },
    UAC: { mark: 'U', name: 'UAC', logo: 'uac', ratio: 1 },
    SAAB: { mark: 'S', name: 'Saab', logo: 'saab', ratio: 3.562, scale: 0.6, wordmark: true }
};
const makerName = (c) => MAKERS[c]?.name || c;
// The maker's name next to its logo (only for screen readers when the logo already spells it). sr-only is
// absolutely positioned: a scrolling row holding it must be `relative`, or the hidden name widens the page on phones.
const makerLabel = (c) => (MAKERS[c]?.wordmark ? html`<span className="sr-only">${makerName(c)}</span>` : makerName(c));
function MakerMark({ maker, size = 20 }) {
    const m = MAKERS[maker];
    if (m?.logo) {
        const h = Math.round(size * (m.scale || 1));
        const url = `url(img/makers/${m.logo}.png)`;
        return html`<span aria-hidden="true" className="inline-block shrink-0" style=${{
            width: Math.round(h * m.ratio) + 'px', height: h + 'px', backgroundColor: 'currentColor',
            WebkitMaskImage: url, maskImage: url, WebkitMaskSize: 'contain', maskSize: 'contain',
            WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat', WebkitMaskPosition: 'center', maskPosition: 'center'
        }}></span>`;
    }
    const mark = m?.mark || String(maker || '?').slice(0, 1);
    const w = mark.length >= 3 ? 30 : 20;   // longer marks get a wider badge instead of smaller letters
    return html`<svg viewBox=${`0 0 ${w} 20`} width=${size * w / 20} height=${size} className="shrink-0" aria-hidden="true">
        <rect x="1" y="1" width=${w - 2} height="18" rx="5" fill="none" stroke="currentColor" strokeOpacity="0.45" strokeWidth="1.2" />
        <text x=${w / 2} y="10.5" textAnchor="middle" dominantBaseline="central" fill="currentColor" fontSize=${mark.length === 2 ? 9 : 10.5}
            fontWeight="800" fontFamily="'Plus Jakarta Sans', sans-serif">${mark}</text>
    </svg>`;
}

function ShopView({ pricelist, priceLevel, setPriceLevel, cart, onPick }) {
    const [query, setQuery] = useState('');
    const [category, setCategory] = useState('ALL');
    const [sort, setSort] = useState('family');
    // Family sections the buyer folded away. Everything starts expanded; while searching, all matches show.
    const [collapsed, setCollapsed] = useState(() => new Set());
    const toggleFamily = (family) => setCollapsed((prev) => {
        const next = new Set(prev);
        if (next.has(family)) next.delete(family); else next.add(family);
        return next;
    });
    const categories = useMemo(() => ['ALL', ...new Set(pricelist.map((a) => a.category))], [pricelist]);
    const inCart = useMemo(() => cart.reduce((m, c) => ({ ...m, [c.model]: (m[c.model] || 0) + c.qty }), {}), [cart]);

    const list = useMemo(() => {
        const q = query.trim().toLowerCase();
        const filtered = pricelist.filter((a) =>
            (category === 'ALL' || a.category === category) &&
            (!q || `${a.model} ${a.family} ${a.code}`.toLowerCase().includes(q)));
        const sorters = {
            family: () => 0,
            'price-asc': (a, b) => a.price - b.price,
            'price-desc': (a, b) => b.price - a.price,
            seats: (a, b) => b.seats - a.seats,
            range: (a, b) => b.range - a.range
        };
        return [...filtered].sort(sorters[sort]);
    }, [pricelist, query, category, sort]);
    // "By family": one section per aircraft family (A320 and A320neo, 737 and 737 MAX are separate families).
    const groups = useMemo(() => {
        if (sort !== 'family') return null;
        const byFamily = new Map();
        list.forEach((a) => { if (!byFamily.has(a.family)) byFamily.set(a.family, []); byFamily.get(a.family).push(a); });
        return [...byFamily].map(([family, models]) => ({ family, maker: models[0].category, models }));
    }, [list, sort]);

    const card = (a) => html`<article key=${a.model} className="card p-4 flex flex-col">
        <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
                <p className="label text-slate-500 flex items-center gap-1.5"><${MakerMark} maker=${a.category} size=${14} />${makerLabel(a.category)} · ${a.code}</p>
                <h3 className="font-extrabold text-white mt-1 leading-tight">${a.model}</h3>
            </div>
            ${inCart[a.model] && html`<span className="shrink-0 text-[10px] font-black px-2 py-1 rounded-full bg-sky-400/15 text-sky-300">${t('{n} in order', { n: inCart[a.model] })}</span>`}
        </div>
        <div className="flex gap-4 mt-3 text-xs text-slate-400">
            <span className="flex items-center gap-1.5"><${Icon} name="users" className="w-3.5 h-3.5" />${t('{n} seats', { n: a.seats })}</span>
            <span className="flex items-center gap-1.5"><${Icon} name="route" className="w-3.5 h-3.5" />${a.range.toLocaleString()} km</span>
        </div>
        <div className="flex items-end justify-between mt-4 pt-3 border-t border-slate-800">
            <div>
                <p className="text-lg font-black text-white">${fmtUSDShort(a.price * priceLevel / 100)}</p>
                <p className="text-[11px] text-slate-500">${t('list {price}', { price: fmtUSDShort(a.price) })} · ${priceLevel}%</p>
            </div>
            <${Button} size="sm" icon="plus" onClick=${() => onPick(a.model)}>${t('Add')}<//>
        </div>
    </article>`;
    const grid = (models) => html`<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">${models.map(card)}</div>`;

    return html`<section className="space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-end gap-4 justify-between">
            <div>
                <h2 className="text-2xl font-black tracking-tight text-white">${t('Aircraft catalog')}</h2>
                <p className="text-sm text-slate-400">${tj('{n} models. The {priceLevel} is the % of the in-game list price you offer: a seller sells you the aircraft in-game at that price. Lower is cheaper, but sellers might be slower to accept it.', { n: pricelist.length, priceLevel: html`<b className="text-slate-200">${t('price level')}</b>` })}</p>
            </div>
            <div>
                <p className="label text-slate-500 mb-1.5">${t('Price level · % of list price you pay')}</p>
                <div className="inline-flex p-1 rounded-full bg-slate-900 border border-slate-800">
                    ${PRICE_LEVELS.map((p) => html`<button key=${p} onClick=${() => setPriceLevel(p)}
                        className=${`px-3.5 py-1.5 rounded-full text-xs font-black transition-colors ${priceLevel === p ? 'bg-white text-slate-950' : 'text-slate-400 hover:text-white'}`}>${p}%</button>`)}
                </div>
            </div>
        </div>

        <div className="flex flex-col md:flex-row gap-2">
            <label className="relative flex-1">
                <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-500"><${Icon} name="search" /></span>
                <input value=${query} onChange=${(e) => setQuery(e.target.value)} placeholder=${t('Search model, family or ICAO code…')} className="input pl-10" />
            </label>
            <select value=${sort} onChange=${(e) => setSort(e.target.value)} className="input md:!w-52">
                <option value="family">${t('Group: by family')}</option>
                <option value="price-asc">${t('Price: low to high')}</option>
                <option value="price-desc">${t('Price: high to low')}</option>
                <option value="seats">${t('Most seats')}</option>
                <option value="range">${t('Longest range')}</option>
            </select>
        </div>
        <div className="relative flex gap-1.5 overflow-x-auto no-scrollbar -mx-4 px-4 md:mx-0 md:px-0">
            ${categories.map((c) => html`<button key=${c} onClick=${() => setCategory(c)}
                className=${`shrink-0 px-3.5 py-1.5 rounded-full border text-xs font-bold ${category === c ? 'bg-slate-100 text-slate-950 border-slate-100' : 'border-slate-800 text-slate-400 hover:text-white'}`}>
                <span className="flex items-center gap-1.5">${c !== 'ALL' && html`<${MakerMark} maker=${c} size=${17} />`}${c === 'ALL' ? t('All makers') : makerLabel(c)}</span></button>`)}
        </div>

        ${!pricelist.length ? html`<${EchoLoader} className="py-16" />`
        : !list.length ? html`<${EmptyState} icon="search-x" title="No aircraft match" text="Try a different search or maker." />`
        : groups ? html`<div className="space-y-4">
            ${!query.trim() && groups.length > 1 && html`<div className="flex justify-end -mb-2">
                <button type="button" className="text-xs font-bold text-slate-400 hover:text-white flex items-center gap-1"
                    onClick=${() => setCollapsed(collapsed.size ? new Set() : new Set(groups.map((g) => g.family)))}>
                    <${Icon} name=${collapsed.size ? 'chevrons-up-down' : 'chevrons-down-up'} className="w-3.5 h-3.5" />${collapsed.size ? t('Expand all') : t('Collapse all')}
                </button>
            </div>`}
            ${groups.map((g) => {
                const open = Boolean(query.trim()) || !collapsed.has(g.family);
                const ordered = g.models.reduce((n, a) => n + (inCart[a.model] || 0), 0);
                return html`<section key=${g.family} className="space-y-2.5">
                    <h3>
                        <button type="button" onClick=${() => toggleFamily(g.family)} aria-expanded=${open}
                            className="group w-full flex items-center gap-2 py-1 text-left text-sm font-extrabold text-white">
                            <span className="text-slate-300"><${MakerMark} maker=${g.maker} /></span>
                            <span className="min-w-0 truncate">${g.family}</span>
                            <span className="shrink-0 text-xs font-semibold text-slate-500">· ${plural(g.models.length, 'model')}</span>
                            ${!open && ordered > 0 && html`<span className="shrink-0 text-[10px] font-black px-2 py-0.5 rounded-full bg-sky-400/15 text-sky-300">${t('{n} in order', { n: ordered })}</span>`}
                            <span className="ml-auto shrink-0 text-slate-500 group-hover:text-white">
                                <${Icon} name="chevron-down" className=${`w-4 h-4 transition-transform ${open ? '' : '-rotate-90'}`} />
                            </span>
                        </button>
                    </h3>
                    ${open && grid(g.models)}
                </section>`;
            })}
        </div>`
        : grid(list)}
    </section>`;
}

function AircraftSheet({ aircraft, priceLevel, inCart, typesFull = false, onClose, onAdd }) {
    const [qty, setQty] = useState(1);
    const [level, setLevel] = useState(priceLevel);
    const [note, setNote] = useState('');
    const [typing, setTyping] = useState(null);   // the quantity box while it is being typed in
    useEffect(() => { if (aircraft) { setQty(1); setLevel(priceLevel); setNote(''); setTyping(null); } }, [aircraft?.model]);
    if (!aircraft) return null;
    const unit = Math.round(aircraft.price * level / 100);
    const setQ = (v) => { setQty(Math.max(1, Math.min(MAX_QTY, Math.floor(Number(v) || 1)))); setTyping(null); };
    // While typing, the box may be empty (to type a new number); empty or 0 becomes 1 when it loses focus.
    const onType = (e) => {
        const digits = e.target.value.replace(/\D/g, '').slice(0, 3);
        setTyping(digits);
        // Empty or 0 counts as 1 straight away (the total and "Add to order" too), not only once the box loses focus.
        setQty(Math.max(1, Math.min(MAX_QTY, Number(digits) || 1)));
    };

    return html`<${Modal} open=${true} onClose=${onClose} title=${aircraft.model}
        subtitle=${`${aircraft.family} · ${aircraft.code} · ${t('{n} seats', { n: aircraft.seats })} · ${aircraft.range.toLocaleString()} km`}
        footer=${html`<div className="flex-1 text-left">
                <p className="text-xs text-slate-400">${qty} × ${fmtUSD(unit)}</p>
                <p className="text-lg font-black text-white">${fmtUSD(unit * qty)}</p>
            </div>
            <${Button} icon="plus" disabled=${typesFull} onClick=${() => onAdd({ model: aircraft.model, qty, pricePercent: level, note: note.trim() })}>${t('Add to order')}<//>`}>
        <div className="space-y-5">
            ${typesFull && html`<p className="text-xs text-amber-300 flex gap-1.5"><${Icon} name="info" className="w-3.5 h-3.5 mt-px shrink-0" />${t('Your order already has {max} different aircraft types, the most per order. Send it first or remove one to add this type.', { max: MAX_TYPES })}</p>`}
            <div>
                <p className="field-label">${t('Quantity')}</p>
                <div className="flex items-center gap-2">
                    <button className="stepper" onClick=${() => setQ(qty - 1)} aria-label=${t('Less')}><${Icon} name="minus" /></button>
                    <input type="text" inputMode="numeric" pattern="[0-9]*" aria-label=${t('Quantity')}
                        value=${typing ?? String(qty)} onInput=${onType} onFocus=${(e) => e.target.select()} onBlur=${() => setQ(typing ?? qty)}
                        onKeyDown=${(e) => { if (e.key === 'Enter') e.target.blur(); }}
                        className="input !w-24 text-center font-bold" />
                    <button className="stepper" onClick=${() => setQ(qty + 1)} aria-label=${t('More')}><${Icon} name="plus" /></button>
                </div>
                <div className="grid grid-cols-6 gap-1.5 mt-2 max-w-sm">
                    ${[-25, -10, -5, 5, 10, 25].map((n) => html`<button key=${n} onClick=${() => setQ(qty + n)} disabled=${n < 0 ? qty <= 1 : qty >= MAX_QTY}
                        className="py-2 rounded-xl text-xs font-bold tabular-nums border border-slate-800 text-slate-300 hover:text-white hover:bg-slate-800 disabled:opacity-30 disabled:pointer-events-none">${n > 0 ? `+${n}` : `−${-n}`}</button>`)}
                </div>
                <p className="text-[11px] text-slate-500 mt-1.5">${t('Tap the number to type any amount, up to {max}.', { max: MAX_QTY })}</p>
                ${inCart > 0 && html`<p className="text-xs text-sky-300 mt-2">${t('You already have {n} of these in your order.', { n: inCart })}</p>`}
            </div>
            <div>
                <p className="field-label">${t('Price level')} <span className="font-medium text-slate-500">· ${t('you pay this % of the in-game list price')}</span></p>
                <div className="grid grid-cols-5 gap-1.5">
                    ${PRICE_LEVELS.map((p) => html`<button key=${p} aria-label=${t('{n}% of list price', { n: p })} aria-pressed=${level === p} onClick=${() => setLevel(p)}
                        className=${`py-2.5 rounded-xl border text-center ${level === p ? 'bg-white text-slate-950 border-white' : 'border-slate-700 text-slate-300 hover:border-slate-500'}`}>
                        <span className="block text-sm font-black">${p}%</span>
                        <span className="block text-[10px] opacity-70">${fmtUSDShort(aircraft.price * p / 100)}</span>
                    </button>`)}
                </div>
            </div>
            <label className="block">
                <span className="field-label">${t('Note for the seller (optional)')}</span>
                <input value=${note} maxLength="200" onChange=${(e) => setNote(e.target.value)} placeholder=${t('e.g. livery, delivery hub…')} className="input" />
            </label>
        </div>
    <//>`;
}

// =========================================================================
//  Cart / checkout
// =========================================================================
function CartDrawer({ open, onClose, cart, setCart, pricelist, airlines, defaultAirline, spent24h, session, onCreateAirline, onPlaced, ffa = null }) {
    const [airlineIds, setAirlineIds] = useState([]);   // every airline the aircraft may be delivered to
    const [note, setNote] = useState('');
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        if (!open) return;
        setAirlineIds((ids) => {
            const kept = ids.filter((id) => airlines.some((a) => a.id === id));
            return kept.length ? kept : defaultAirline ? [defaultAirline.id] : [];
        });
    }, [open, airlines, defaultAirline]);
    const toggleAirline = (id) => setAirlineIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
    if (!open) return null;

    const byModel = Object.fromEntries(pricelist.map((a) => [a.model, a]));
    const lines = cart.map((c, i) => {
        const a = byModel[c.model];
        const unit = a ? Math.round(a.price * c.pricePercent / 100) : 0;
        return { ...c, i, aircraft: a, unit, total: unit * c.qty };
    });
    const total = lines.reduce((s, l) => s + l.total, 0);
    // The 24h limit counts aircraft at 100% list price, whatever price level is chosen.
    const listTotal = lines.reduce((s, l) => s + (l.aircraft ? l.aircraft.price * l.qty : 0), 0);
    const left = Math.max(0, DAILY_LIMIT_USD - spent24h);
    const overLimit = listTotal > left;
    const update = (i, patch) => setCart((c) => c.map((x, j) => (j === i ? { ...x, ...patch } : x)));
    const remove = (i) => setCart((c) => c.filter((_, j) => j !== i));

    // FFA posts with these models in the receiving divisions (a hint in the review, see CartFfaHint).
    const ffaLines = session ? cartFfaLines(cart, [...new Set(airlines.filter((a) => airlineIds.includes(a.id)).map((a) => a.alliance))], ffa) : [];

    const problems = [];
    if (!session) problems.push(t('Sign in to send orders.'));
    else if (!airlines.length) problems.push(t('Create an airline profile first.'));
    else if (!airlineIds.length) problems.push(t('Choose at least one airline to receive the aircraft.'));
    if (!cart.length) problems.push(t('Your order is empty.'));
    if (typeCount(cart) > MAX_TYPES) problems.push(t('An order can have at most {max} different aircraft types. This one has {n}.', { max: MAX_TYPES, n: typeCount(cart) }));
    if (overLimit) problems.push(t('Over your 24-hour limit: this order is {total} at list price, and {left} of your limit is left today.', { total: fmtUSDShort(listTotal), left: fmtUSDShort(left) }));

    const submit = async () => {
        setBusy(true);
        try {
            const { order } = await api('/api/orders', {
                // In the order the airlines are listed, so the main (first) airline is predictable.
                airlineIds: airlines.filter((a) => airlineIds.includes(a.id)).map((a) => a.id),
                buyerNote: note.trim(),
                items: cart.map(({ model, qty, pricePercent, note }) => ({ model, qty, pricePercent, note }))
            });
            setNote('');
            onPlaced(order);
        } catch (err) {
            toast(t('Order not sent: {msg}', { msg: err.message }), 'error');
        } finally {
            setBusy(false);
        }
    };

    return html`<div className="fixed inset-0 z-50 flex justify-end">
        <div className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-fade" onClick=${onClose}></div>
        <aside className="relative w-full md:max-w-md h-full bg-slate-950 border-l border-slate-800 flex flex-col animate-slide-in">
            <div className="flex items-center justify-between p-5 border-b border-slate-800">
                <div>
                    <h2 className="text-lg font-extrabold text-white">${t('Your order')}</h2>
                    <p className="text-xs text-slate-400">${t('Review, pick which of your airlines can receive it, then send it to the sellers.')}</p>
                </div>
                <button onClick=${onClose} className="p-2 rounded-xl text-slate-400 hover:bg-slate-800 hover:text-white" aria-label=${t('Close')}><${Icon} name="x" className="w-5 h-5" /></button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5">
                ${!cart.length ? html`<${EmptyState} icon="shopping-cart" title="Nothing here yet" text="Add aircraft from the catalog."
                    action=${html`<${Button} variant="secondary" onClick=${() => { onClose(); go('shop'); }}>${t('Browse catalog')}<//>`} />`
                : html`<ul className="space-y-2">
                    ${lines.map((l) => html`<li key=${l.i} className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800">
                        <div className="flex justify-between gap-3">
                            <div className="min-w-0">
                                <p className="font-bold text-sm text-white truncate">${l.model}</p>
                                <p className="text-xs text-slate-400">${t('{price} each', { price: fmtUSD(l.unit) })}${l.note ? ` · “${l.note}”` : ''}</p>
                                ${!l.aircraft && html`<p className="text-xs text-rose-300">${t('No longer in the catalog — remove it.')}</p>`}
                            </div>
                            <button onClick=${() => remove(l.i)} className="p-1.5 -m-1 h-fit rounded-lg text-slate-500 hover:text-rose-300" aria-label=${t('Remove')}><${Icon} name="trash-2" /></button>
                        </div>
                        <div className="flex items-center gap-2 mt-3">
                            <button className="stepper !w-8 !h-8" onClick=${() => update(l.i, { qty: Math.max(1, l.qty - 1) })}><${Icon} name="minus" className="w-3.5 h-3.5" /></button>
                            <input type="number" value=${l.qty} min="1" max=${MAX_QTY} className="input !py-1.5 !w-16 text-center text-sm font-bold"
                                onChange=${(e) => update(l.i, { qty: Math.max(1, Math.min(MAX_QTY, Math.floor(Number(e.target.value) || 1))) })} />
                            <button className="stepper !w-8 !h-8" onClick=${() => update(l.i, { qty: Math.min(MAX_QTY, l.qty + 1) })}><${Icon} name="plus" className="w-3.5 h-3.5" /></button>
                            <select value=${l.pricePercent} onChange=${(e) => update(l.i, { pricePercent: Number(e.target.value) })} className="input !py-1.5 !w-auto text-sm">
                                ${PRICE_LEVELS.map((p) => html`<option key=${p} value=${p}>${p}%</option>`)}
                            </select>
                            <span className="ml-auto font-bold text-sm text-white">${fmtUSDShort(l.total)}</span>
                        </div>
                    </li>`)}
                </ul>`}

                ${session && html`<div>
                    <p className="field-label">${t('Deliver to')} <span className="font-medium text-slate-500">· ${t('pick one or more of your airlines')}</span></p>
                    ${airlines.length ? html`<div className="grid grid-cols-2 gap-1.5">
                        ${airlines.map((a) => {
                            const on = airlineIds.includes(a.id);
                            return html`<button type="button" key=${a.id} onClick=${() => toggleAirline(a.id)} aria-pressed=${on}
                                className=${`relative py-2.5 pl-3 pr-7 rounded-xl border text-left ${on ? 'bg-white text-slate-950 border-white' : 'border-slate-700 text-slate-300 hover:border-slate-500'}`}>
                                <span className="block text-sm font-bold truncate">${a.name}</span>
                                <span className=${`block text-[11px] ${on ? 'text-slate-600' : 'text-slate-500'}`}>${a.alliance}</span>
                                ${on && html`<span className="absolute right-2 top-1/2 -translate-y-1/2"><${Icon} name="check" className="w-4 h-4" /></span>`}
                            </button>`;
                        })}
                    </div>
                    <p className="text-[11px] text-slate-500 mt-2">${airlineIds.length > 1
                        ? t('Any seller in {alliances} can deliver. The number of aircraft stays the same.', { alliances: [...new Set(airlines.filter((a) => airlineIds.includes(a.id)).map((a) => a.alliance))].join(', ') })
                        : t('Pick more airlines to let sellers from more alliances deliver. The number of aircraft stays the same.')}</p>`
                    : html`<${Button} variant="secondary" icon="plus" className="w-full" onClick=${onCreateAirline}>${t('Create an airline profile')}<//>`}
                </div>`}

                ${session && html`<${CartFfaHint} lines=${ffaLines} />`}

                ${cart.length > 0 && html`<label className="block">
                    <span className="field-label">${t('Note for the sellers (optional)')}</span>
                    <textarea value=${note} maxLength="1000" rows="2" onChange=${(e) => setNote(e.target.value)} className="input" placeholder=${t('Anything the seller should know')}></textarea>
                </label>`}
            </div>

            <div className="p-5 border-t border-slate-800 space-y-3 bg-slate-950">
                <div className="flex justify-between items-end">
                    <span className="text-sm text-slate-400">${t('Total')} · ${plural(cart.reduce((s, c) => s + c.qty, 0), 'aircraft')}</span>
                    <span className="text-2xl font-black text-white">${fmtUSD(total)}</span>
                </div>
                ${session && html`<div>
                    <div className="flex justify-between text-[11px] text-slate-500 mb-1"><span>${t('24-hour limit, at list price')}</span><span>${fmtUSDShort(spent24h + listTotal)} / ${fmtUSDShort(DAILY_LIMIT_USD)}</span></div>
                    <${ProgressBar} value=${Math.min(DAILY_LIMIT_USD, spent24h + listTotal)} max=${DAILY_LIMIT_USD} usage=${true} />
                </div>`}
                ${ffaLines.length > 0 && html`<button type="button" onClick=${() => document.getElementById('cart-ffa-hint')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                    className="w-full text-left text-xs text-sky-200 flex gap-1.5 hover:text-white"><${Icon} name="tag" className="w-3.5 h-3.5 mt-px shrink-0 text-sky-300" />
                    <span>${t('Some of these planes might be on #ffa-listings. See above.')}</span></button>`}
                ${problems.length > 0 && cart.length > 0 && html`<p className="text-xs text-amber-300 flex gap-1.5"><${Icon} name="info" className="w-3.5 h-3.5 mt-px" />${problems[0]}</p>`}
                ${session && cart.length > 0 && isSeaNight() && html`<p className="text-xs text-indigo-200 flex gap-1.5 p-2.5 rounded-xl bg-indigo-500/10 border border-indigo-400/20"><${Icon} name="moon" className="w-3.5 h-3.5 mt-px shrink-0" />${seaNightText()}</p>`}
                ${!session ? html`<${Button} variant="discord" size="lg" className="w-full" onClick=${signInWithDiscord}><${DiscordLogo} /> ${t('Sign in to send')}<//>`
                : html`<${Button} size="lg" className="w-full" icon="send" busy=${busy} disabled=${problems.length > 0} onClick=${submit}>${t('Send order to sellers')}<//>`}
            </div>
        </aside>
    </div>`;
}

// =========================================================================
//  Orders
// =========================================================================
function OrdersView({ session, orders, events, airlines, highlight, dataReady, onOrderChanged, orderMessages = [], onMessage, missingReports = [], onReported, ffa = null }) {
    const [tab, setTab] = useState('active');
    const [airlineFilter, setAirlineFilter] = useState('ALL');
    useEffect(() => {
        if (!highlight) return;
        const o = orders.find((x) => x.id === highlight);
        if (o) setTab(ACTIVE_STATUSES.includes(o.status) ? 'active' : 'all');
        setTimeout(() => document.getElementById('order-' + highlight)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
    }, [highlight]);

    if (!session) return html`<${SignInPrompt} what=${t('Sign in with Discord to see your orders.')} />`;
    if (!dataReady) return html`<${EchoLoader} className="py-16" />`;

    const tabs = {
        active: (o) => ACTIVE_STATUSES.includes(o.status),
        done: (o) => o.status === 'FULFILLED',
        closed: (o) => CLOSED_STATUSES.includes(o.status),
        all: () => true
    };
    const allNames = [...new Set(orders.flatMap((o) => orderAirlines(o).map((a) => a.name)))];
    const list = orders.filter((o) => tabs[tab](o) && (airlineFilter === 'ALL' || orderAirlines(o).some((a) => a.name === airlineFilter)));
    const counts = Object.fromEntries(Object.entries(tabs).map(([k, f]) => [k, orders.filter(f).length]));

    return html`<section className="space-y-4">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-3">
            <div>
                <h2 className="text-2xl font-black tracking-tight text-white">${t('Your orders')}</h2>
                <p className="text-sm text-slate-400">${t('Updates appear here live as sellers work on them.')}</p>
            </div>
            ${allNames.length > 1 && html`<select value=${airlineFilter} onChange=${(e) => setAirlineFilter(e.target.value)} className="input md:!w-60">
                <option value="ALL">${t('All airlines')}</option>
                ${allNames.map((n) => html`<option key=${n} value=${n}>${n}</option>`)}
            </select>`}
        </div>
        <div className="flex gap-1.5 overflow-x-auto no-scrollbar">
            ${[['active', t('In progress')], ['done', t('Delivered')], ['closed', t('Cancelled / declined')], ['all', t('All')]].map(([k, label]) => html`
                <button key=${k} onClick=${() => setTab(k)} className=${`shrink-0 px-3.5 py-1.5 rounded-full border text-xs font-bold ${tab === k ? 'bg-slate-100 text-slate-950 border-slate-100' : 'border-slate-800 text-slate-400 hover:text-white'}`}>
                    ${label} <span className="opacity-60">${counts[k]}</span>
                </button>`)}
        </div>
        ${!list.length ? html`<${EmptyState} icon="package" title=${orders.length ? 'Nothing in this list' : 'No orders yet'}
            text=${orders.length ? 'Try another tab.' : airlines.length ? 'Pick aircraft from the catalog and send your first order.' : 'Create an airline profile, then pick aircraft from the catalog.'}
            action=${!orders.length && html`<${Button} icon="plane" onClick=${() => go('shop')}>${t('Open catalog')}<//>`} />`
        : html`<div className="space-y-3">${list.map((o) => html`<${OrderCard} key=${o.id} order=${o} highlight=${o.id === highlight}
            events=${events.filter((e) => e.order_id === o.id)} onChanged=${onOrderChanged}
            messages=${orderMessages.filter((m) => m.order_id === o.id)} onMessage=${onMessage}
            reports=${missingReports.filter((r) => r.order_id === o.id)} onReported=${onReported} ffa=${ffa} />`)}</div>`}
    </section>`;
}

function OrderCard({ order, events, highlight, onChanged, messages = [], onMessage, reports = [], onReported, ffa = null }) {
    const [open, setOpen] = useState(highlight);
    const [busy, setBusy] = useState(false);
    const items = orderLines(order);
    const closed = CLOSED_STATUSES.includes(order.status);
    const handoff = order.status === 'PENDING' && order.filled > 0;
    const previous = Array.isArray(order.previous_sellers) ? order.previous_sellers : [];

    const cancel = async () => {
        const ok = await ask({ title: t('Cancel order {ref}?', { ref: orderRef(order) }), message: 'Sellers will no longer see this order. You can only cancel while no seller has taken it.', confirmLabel: 'Cancel order', danger: true });
        if (!ok) return;
        setBusy(true);
        try {
            const { order: updated } = await api(`/api/orders/${order.id}`, { action: 'cancel' });
            onChanged(updated);
            toast(t('Order {ref} cancelled.', { ref: orderRef(order) }));
        } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
    };

    return html`<article id=${'order-' + order.id} className=${`card p-4 md:p-5 space-y-3 md:space-y-4 ${highlight ? 'ring-2 ring-sky-400/60' : ''}`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
                <p className="flex flex-wrap items-baseline gap-x-2 text-xs text-slate-500"><${OrderCode} order=${order} /><span>${fmtDate(order.created_at)}</span></p>
                <h3 className="font-extrabold text-white mt-0.5">${orderAirlines(order).map((a, i) => html`<span key=${i}>${i ? html`<span className="text-slate-600"> / </span>` : ''}${a.name} <span className="text-slate-500 font-semibold text-sm">· ${a.alliance}</span></span>`)}</h3>
                <p className="text-sm text-slate-400">${plural(order.total_qty, 'aircraft')} · ${fmtUSD(order.total_usd)}</p>
            </div>
            <${StatusBadge} status=${displayStatus(order)} />
        </div>

        ${(!closed || order.status === 'FULFILLED') && html`<${OrderStepper} order=${order} />`}

        ${handoff && html`<div className="flex items-center gap-3 p-3 rounded-2xl bg-amber-500/5 border border-amber-500/20 text-sm text-amber-100">
            <${Icon} name="repeat" className="w-4 h-4 text-amber-300" />
            <span className="flex-1">${t("{filled} of {count} are already delivered. Your seller couldn't finish, so the remaining {rest} went back to the seller team. Waiting for a new seller.", { filled: order.filled, count: plural(order.total_qty, 'aircraft'), rest: order.total_qty - order.filled })}</span>
        </div>`}

        ${order.status === 'PENDING' && !handoff && html`<div className="flex items-center gap-3 p-3 rounded-2xl bg-amber-500/5 border border-amber-500/20 text-sm text-amber-100">
            <${Icon} name="hourglass" className="w-4 h-4 text-amber-300" />
            <span className="flex-1">${t('Sent to the seller team. Waiting for one of them to take it.')}</span>
            <${Button} variant="ghost" size="sm" busy=${busy} onClick=${cancel}>${t('Cancel')}<//>
        </div>`}

        <${FfaNudge} matches=${ffaMatches(order, ffa?.listings)} channelUrl=${ffa?.channelUrl} />

        ${order.seller_airline_name && !closed && html`<div className="flex items-center gap-3 p-3 rounded-2xl bg-slate-950 border border-slate-800">
            <div className="w-9 h-9 rounded-xl bg-sky-400/10 text-sky-300 flex items-center justify-center"><${Icon} name="store" /></div>
            <div className="min-w-0 flex-1">
                <p className="label text-slate-500">${t('Your seller')}</p>
                <p className="font-bold text-white truncate">${order.seller_airline_name} <span className="text-slate-400 font-medium text-sm">${order.seller_alliance ? `· ${order.seller_alliance}` : ''}</span></p>
                <p className="text-xs text-slate-400 flex items-center gap-1"><${DiscordLogo} className="w-3 h-3" /> ${order.seller_name}</p>
                ${orderAirlines(order).length > 1 && deliverableTo(order, order.seller_alliance).length > 0 && html`<p className="text-xs text-sky-300 mt-0.5">${t('Delivers to {names} (same alliance)', { names: deliverableTo(order, order.seller_alliance).map((a) => a.name).join(' / ') })}</p>`}
            </div>
        </div>`}

        ${orderHelpers(order).length > 0 && !closed && html`<div className="space-y-1.5">
            ${orderHelpers(order).map((h) => html`<p key=${h.seller_id} className="flex items-center gap-2 text-sm text-sky-200">
                <${Icon} name="users" className="w-4 h-4 text-sky-300" /><span>${tj('{airline} will also be delivering.', { airline: html`<span><b className="text-white">${h.seller_airline_name}</b>${h.seller_alliance ? ` (${h.seller_alliance})` : ''}</span>` })}</span></p>`)}
        </div>`}

        ${deliveryShares(order).filter((sh) => sh.role !== 'earlier' || sh.total > 0).length > 1 && order.status !== 'CANCELLED' && html`<div className="space-y-1.5">
            <${SellerShares} order=${order} />
            ${!closed && html`<p className="text-xs text-slate-400">${t('Several sellers are delivering this order. In-game, buy from each seller exactly the aircraft they listed for you (above).')}</p>`}
        </div>`}

        ${previous.length > 0 && !closed && deliveryShares(order).filter((sh) => sh.role !== 'earlier' || sh.total > 0).length < 2 && html`<p className="text-xs text-slate-400 flex items-start gap-1.5">
            <${Icon} name="history" className="w-3.5 h-3.5 mt-px" />
            <span>${t('Earlier: {list}', { list: previous.map((p) => t('{airline} delivered {n}', { airline: p.seller_airline_name, n: p.delivered })).join(' · ') })}</span>
        </p>`}

        ${(['CLAIMED', 'PARTIAL', 'FULFILLED'].includes(order.status) || handoff) && html`<div className="space-y-3">
            <div>
                <div className="flex justify-between text-xs mb-1.5"><span className="text-slate-400">${t('Delivered in-game')}</span><span className="font-bold text-white">${order.filled} / ${order.total_qty}</span></div>
                <${ProgressBar} value=${order.filled} max=${order.total_qty} />
            </div>
            ${items.length > 1 && html`<div className="pl-3 border-l-2 border-slate-800"><${ItemProgress} order=${order} /></div>`}
        </div>`}

        ${closed && html`<div className=${`p-3 rounded-2xl border text-sm ${order.status === 'DECLINED' ? 'bg-rose-500/5 border-rose-500/20 text-rose-100' : 'bg-slate-900 border-slate-800 text-slate-300'}`}>
            <p className="font-bold">${order.status === 'DECLINED' ? t('Declined by the seller team') : t('You cancelled this order')}</p>
            ${order.closed_reason && html`<p className="text-xs mt-0.5 opacity-80">${tx(order.closed_reason)}</p>`}
        </div>`}

        ${order.seller_note && html`<div className="p-3 rounded-2xl bg-slate-950 border border-slate-800">
            <p className="label text-slate-500 mb-1">${t('Note from seller')}</p><p className="text-sm text-slate-200">${order.seller_note}</p>
        </div>`}

        <${OrderThread} order=${order} messages=${messages} onMessage=${onMessage} />

        <${MissingPlanes} order=${order} reports=${reports} onReported=${onReported} />

        <button onClick=${() => setOpen(!open)} className="w-full flex items-center justify-between text-xs font-bold text-slate-400 hover:text-white">
            <span>${open ? t('Hide details') : t('Show details · {count}', { count: plural(items.length, 'line') })}</span>
            <${Icon} name=${open ? 'chevron-up' : 'chevron-down'} />
        </button>
        ${open && html`<div className="grid md:grid-cols-2 gap-4 pt-1">
            <div>
                <p className="label text-slate-500 mb-2">${t('Aircraft')}</p>
                <ul className="space-y-1.5 text-sm">
                    ${items.map((it, i) => html`<li key=${i} className="flex justify-between gap-3">
                        <span className="text-slate-200 min-w-0"><b>${it.qty}×</b> ${it.model} <span className="text-slate-500">@ ${it.pricePercent}% · ${t('{done}/{total} delivered', { done: it.filled, total: it.qty })}</span>
                            ${it.note && html`<span className="block text-xs text-slate-500">“${it.note}”</span>`}</span>
                        <span className="text-slate-400 shrink-0">${fmtUSDShort(it.totalUSD)}</span>
                    </li>`)}
                </ul>
                ${order.buyer_note && html`<p className="text-xs text-slate-400 mt-3"><span className="text-slate-500">${t('Your note:')}</span> ${order.buyer_note}</p>`}
            </div>
            <div>
                <p className="label text-slate-500 mb-2">${t('Timeline')}</p>
                <ol className="space-y-2.5 border-l border-slate-800 pl-4">
                    ${[...events].sort((a, b) => a.created_at.localeCompare(b.created_at)).map((e) => html`<li key=${e.id} className="relative">
                        <span className="absolute -left-[21px] top-1.5 w-2 h-2 rounded-full bg-slate-600"></span>
                        <p className="text-sm text-slate-200">${e.message ? tx(e.message) : e.kind}</p>
                        <p className="text-[11px] text-slate-500">${e.actor_name} · ${timeAgo(e.created_at)}</p>
                    </li>`)}
                    ${!events.length && html`<li className="text-xs text-slate-500">${t('No updates yet.')}</li>`}
                </ol>
            </div>
        </div>`}
    </article>`;
}

// =========================================================================
//  Airlines
// =========================================================================
// =========================================================================
// FFA: aircraft players listed in the Discord channel #ffa-listings (first come, first served). The server reads
// the channel and the posts (api/ffa.js, lib/ffa.js); listings go away after 5 days, or when sold out.
// Each listing is coloured by division (the eleven division colours of the main site); the name is always written
// next to the colour.
const DIVISION_COLORS = { Kyra: '#7d34ff', Aegis: '#ff456a', Elysium: '#e76fff', Lior: '#81fbfe', Rhea: '#ff7b3e',
    Vilis: '#5eff94', Elion: '#7f9ff2', Aura: '#eba09d', Eos: '#fdecd8', Uzuri: '#fae246', Yui: '#63bc90' };
const divColor = (d) => DIVISION_COLORS[d] || '#71717A';
const shortModel = (m) => String(m || '').replace(/^(Airbus|Boeing|Bombardier|Embraer|De Havilland Canada|Comac|Sukhoi)\s+/, '').replace(/\s+Dreamliner$/, '');

function DivisionChip({ division }) {
    const c = divColor(division);
    return html`<span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[11px] font-bold text-slate-100 whitespace-nowrap"
        style=${{ borderColor: c + '80', backgroundColor: c + '1f' }}>
        <span className="w-2 h-2 rounded-full" style=${{ backgroundColor: c }}></span>${division || t('Division not stated')}</span>`;
}

// FFA lines with a model this order still needs, in one of the order's divisions. Orders waiting for a seller only:
// a quick hint, not a promise (FFA planes go fast).
function ffaMatches(order, listings) {
    if (order.status !== 'PENDING' || !listings?.length) return [];
    const divisions = orderAlliances(order);
    const need = new Set(orderLines(order).filter((it) => it.qty > it.filled).map((it) => it.model));
    const out = [];
    for (const l of listings) for (const it of l.items || []) if (need.has(it.model) && divisions.includes(it.division)) out.push({ listing: l, item: it });
    return out;
}

function FfaNudge({ matches, channelUrl }) {
    if (!matches.length) return null;
    const models = [...new Set(matches.map((m) => shortModel(m.item.model)))].join(', ');
    const divisions = [...new Set(matches.map((m) => m.item.division))].join(', ');
    const link = matches.length === 1 ? matches[0].listing.url || channelUrl : channelUrl;
    return html`<div className="flex items-start gap-3 p-3 rounded-2xl bg-sky-400/[0.06] border border-sky-400/25 text-sm text-slate-200">
        <${Icon} name="tag" className="w-4 h-4 text-sky-300 mt-0.5 shrink-0" />
        <span className="flex-1">${t('Players listed {models} in {division} on #ffa-listings. They may be gone already, but have a quick look.', { models, division: divisions })}</span>
        <span className="flex flex-col items-end gap-1 shrink-0">
            ${link && html`<a href=${link} target="_blank" rel="noopener noreferrer" className="text-xs font-bold text-sky-300 hover:text-sky-200">${t('Open on Discord')}</a>`}
            <a href="#ffa" className="text-xs font-bold text-slate-400 hover:text-white">${t('See FFA →')}</a>
        </span>
    </div>`;
}

function FfaListing({ listing, now }) {
    const items = listing.items || [];
    const main = listing.division || null;
    const left = new Date(listing.expiresAt).getTime() - now;
    return html`<article className="card p-4 space-y-3 min-w-0" style=${{ boxShadow: `inset 4px 0 0 ${divColor(main)}` }}>
        <div className="flex items-start gap-3">
            ${listing.author_avatar ? html`<img src=${listing.author_avatar} alt="" className="w-8 h-8 rounded-full shrink-0" />`
                : html`<span className="w-8 h-8 rounded-full bg-slate-800 shrink-0"></span>`}
            <div className="min-w-0 flex-1">
                <p className="font-bold text-white truncate">${listing.author_name}</p>
                <p className="text-xs text-slate-500">${timeAgo(listing.posted_at)}${listing.edited_at ? ` · ${t('edited')}` : ''}</p>
                <div className="mt-1.5"><${DivisionChip} division=${main} /></div>
            </div>
            ${listing.url && html`<a href=${listing.url} target="_blank" rel="noopener noreferrer"
                className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-slate-700 text-xs font-bold text-slate-200 hover:border-slate-500">
                <${DiscordLogo} className="w-3.5 h-3.5" />${t('Open')}</a>`}
        </div>
        <ul className="space-y-1.5">
            ${items.map((it, i) => html`<li key=${i} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-extrabold text-white">${shortModel(it.model)}</span>
                <span className="text-sm text-slate-300 tabular-nums">${it.qty ? `× ${it.qty}` : t('quantity not stated')}</span>
                ${it.airline && html`<span className="text-xs text-slate-500 truncate">${it.airline}</span>`}
            </li>`)}
        </ul>
        <details className="text-xs text-slate-400">
            <summary className="cursor-pointer select-none hover:text-slate-200">${t('Original post')}</summary>
            <p className="mt-2 p-2.5 rounded-xl bg-slate-950 border border-slate-800 whitespace-pre-wrap break-words text-slate-300">${listing.content}</p>
        </details>
        <p className="text-[11px] text-slate-500">${left > 0 ? t('Leaves this list in {time}', { time: fmtDuration(left) }) : ''}${listing.parse_source !== 'ai' ? ` · ${t('Read by the basic reader. Check the post.')}` : ''}</p>
    </article>`;
}

// In the order review: "there MIGHT be planes on #ffa-listings" for the cart's models in the receiving divisions.
// Only a hint: FFA posts go fast, and the order can still be sent as it is.
function cartFfaLines(cart, divisions, ffa) {
    const models = new Set(cart.map((c) => c.model));
    return (ffa?.listings || []).filter((l) => l.division && divisions.includes(l.division))
        .flatMap((l) => (l.items || []).filter((it) => models.has(it.model)).map((it) => ({ l, it })));
}
function CartFfaHint({ lines }) {
    if (!lines.length) return null;
    return html`<div id="cart-ffa-hint" className="p-3.5 rounded-2xl bg-sky-400/[0.06] border border-sky-400/25 space-y-2 scroll-mt-4">
        <p className="text-sm text-slate-200 flex gap-2"><${Icon} name="tag" className="w-4 h-4 text-sky-300 mt-0.5 shrink-0" />
            <span>${t('There might be planes for this order on #ffa-listings, in a division you are ordering for. They may be gone already: have a quick look before you send.')}</span></p>
        <ul className="space-y-1">
            ${lines.slice(0, 4).map(({ l, it }, i) => html`<li key=${i} className="flex items-center gap-2 text-xs">
                <span className="font-bold text-white">${shortModel(it.model)}</span>
                <span className="text-slate-400 tabular-nums">${it.qty ? `× ${it.qty}` : ''}</span>
                <${DivisionChip} division=${l.division} />
                <span className="text-slate-500 truncate min-w-0">${l.author_name} · ${timeAgo(l.posted_at)}</span>
                ${l.url && html`<a href=${l.url} target="_blank" rel="noopener noreferrer" className="ml-auto shrink-0 font-bold text-sky-300 hover:text-sky-200">${t('Open')}</a>`}
            </li>`)}
        </ul>
        ${lines.length > 4 && html`<a href="#ffa" className="block text-xs font-bold text-slate-400 hover:text-white">${t('+ {n} more on the FFA page', { n: lines.length - 4 })}</a>`}
    </div>`;
}

function FfaView({ session, ffa, airlines, alliances, onRefresh }) {
    const mine = useMemo(() => [...new Set(airlines.map((a) => a.alliance))], [airlines]);
    const [picked, setDivision] = useState(null);   // null: my divisions when they have listings, else all
    const [query, setQuery] = useState('');
    const [busy, setBusy] = useState(false);
    const [now, setNow] = useState(Date.now());
    useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60e3); return () => clearInterval(timer); }, []);

    if (!session) return html`<${SignInPrompt} what=${t('Sign in with Discord to see the FFA listings.')} />`;
    if (!ffa) return html`<${EchoLoader} className="py-16" />`;
    if (!ffa.available) return html`<${EmptyState} icon="tag" title="FFA listings are not switched on yet"
        text="The admins still need to connect #ffa-listings to the market." />`;

    const listings = (ffa.listings || []).filter((l) => new Date(l.expiresAt).getTime() > now);
    const q = query.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const fits = (l, d) => (l.items || []).some((it) => (d === 'ALL' || (d === 'MINE' ? mine.includes(it.division) : it.division === d))
        && (!q || it.model.toLowerCase().replace(/[^a-z0-9]/g, '').includes(q)));
    const counts = Object.fromEntries(['ALL', 'MINE', ...alliances].map((d) => [d, listings.filter((l) => fits(l, d)).length]));
    const division = picked || (mine.length && counts.MINE ? 'MINE' : 'ALL');
    const list = listings.filter((l) => fits(l, division));
    const refresh = async () => { setBusy(true); try { await onRefresh(); } finally { setBusy(false); } };
    // The single divisions only show (in a wrapping row under the filters) after "All divisions" is picked, so the
    // filter row stays short on any screen. Tapping the picked division again goes back to all divisions.
    const single = division !== 'ALL' && division !== 'MINE';
    const showDivisions = division !== 'MINE';
    const chip = (key, label, color) => {
        const on = division === key, parent = key === 'ALL' && single;
        return html`<button key=${key} onClick=${() => setDivision(single && on ? 'ALL' : key)} aria-pressed=${on}
        className=${`shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-bold ${on ? 'bg-slate-100 text-slate-950 border-slate-100' : parent ? 'border-slate-400 text-white' : 'border-slate-800 text-slate-400 hover:text-white'}`}>
        ${color && html`<span className="w-2 h-2 rounded-full" style=${{ backgroundColor: color }}></span>`}${label} <span className="opacity-60">${counts[key] ?? 0}</span>
        ${key === 'ALL' && html`<${Icon} name="chevron-down" className=${`w-3.5 h-3.5 -mr-1 transition-transform ${showDivisions ? 'rotate-180' : ''}`} />`}</button>`;
    };

    return html`<section className="space-y-4">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-3">
            <div className="min-w-0">
                <h2 className="text-2xl font-black tracking-tight text-white">${t('FFA listings')}</h2>
                <p className="text-sm text-slate-400 max-w-2xl">${t('Aircraft players listed in #ffa-listings on Discord, first come, first served. Read automatically from the channel. A listing leaves this page after {days} days, or when it is sold out.', { days: ffa.days || 5 })}</p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
                ${ffa.channelUrl && html`<a href=${ffa.channelUrl} target="_blank" rel="noopener noreferrer"
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-[#5865F2] text-white text-sm font-bold hover:brightness-110">
                    <${DiscordLogo} className="w-4 h-4" />#ffa-listings</a>`}
                <${Button} variant="secondary" size="sm" icon="refresh-cw" busy=${busy} onClick=${refresh}>${t('Refresh')}<//>
            </div>
        </div>
        <div className="space-y-2">
            <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
                <div className="flex gap-1.5 min-w-0 flex-1">
                    ${chip('ALL', t('All divisions'))}
                    ${mine.length > 0 && chip('MINE', t('My divisions'))}
                </div>
                <input value=${query} onInput=${(e) => setQuery(e.target.value)} placeholder=${t('Search aircraft')} aria-label=${t('Search aircraft')} className="input sm:!w-56" />
            </div>
            ${showDivisions && html`<div className="flex flex-wrap gap-1.5">${alliances.map((d) => chip(d, d, divColor(d)))}</div>`}
        </div>
        ${ffa.error && html`<p className="text-xs text-amber-300">${t('Could not check for new listings: {msg}', { msg: ffa.error })}</p>`}
        ${!list.length ? html`<${EmptyState} icon="tag" title=${listings.length ? 'Nothing listed here' : 'No FFA listings right now'}
            text=${listings.length ? 'Try another division or clear the search.' : 'New posts in #ffa-listings show up here a few minutes after they are posted.'} />`
        : html`<div className="grid md:grid-cols-2 xl:grid-cols-3 gap-3">${list.map((l) => html`<${FfaListing} key=${l.key || l.id} listing=${l} now=${now} />`)}</div>`}
        <p className="text-xs text-slate-500">${ffa.checkedAt ? t('Checked {time}. Planes go fast: always check the post on Discord.', { time: timeAgo(ffa.checkedAt) }) : t('Planes go fast: always check the post on Discord.')}</p>
    </section>`;
}

function AirlinesView({ session, airlines, orders, dataReady, defaultAirline, setDefaultAirlineId, onCreate, onEdit, setAirlines, alliances }) {
    if (!session) return html`<${SignInPrompt} what=${t('Sign in with Discord to create and manage your airline profiles.')} />`;
    if (!dataReady) return html`<${EchoLoader} className="py-16" />`;
    const full = airlines.length >= MAX_AIRLINES;

    const remove = async (a) => {
        const used = orders.filter((o) => o.airline_id === a.id).length;
        const ok = await ask({
            title: t('Delete {name}?', { name: a.name }),
            message: used ? t('Its {count} will stay in your order history.', { count: plural(used, 'order') }) : t('This airline has no orders.'),
            confirmLabel: t('Delete airline'), danger: true
        });
        if (!ok) return;
        const { error } = await sb.from('airlines').delete().eq('id', a.id);
        if (error) return toast(dbError(error), 'error');
        setAirlines((list) => list.filter((x) => x.id !== a.id));
        toast(t('{name} deleted.', { name: a.name }));
    };

    return html`<section className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
            <div>
                <h2 className="text-2xl font-black tracking-tight text-white">${t('Your airlines')}</h2>
                <p className="text-sm text-slate-400">${t("Saved to your account, so they're on every device you sign in from. {n} of {max} used.", { n: airlines.length, max: MAX_AIRLINES })}</p>
            </div>
            <${Button} icon="plus" disabled=${full} onClick=${onCreate}>${full ? t('Limit reached') : t('New airline')}<//>
        </div>

        ${!airlines.length ? html`<${EmptyState} icon="building-2" title="No airline profiles yet"
            text="Create one for each airline you run in the game. You'll pick which one an order is for at checkout."
            action=${html`<${Button} icon="plus" onClick=${onCreate}>${t('Create your first airline')}<//>`} />`
        : html`<div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
            ${airlines.map((a) => {
                const count = orders.filter((o) => o.airline_id === a.id).length;
                const isDefault = defaultAirline?.id === a.id;
                return html`<article key=${a.id} className=${`card p-4 ${isDefault ? 'border-sky-500/40' : ''}`}>
                    <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                            <h3 className="font-extrabold text-white truncate">${a.name}</h3>
                            <p className="text-sm text-slate-400">${t('{alliance} alliance', { alliance: a.alliance })} · ${plural(count, 'order')}</p>
                        </div>
                        ${isDefault && html`<span className="shrink-0 text-[10px] font-black px-2 py-1 rounded-full bg-sky-400/15 text-sky-300">${t('DEFAULT')}</span>`}
                    </div>
                    <div className="flex gap-1 mt-4">
                        ${!isDefault && html`<${Button} size="sm" variant="secondary" onClick=${() => { setDefaultAirlineId(a.id); toast(t('{name} is now your default airline.', { name: a.name })); }}>${t('Make default')}<//>`}
                        <${Button} size="sm" variant="ghost" icon="pencil" onClick=${() => onEdit(a)}>${t('Rename / edit')}<//>
                        <${Button} size="sm" variant="ghost" icon="trash-2" className="ml-auto !text-slate-500 hover:!text-rose-300" onClick=${() => remove(a)} aria-label=${t('Delete {name}', { name: a.name })} />
                    </div>
                </article>`;
            })}
        </div>`}
    </section>`;
}

function AirlineForm({ state, alliances, count, userId, onClose, onSaved }) {
    const editing = state?.airline;
    const [name, setName] = useState('');
    const [alliance, setAlliance] = useState('');
    const [busy, setBusy] = useState(false);
    useEffect(() => { if (state) { setName(editing?.name || ''); setAlliance(editing?.alliance || ''); } }, [state]);
    if (!state) return null;

    const valid = name.trim().length >= 2 && alliance;
    const save = async (e) => {
        e?.preventDefault();
        if (!valid) return;
        setBusy(true);
        const row = { name: name.trim(), alliance };
        const res = editing
            ? await sb.from('airlines').update(row).eq('id', editing.id).select().single()
            : await sb.from('airlines').insert({ ...row, owner_id: userId }).select().single();
        setBusy(false);
        if (res.error) return toast(dbError(res.error), 'error');
        onSaved(res.data, !editing);
    };

    return html`<${Modal} open=${true} onClose=${onClose} title=${editing ? t('Rename or edit airline') : t('New airline profile')} size="sm"
        subtitle=${editing ? t('Your open orders for this airline will show the new name too.') : t('{n} of {max} used', { n: count, max: MAX_AIRLINES })}
        footer=${html`<${Button} variant="ghost" onClick=${onClose}>${t('Cancel')}<//><${Button} busy=${busy} disabled=${!valid} onClick=${save}>${editing ? t('Save') : t('Create airline')}<//>`}>
        <form onSubmit=${save} className="space-y-4">
            <label className="block">
                <span className="field-label">${t('Airline name')}</span>
                <input autoFocus value=${name} maxLength="60" onChange=${(e) => setName(e.target.value)} placeholder=${t('e.g. Garuda Echo')} className="input" />
            </label>
            <div>
                <p className="field-label">${t('Alliance')}</p>
                <div className="grid grid-cols-3 gap-1.5">
                    ${alliances.map((al) => html`<button type="button" key=${al} onClick=${() => setAlliance(al)}
                        className=${`py-2.5 rounded-xl border text-sm font-bold ${alliance === al ? 'bg-white text-slate-950 border-white' : 'border-slate-700 text-slate-300 hover:border-slate-500'}`}>${al}</button>`)}
                </div>
            </div>
        </form>
    <//>`;
}

// =========================================================================
//  Notifications
// =========================================================================
function NotificationsPanel({ open, inbox, lastSeen, account, setAccount, onClose, onOpenOrder }) {
    const [perm, setPerm] = useState(() => ('Notification' in window ? Notification.permission : 'unsupported'));
    const [testing, setTesting] = useState(false);
    const [pushOn, setPushOn] = useState(false);
    const [pushBusy, setPushBusy] = useState(false);
    useEffect(() => { if (open) pushSubscription().then((sub) => setPushOn(Boolean(sub))).catch(() => {}); }, [open]);
    if (!open) return null;
    const togglePush = async () => {
        setPushBusy(true);
        try {
            if (pushOn) { await disablePush(); setPushOn(false); toast(t('Alerts turned off on this device.')); }
            else { await enablePush(); setPushOn(true); setPerm('granted'); toast(t("Alerts are on for this device. You'll get one when an order is fully delivered."), 'success'); }
        } catch (err) { toast(err.message, 'error'); } finally { setPushBusy(false); }
    };
    const testPush = async () => {
        setPushBusy(true);
        try { const r = await api('/api/push', { action: 'test' }); toast(r.message, 'success'); }
        catch (err) { toast(err.message, 'error'); } finally { setPushBusy(false); }
    };
    const enable = async () => { try { setPerm(await Notification.requestPermission()); } catch { /* ignore */ } };
    const dmOn = account?.dm_enabled !== false;
    const toggleDM = async () => {
        const next = !dmOn;
        setAccount((a) => a && { ...a, dm_enabled: next });
        const { error } = await sb.from('accounts').update({ dm_enabled: next }).eq('id', account.id);
        if (error) { setAccount((a) => a && { ...a, dm_enabled: !next }); toast(dbError(error), 'error'); }
    };
    const testDM = async () => {
        setTesting(true);
        try {
            const r = await api('/api/test-dm');
            setAccount((a) => a && { ...a, dm_status: 'ok' });
            toast(r.message, 'success');
        } catch (err) {
            if (/wouldn't let/.test(err.message)) setAccount((a) => a && { ...a, dm_status: 'blocked' });
            toast(err.message, 'error');
        } finally { setTesting(false); }
    };
    return html`<${Modal} open=${true} onClose=${onClose} title=${t('Notifications')} subtitle=${t('Updates from sellers on your orders')}>
        ${CONFIG.DM_AVAILABLE && account && html`<div className="p-3 mb-3 rounded-2xl bg-slate-950 border border-slate-800 text-sm space-y-3">
            <div className="flex items-center gap-3">
                <span className="text-[#8b93ff]"><${DiscordLogo} /></span>
                <span className="flex-1 text-slate-300"><b className="text-white">${t('Discord DMs')}</b><br />${t('A DM from the Echo Market bot when your order is taken, delivered or declined.')}</span>
                <button role="switch" aria-checked=${dmOn} aria-label=${t('Discord DMs')} onClick=${toggleDM}
                    className=${`w-11 h-6 shrink-0 rounded-full relative transition-colors ${dmOn ? 'bg-sky-400' : 'bg-slate-700'}`}>
                    <span className=${`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all ${dmOn ? 'left-[22px]' : 'left-0.5'}`}></span>
                </button>
            </div>
            ${dmOn && account.dm_status === 'blocked' && html`<p className="text-xs text-amber-300 flex gap-1.5"><${Icon} name="triangle-alert" className="w-3.5 h-3.5 mt-px" />
                ${t("The bot couldn't DM you last time. Join the Echo Discord server and allow Direct Messages from that server (Server menu → Privacy Settings).")}</p>`}
            ${dmOn && html`<${Button} size="sm" variant="secondary" busy=${testing} onClick=${testDM}>${t('Send me a test DM')}<//>`}
        </div>`}
        ${CONFIG.PUSH_AVAILABLE && html`<div className="p-3 mb-3 rounded-2xl bg-slate-950 border border-slate-800 text-sm space-y-3">
            <div className="flex items-center gap-3">
                <span className="text-sky-300"><${Icon} name="smartphone" className="w-5 h-5" /></span>
                <span className="flex-1 text-slate-300"><b className="text-white">${t('Phone & browser alerts')}</b><br />${t('An alert on this device when an order is fully delivered, even with Echo Market closed.')}</span>
                <button role="switch" aria-checked=${pushOn} aria-label=${t('Phone & browser alerts')} onClick=${togglePush} disabled=${pushBusy}
                    className=${`w-11 h-6 shrink-0 rounded-full relative transition-colors disabled:opacity-50 ${pushOn ? 'bg-sky-400' : 'bg-slate-700'}`}>
                    <span className=${`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all ${pushOn ? 'left-[22px]' : 'left-0.5'}`}></span>
                </button>
            </div>
            ${!pushSupported() && needsHomeScreen() && html`<p className="text-xs text-amber-300">${t('On iPhone: tap Share → Add to Home Screen, open Echo Market from your Home Screen, then turn this on there.')}</p>`}
            ${perm === 'denied' && html`<p className="text-xs text-amber-300">${t("Notifications are blocked for this site. Allow them in your browser's site settings, then turn this on.")}</p>`}
            ${pushOn && html`<${Button} size="sm" variant="secondary" busy=${pushBusy} onClick=${testPush}>${t('Send me a test alert')}<//>`}
        </div>`}
        ${!CONFIG.PUSH_AVAILABLE && perm === 'default' && html`<div className="flex items-center gap-3 p-3 mb-4 rounded-2xl bg-slate-950 border border-slate-800 text-sm">
            <${Icon} name="bell-ring" className="w-5 h-5 text-sky-300" />
            <span className="flex-1 text-slate-300">${t('Get a browser alert when a seller updates your order (while Echo Market is open in a tab).')}</span>
            <${Button} size="sm" onClick=${enable}>${t('Enable')}<//>
        </div>`}
        ${!inbox.length ? html`<p className="text-sm text-slate-400 text-center py-8">${t("No updates yet. You'll be notified here when a seller takes or delivers your order.")}</p>`
        : html`<ul className="divide-y divide-slate-800 -my-2">
            ${inbox.slice(0, 50).map((e) => html`<li key=${e.id}>
                <button onClick=${() => onOpenOrder(e.order_id)} className="w-full text-left py-3 flex gap-3 hover:bg-slate-800/40 rounded-xl px-2">
                    <span className=${`mt-1.5 w-2 h-2 rounded-full shrink-0 ${e.created_at > lastSeen ? 'bg-sky-400' : 'bg-transparent'}`}></span>
                    <span className="min-w-0">
                        <span className="block text-sm text-slate-200">${describeEvent(e)}</span>
                        <span className="block text-[11px] text-slate-500 mt-0.5">${e.actor_name} · ${timeAgo(e.created_at)}</span>
                    </span>
                </button>
            </li>`)}
        </ul>`}
    <//>`;
}

// =========================================================================
//  "Report missing planes": aircraft listed for the buyer in-game were bought by someone else before they
//  could take them. Available once anything was delivered (most visible when the order is complete).
//  The sellers on the order and the admins are DMed; a seller checks in-game and answers here.
// =========================================================================
const reportLabel = (text, cls, icon) => ({ get text() { return t(text); }, cls, icon });
const REPORT_LABEL = {
    OPEN: reportLabel('Reported · the sellers are checking', 'text-amber-200 border-amber-500/30 bg-amber-500/5', 'search'),
    // Same colours as the seller desk: red while the thief is unknown, yellow once identified, green when re-listed.
    CONFIRMED: reportLabel('Theft confirmed · the thief was identified', 'text-amber-100 border-amber-400/40 bg-amber-400/5', 'shield-alert'),
    INVESTIGATING: reportLabel('Theft confirmed · finding out who took them', 'text-rose-200 border-rose-500/30 bg-rose-500/5', 'shield-alert'),
    UNIDENTIFIED: reportLabel('Theft confirmed', 'text-slate-200 border-slate-700 bg-slate-950', 'shield-alert'),
    NOT_THEFT: reportLabel('Checked · not a theft', 'text-slate-200 border-slate-700 bg-slate-950', 'circle-check'),
    // Closed, but not everyone re-listed in time (no seller's note about a re-list either).
    CHECK: reportLabel("Report closed · planes not listed again? Contact your seller on Discord", 'text-slate-200 border-slate-700 bg-slate-950', 'shield-check'),
    CLEARED: reportLabel('Re-listed for you · buy them in-game', 'text-emerald-200 border-emerald-500/30 bg-emerald-500/5', 'shield-check')
};
// A seller on the order is on vacation: the buyer is told, and can ask the other sellers to re-list early.
function VacationNote({ order, report, onReported, compact = false }) {
    const [busy, setBusy] = useState(false);
    const ask = async () => {
        setBusy(true);
        try {
            const r = await api(`/api/orders/${order.id}`, { action: 'relist-help', reportId: report.id });
            onReported?.(r.report);
            toast(t('The other sellers have been asked. One of them will get back to you.'), 'success');
        } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
    };
    return html`<div className=${`rounded-2xl border border-sky-400/30 bg-sky-400/[0.07] text-sky-100 ${compact ? 'p-3 text-xs' : 'p-4 text-sm'} space-y-2`}>
        <p className="font-bold flex items-center gap-1.5"><span aria-hidden="true">🏝️</span> ${t('{names} is on vacation', { names: report.vacation_sellers })}</p>
        <p>${t("Our sellers put a lot of their own time into delivering for the community, so we appreciate your patience while they take a well-earned break. The Market Admins have your report.")}</p>
        ${report.relist_asked_at
            ? html`<p className="font-bold">${t('You asked the other sellers to re-list your planes early. One of them will get back to you.')}</p>`
            : html`<div className="flex flex-wrap items-center gap-2">
                <p className="flex-1 min-w-[12rem]">${t("Rather not wait? Ask the other sellers whether one of them can re-list your planes early.")}</p>
                <${Button} size="sm" icon="users" busy=${busy} onClick=${ask}>${t('Ask other sellers')}<//>
            </div>`}
    </div>`;
}

function MissingPlanes({ order, reports, onReported }) {
    const [open, setOpen] = useState(false);
    const [details, setDetails] = useState('');
    const [busy, setBusy] = useState(false);
    const [justSent, setJustSent] = useState(null);   // a report whose seller is on vacation: shown in a pop-up
    if (!(order.filled > 0) || ['CANCELLED', 'DECLINED'].includes(order.status)) return null;
    const pending = reports.some((r) => r.status === 'OPEN');
    const send = async () => {
        if (details.trim().length < 3) return toast(t('Say how many planes are missing and of which type.'), 'error');
        setBusy(true);
        try {
            const r = await api(`/api/orders/${order.id}`, { action: 'report-missing', details: details.trim() });
            onReported?.(r.report);
            setOpen(false); setDetails('');
            if (r.report?.vacation_sellers) setJustSent(r.report);
            else toast(t('Report sent. The sellers on this order and the Market Admins have been alerted.'), 'success');
        } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
    };
    return html`<div className="space-y-2">
        ${reports.map((r) => {
            // warning_id: someone was identified and warned (the buyer never sees who).
            const key = r.status === 'CLEARED' && r.relisted_by === 'seller' && !r.cleared_note ? 'CHECK' : r.status !== 'CONFIRMED' ? r.status : r.investigating ? 'INVESTIGATING' : r.warning_id ? 'CONFIRMED' : 'UNIDENTIFIED';
            const l = REPORT_LABEL[key] || REPORT_LABEL.OPEN;
            return html`<div key=${r.id} className=${`p-3 rounded-2xl border text-sm space-y-1 ${l.cls}`}>
                <p className="font-bold flex items-center gap-1.5"><${Icon} name=${l.icon} className="w-4 h-4" />${t('Missing planes')} · ${l.text}</p>
                ${key === 'CONFIRMED' && html`<p className="text-xs">${t("The sellers will ask them to re-list your planes. You'll be told when they're back on the market.")}</p>`}
                <p className="text-xs opacity-80">${t('You wrote: “{text}”', { text: r.details })} · ${timeAgo(r.created_at)}</p>
                ${r.resolution_note && html`<p className="text-xs">${r.resolved_by_name || t('Seller')}: “${r.resolution_note}”</p>`}
                ${r.status === 'CLEARED' && r.cleared_note && html`<p className="text-xs font-bold">${r.cleared_by_name || t('Seller')}: “${r.cleared_note}”</p>`}
                ${r.status === 'OPEN' && r.vacation_sellers && html`<div className="pt-1"><${VacationNote} order=${order} report=${r} onReported=${onReported} compact /></div>`}
            </div>`;
        })}
        ${!pending && html`<div className="flex justify-end">
            <${Button} size="sm" variant=${order.status === 'FULFILLED' ? 'secondary' : 'ghost'} icon="triangle-alert" onClick=${() => setOpen(true)}>${t('Report missing planes')}<//>
        </div>`}
        ${open && html`<${Modal} open=${true} onClose=${() => setOpen(false)} title=${t('Report missing planes')} size="sm"
            subtitle=${`${orderRef(order)} · ${t('{filled} of {count} delivered', { filled: order.filled, count: plural(order.total_qty, 'aircraft') })}`}
            footer=${html`<${Button} variant="ghost" onClick=${() => setOpen(false)}>${t('Cancel')}<//>
                <${Button} icon="send" busy=${busy} disabled=${details.trim().length < 3} onClick=${send}>${t('Send report')}<//>`}>
            <p className="text-sm text-slate-300">${tj('Planes listed for you on the in-game market were bought by someone else before you could take them? Tell the sellers {howMany} are missing and {whichType}. Only they can see in-game who bought them.', { howMany: html`<b className="text-white">${t('how many')}</b>`, whichType: html`<b className="text-white">${t('which type')}</b>` })}</p>
            <textarea autoFocus value=${details} maxLength="1000" rows="4" onChange=${(e) => setDetails(e.target.value)} className="input mt-3"
                placeholder=${t('e.g. 2× A320neo from Dave Air were gone from the market when I logged in')}></textarea>
            <p className="text-xs text-slate-500 mt-2">${t("The sellers on this order and the Market Admins get a DM right away. You'll be told what they find.")}</p>
        <//>`}
        ${justSent && html`<${Modal} open=${true} onClose=${() => setJustSent(null)} title=${t('Report sent')} size="sm"
            footer=${html`<${Button} variant="ghost" onClick=${() => setJustSent(null)}>${t("I'll wait")}<//>`}>
            <${VacationNote} order=${order} report=${reports.find((x) => x.id === justSent.id) || justSent} onReported=${(rep) => { onReported?.(rep); setJustSent(null); }} />
        <//>`}
    </div>`;
}

// =========================================================================
//  Messages with the seller team about one order. Buyers can start once the order has waited
//  CONTACT_AFTER_HOURS without being fully delivered (the server checks the same rule), and can always
//  answer when a seller has written.
// =========================================================================
const CONTACT_AFTER_HOURS = 24;
function OrderThread({ order, messages, onMessage }) {
    const [open, setOpen] = useState(false);
    const [text, setText] = useState('');
    const [busy, setBusy] = useState(false);
    const openStatus = ['PENDING', 'CLAIMED', 'PARTIAL'].includes(order.status);
    const ageHours = (Date.now() - new Date(order.created_at).getTime()) / 36e5;
    const sellerWrote = messages.some((m) => m.from_role === 'seller');
    const canWrite = (openStatus && ageHours >= CONTACT_AFTER_HOURS) || sellerWrote;
    if (!messages.length && !canWrite) return null;
    const send = async () => {
        if (!text.trim()) return;
        setBusy(true);
        try {
            const r = await api(`/api/orders/${order.id}`, { action: 'message', body: text.trim() });
            onMessage?.(r.message);
            setText('');
            toast(t('Sent to the seller team. You will be notified when they answer.'), 'success');
        } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
    };
    if (!messages.length && !open) {
        return html`<div className="flex flex-col sm:flex-row sm:items-center gap-3 p-3 rounded-2xl bg-amber-500/5 border border-amber-500/20">
            <span className="flex-1 text-sm text-amber-100">${t('This order has waited over {n} hours without being fully delivered. You can contact the seller team about it.', { n: CONTACT_AFTER_HOURS })}</span>
            <${Button} size="sm" variant="secondary" icon="message-circle" onClick=${() => setOpen(true)}>${t('Contact the seller team')}<//>
        </div>`;
    }
    return html`<div className="space-y-2 p-3 rounded-2xl bg-slate-950 border border-slate-800">
        <p className="label text-slate-500">${t('Messages with the seller team')}</p>
        ${messages.map((m) => html`<div key=${m.id} className=${`p-2.5 rounded-xl text-sm ${m.from_role === 'buyer' ? 'ml-8 bg-slate-800/70' : 'mr-8 bg-sky-500/10 border border-sky-500/20'}`}>
            <p className="text-[11px] text-slate-400">${m.from_role === 'buyer' ? t('You') : `${m.author_name} · ${t('seller team')}`} · ${timeAgo(m.created_at)}</p>
            <p className="text-slate-100 whitespace-pre-line break-words">${m.body}</p>
        </div>`)}
        ${canWrite ? html`<div className="flex gap-2 items-end">
            <textarea value=${text} maxLength="1000" rows="2" onChange=${(e) => setText(e.target.value)} className="input flex-1"
                placeholder=${t('What do you need from the seller team?')}></textarea>
            <${Button} size="sm" icon="send" busy=${busy} disabled=${!text.trim()} onClick=${send}>${t('Send')}<//>
        </div>` : html`<p className="text-[11px] text-slate-500">${t('This order is finished, so the conversation is closed.')}</p>`}
    </div>`;
}

// =========================================================================
//  Account standing: like Discord's, a colour-coded level and the buyer's record. The levels never say how
//  many warnings lead to a ban (the API only sends the level: lib/moderation.js, standingLevel).
// =========================================================================
const STANDING_LEVELS = [
    { name: 'All good', color: '#34D399', icon: 'check' },
    { name: 'Caution', color: '#FACC15', icon: 'eye' },
    { name: 'Under watch', color: '#FB923C', icon: 'eye' },
    { name: 'At risk', color: '#F43F5E', icon: 'triangle-alert' },
    { name: 'Banned', color: '#DC2626', icon: 'ban' }
];
// Written out in full so the translation builder finds them.
const standingName = (i) => [t('All good'), t('Caution'), t('Under watch'), t('At risk'), t('Banned')][i];
function standingText(level, ban) {
    switch (level) {
        case 0: return t('Thanks for trading fairly and keeping to the market rules. If you ever get a warning, it will appear here.');
        case 1: return t('You have a warning on your record. Keep to the market rules to stay out of trouble.');
        case 2: return t('After earlier problems, your account is watched more closely. Further warnings lead to a market ban.');
        case 3: return t('Your account is at risk. Any further warning may get you banned from the market.');
        default: return ban?.ends_at ? t("You can't use Echo Market until {date}.", { date: fmtDate(ban.ends_at) })
            : ban ? t("You can't use Echo Market any more: this ban is permanent.") : t('You have the Market Banned role on the Echo Discord server.');
    }
}
function StandingModal({ account, onClose }) {
    const [data, setData] = useState(null);
    const [error, setError] = useState('');
    useEffect(() => { api('/api/me', { action: 'standing' }).then(setData).catch((err) => setError(err.message)); }, []);
    const level = data ? Math.max(0, Math.min(4, Number(data.level) || 0)) : 0;
    const L = STANDING_LEVELS[level];
    const name = account?.display_name || account?.discord_username || '';
    return html`<${Modal} open=${true} onClose=${onClose} title=${t('Account standing')} subtitle=${t('Your record on Echo Market')}
        footer=${html`<${Button} onClick=${onClose}>${t('Close')}<//>`}>
        ${error ? html`<p className="text-sm text-rose-300">${error}</p>` : !data ? html`<${EchoLoader} size="sm" className="py-10" />` : html`
        <div className="flex flex-col sm:flex-row items-center sm:items-start gap-4 text-center sm:text-left">
            <div className="relative shrink-0">
                ${account?.avatar_url ? html`<img src=${account.avatar_url} alt="" className="w-20 h-20 rounded-full border-4 border-slate-800 object-cover" />`
                    : html`<div className="w-20 h-20 rounded-full border-4 border-slate-800 bg-slate-800 flex items-center justify-center text-2xl font-black text-white">${(name[0] || '?').toUpperCase()}</div>`}
                <span className="absolute -bottom-1 -right-1 w-8 h-8 rounded-full flex items-center justify-center border-4 border-slate-900" style=${{ background: L.color }}>
                    <${Icon} name=${L.icon} className="w-3.5 h-3.5 text-slate-950" /></span>
            </div>
            <div className="min-w-0">
                <h3 className="text-xl font-black text-white">${t('Your account is')} <span style=${{ color: L.color }}>${standingName(level).toLowerCase()}</span></h3>
                <p className="text-sm text-slate-300 mt-1 leading-relaxed">${standingText(level, data.ban)}</p>
                ${data.ban?.reason && html`<p className="text-xs text-slate-400 mt-2"><b className="text-slate-300">${t('Reason:')}</b> ${data.ban.reason}</p>`}
            </div>
        </div>

        <div className="relative mt-7 mb-1" role="img" aria-label=${`${t('Account standing')}: ${standingName(level)}`}>
            <div className="absolute top-3 left-[10%] right-[10%] h-1 rounded-full bg-slate-700"></div>
            <div className="absolute top-3 left-[10%] h-1 rounded-full transition-all" style=${{ width: `${level * 20}%`, background: `linear-gradient(90deg, #34D399, ${L.color})` }}></div>
            <ol className="relative grid grid-cols-5">
                ${STANDING_LEVELS.map((x, i) => html`<li key=${i} className="flex flex-col items-center gap-2 min-w-0">
                    <span className=${`rounded-full flex items-center justify-center ring-4 ring-slate-900 ${i === level ? 'w-7 h-7 -mt-0.5' : 'w-6 h-6'}`}
                        style=${{ background: i === level ? x.color : i < level ? x.color + '80' : '#334155' }}>
                        ${i === level && html`<${Icon} name=${x.icon} className="w-3.5 h-3.5 text-slate-950" />`}</span>
                    <span className=${`text-[11px] sm:text-xs text-center leading-tight px-0.5 ${i === level ? 'font-extrabold' : 'text-slate-500'}`} style=${i === level ? { color: x.color } : null}>${standingName(i)}</span>
                </li>`)}
            </ol>
        </div>

        <div className="mt-6 pt-4 border-t border-slate-800">
            <p className="label text-slate-500 mb-2">${t('Your record')}</p>
            ${!data.history.length ? html`<p className="text-sm text-slate-400 flex items-center gap-2"><${Icon} name="sparkles" className="w-4 h-4 text-emerald-300" />${t('Nothing on your record. Keep it up!')}</p>`
            : html`<ul className="space-y-2">${data.history.map((h, i) => html`<li key=${i} className=${`flex gap-3 p-3 rounded-2xl border ${h.type !== 'warning' ? (h.state === 'active' ? 'border-rose-500/40 bg-rose-500/[0.07]' : 'border-slate-800 bg-slate-950/60') : 'border-amber-500/25 bg-amber-500/[0.05]'}`}>
                <${Icon} name=${h.type !== 'warning' ? 'ban' : 'triangle-alert'} className=${`w-4 h-4 mt-0.5 shrink-0 ${h.type !== 'warning' ? (h.state === 'active' ? 'text-rose-300' : 'text-slate-400') : 'text-amber-300'}`} />
                <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold text-white">${h.type === 'kick' ? t('Kicked from the Echo server') : h.type === 'ban'
                        ? `${h.duration === 'permanent' ? t('Permanent market ban') : h.duration === 'month' ? t('Market ban: one month') : h.duration === 'days3' ? t('Market ban: three days') : t('Market ban: one week')} · ${h.state === 'active' ? (h.ends_at ? t('until {date}', { date: fmtDate(h.ends_at) }) : t('active')) : h.state === 'lifted' ? t('lifted') : t('ended')}`
                        : h.theft ? t('Warning: plane theft') : t('Warning')}</p>
                    <p className="text-xs text-slate-300 mt-0.5 whitespace-pre-line break-words">${h.text}</p>
                    <p className="text-[11px] text-slate-500 mt-1">${fmtDate(h.at)}</p>
                </div>
            </li>`)}</ul>`}
            <p className="text-[11px] text-slate-500 mt-4">${t('Warnings stay on your record. If you think one is a mistake, contact a Market Admin on the Echo Discord server.')}</p>
        </div>`}
    <//>`;
}

// =========================================================================
//  Members only / market bans / Discord timeouts: shown instead of the market.
// =========================================================================
function MarketGate({ standing, account, onSignOut }) {
    const [standingOpen, setStandingOpen] = useState(false);
    const banned = standing.ban || standing.bannedRole;
    const ban = standing.ban;
    const timedOut = !banned && standing.inGuild && standing.timedOutUntil;
    const inactive = !banned && !timedOut && standing.inGuild && standing.resonant === false;
    // A timeout runs out on its own: reload when it ends (if that's within a day), so the market just opens.
    useEffect(() => {
        if (!timedOut) return;
        const ms = new Date(timedOut).getTime() - Date.now() + 5000;
        if (ms > 0 && ms < 864e5) { const id = setTimeout(() => window.location.reload(), ms); return () => clearTimeout(id); }
    }, [timedOut]);
    return html`<div className="min-h-screen flex items-center justify-center p-6">
        <div className="w-full max-w-md text-center">
            <div className=${`w-14 h-14 rounded-2xl mx-auto flex items-center justify-center border ${banned || timedOut ? 'bg-rose-500/10 border-rose-500/30 text-rose-300' : 'bg-slate-900 border-slate-800 text-slate-300'}`}>
                <${Icon} name=${banned ? 'ban' : timedOut ? 'timer' : inactive ? 'moon' : 'users-round'} className="w-6 h-6" /></div>
            ${inactive ? html`
                <h1 className="text-xl font-black text-white mt-5">${t('Echo Market is for active members')}</h1>
                <p className="text-sm text-slate-300 mt-2">${t("You don't have the Resonants role on the Echo Alliances Discord server right now. Members who have been inactive for a while lose it. Once you have it again, check again.")}</p>
                <p className="text-xs text-slate-400 mt-4">${t('Not sure how to get it back? Ask on the Echo Discord server.')}</p>`
            : timedOut ? html`
                <h1 className="text-xl font-black text-white mt-5">${t("You're timed out on the Echo Discord server")}</h1>
                <p className="text-sm text-slate-300 mt-2">${t('While a Discord timeout lasts, you cannot use Echo Market. You can use it again after {date}.', { date: fmtDate(timedOut) })}</p>
                <p className="text-xs text-slate-400 mt-4">${t('If you think this is a mistake, contact a moderator on the Echo Discord server.')}</p>`
            : banned ? html`
                <h1 className="text-xl font-black text-white mt-5">${t("You're banned from Echo Market")}</h1>
                <p className="text-sm text-slate-300 mt-2">${ban ? (ban.ends_at ? t('Until {date}.', { date: fmtDate(ban.ends_at) }) : t('This ban is permanent.')) : t('You have the Market Banned role on the Echo Discord server.')}</p>
                ${ban?.reason && html`<p className="text-sm text-slate-200 mt-3 p-3 rounded-2xl bg-slate-900 border border-slate-800 text-left"><b>${t('Reason:')}</b> ${ban.reason}</p>`}
                <p className="text-xs text-slate-400 mt-4">${t('If you think this is a mistake, contact a Market Admin on the Echo Discord server.')}</p>`
            : html`
                <h1 className="text-xl font-black text-white mt-5">${t('Echo Market is for Echo Alliances members')}</h1>
                <p className="text-sm text-slate-400 mt-2">${account?.display_name ? t("{name}, your Discord account isn't in the Echo Alliances Discord server. Join the server (or sign in with the Discord account that is in it), then check again.", { name: account.display_name }) : t("Your Discord account isn't in the Echo Alliances Discord server. Join the server (or sign in with the Discord account that is in it), then check again.")}</p>`}
            <div className="mt-7 flex flex-wrap justify-center gap-2">
                ${!banned && html`<${Button} icon="refresh-cw" onClick=${() => window.location.reload()}>${t('Check again')}<//>`}
                ${banned && html`<${Button} icon="shield-check" onClick=${() => setStandingOpen(true)}>${t('Account standing')}<//>`}
                <${Button} variant="secondary" icon="log-out" onClick=${onSignOut}>${t('Sign out')}<//>
            </div>
        </div>
        ${standingOpen && html`<${StandingModal} account=${account} onClose=${() => setStandingOpen(false)} />`}
        <${Toasts} />
    </div>`;
}

// what: the whole sentence, e.g. t('Sign in with Discord to see your orders.')
function SignInPrompt({ what }) {
    return html`<${EmptyState} icon="lock" title="Sign in to continue" text=${what}
        action=${html`<${Button} variant="discord" onClick=${signInWithDiscord}><${DiscordLogo} className="w-4 h-4" /> ${t('Sign in with Discord')}<//>`} />`;
}

// =========================================================================
await setLang(savedLang(), ['app'], false).catch(() => {});
ReactDOM.createRoot(document.getElementById('root')).render(isConfigured ? html`<${App} />` : html`<${NotConfigured} />`);
