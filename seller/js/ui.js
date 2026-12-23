// Shared UI helpers used by the buyer app (buyer/js/app.js) and the seller desk (seller/js/seller.js).
// Colours: components use Tailwind's slate (surfaces/text) and sky (accent) names; each app's HTML
// redefines those palettes (both: black/white/grey surfaces; accent purple for buyers, pink for sellers),
// so one set of classes serves both looks.
// Source of truth: shared/js/ui.js. Run "npm run sync" at the repo root after editing.
//
// We use React + htm (JSX-like tagged templates) straight from a CDN, so there is
// no build step: edit, push, Vercel deploys. Syntax cheat-sheet:
//   html`<div className="x" onClick=${fn}>${value}</div>`
//   html`<${Component} prop=${value} />`      (components need ${} around the name)
import { t, tj, tx, plural, currentLang, onLangChange, setLang, savedLang, hasSavedLang, languageMenu } from './i18n.js';
const { useState, useEffect, useMemo, useRef, useCallback } = React;
export { useState, useEffect, useMemo, useRef, useCallback };
export { t, tj, tx, plural, currentLang, setLang, savedLang, hasSavedLang };
export const html = htm.bind(React.createElement);

// ------------------------------------------------------------------ language
// Re-renders the component (use it in each app's root) whenever the language changes.
export function useLang() {
    const [l, setL] = useState(currentLang());
    useEffect(() => onLangChange(setL), []);
    return l;
}
// The language drop-down for the top bar (js/i18n.js; styles in css/lang-menu.css).
export function LanguageMenu({ packs = ['app'], up = false, className = '' }) {
    const ref = useRef(null);
    useEffect(() => {
        const el = languageMenu(packs, null, { up });
        ref.current?.replaceChildren(el);
        return () => el.dispose();
    }, []);
    return html`<span ref=${ref} className=${`inline-flex ${className}`}></span>`;
}

// ------------------------------------------------------------------ config
export const CONFIG = window.ECHO_CONFIG || {};
export const isConfigured = Boolean(CONFIG.SUPABASE_URL && CONFIG.SUPABASE_ANON_KEY);
export const sb = isConfigured
    ? supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'pkce' }
    })
    : null;

export function signInWithDiscord() {
    return sb.auth.signInWithOAuth({
        provider: 'discord',
        options: { redirectTo: window.location.origin + window.location.pathname + window.location.hash }
    });
}

// Calls our own Vercel API with the user's Supabase session token.
export async function api(path, payload) {
    const { data } = await sb.auth.getSession();
    const token = data?.session?.access_token;
    const res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(payload || {})
    });
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON error page */ }
    // Server messages are in English; tx() shows them in the chosen language when we have them.
    if (!res.ok || !json?.ok) throw new Error(json?.error ? tx(json.error) : t('Request failed (HTTP {status})', { status: res.status }));
    return json;
}

export function dbError(err) {
    if (!err) return t('Something went wrong.');
    if (err.code === '23505') return t('You already have an airline with that name.');
    if (err.code === '23514') return t('Airline names must be 2–60 characters, with no web addresses or invite links.');
    if (err.code === 'P0001') return tx(err.message);
    // Row level security refused the change: not an Echo server member, or market-banned.
    if (err.code === '42501') return t("You can't create or edit airlines right now: Echo Market is only for members of the Echo Alliances Discord server who aren't market-banned. Reload the page to see why.");
    return tx(err.message) || String(err);
}

// --------------------------------------------------------------- storage
// localStorage only holds per-device conveniences (cart, default airline).
// Anything important lives in Supabase.
export const store = {
    get(key, fallback) {
        try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
    },
    set(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode etc. */ }
    },
    remove(key) {
        try { localStorage.removeItem(key); } catch { /* ignore */ }
    }
};

// -------------------------------------------------------------- formatting
export const fmtUSD = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('en-US');
export function fmtUSDShort(n) {
    const v = Number(n) || 0;
    if (v >= 1e9) return '$' + (v / 1e9).toFixed(v % 1e9 === 0 ? 0 : 2) + 'B';
    if (v >= 1e6) return '$' + (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    return fmtUSD(v);
}
export const fmtDate = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
// 45m · 3h 12m · 2d 4h
export function fmtDuration(ms) {
    const m = Math.max(0, Math.floor((Number(ms) || 0) / 60000));
    if (m < 1) return '<1m';
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ${m % 60}m`;
    return `${Math.floor(h / 24)}d ${h % 24}h`;
}
export function timeAgo(iso) {
    const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 60) return t('just now');
    const m = Math.round(s / 60); if (m < 60) return t('{n} min ago', { n: m });
    const h = Math.round(m / 60); if (h < 24) return t('{n} h ago', { n: h });
    const d = Math.round(h / 24); if (d < 30) return t('{n} d ago', { n: d });
    return new Date(iso).toLocaleDateString();
}
// Local-time greeting (used on the buyer home page and the seller desk).
export function greetingFor(date) {
    const h = date.getHours();
    if (h < 5) return { text: t('Up late'), icon: 'moon' };
    if (h < 12) return { text: t('Good morning'), icon: 'sunrise' };
    if (h < 17) return { text: t('Good afternoon'), icon: 'sun' };
    return { text: t('Good evening'), icon: 'sunset' };
}
// The greeting with the person's name ("Good morning, Dave."): languages put the name in different places.
export const greetingLine = (g, name) => (name ? t('{greeting}, {name}.', { greeting: g.text, name }) : t('{greeting}.', { greeting: g.text }));

// ------------------------------------------------------------ order status
// Orders have a serial number (#1, #2, … in the order they were placed) and a code (ECH-1A2B3C4D).
// The buyer airlines an order may be delivered to (newer orders can list several, older ones have one).
export function orderAirlines(order) {
    const list = Array.isArray(order?.airlines) ? order.airlines.filter((a) => a && a.name) : [];
    return list.length ? list : [{ id: order?.airline_id, name: order?.airline_name, alliance: order?.alliance }];
}
export const airlineNames = (order) => orderAirlines(order).map((a) => a.name).join(', ');
export const orderAlliances = (order) => [...new Set(orderAirlines(order).map((a) => a.alliance).filter(Boolean))];
// Which of the buyer's airlines a seller in this alliance can deliver to.
export const deliverableTo = (order, alliance) => orderAirlines(order).filter((a) => a.alliance === alliance);
export const orderRef = (order) => (order?.serial ? `#${order.serial}` : order?.id || '');
export function OrderCode({ order, className = '' }) {
    return html`<span className=${`inline-flex items-baseline gap-1.5 font-mono text-xs whitespace-nowrap ${className}`}>
        ${order.serial && html`<b className="text-slate-100 font-bold">#${order.serial}</b>`}<span className="text-slate-500">${order.id}</span></span>`;
}
// label / short are getters, so they are always in the chosen language.
const status = (label, short, tone, icon) => ({ get label() { return t(label); }, get short() { return t(short); }, tone, icon });
export const STATUS = {
    PENDING:   status('Waiting for seller', 'Waiting', 'amber', 'hourglass'),
    CLAIMED:   status('Seller assigned', 'Taken', 'cyan', 'handshake'),
    PARTIAL:   status('Delivering', 'Delivering', 'violet', 'truck'),
    FULFILLED: status('Delivered', 'Delivered', 'emerald', 'circle-check'),
    CANCELLED: status('Cancelled', 'Cancelled', 'slate', 'circle-x'),
    DECLINED:  status('Declined', 'Declined', 'rose', 'ban'),
    // Not stored in the database: an open (PENDING) order with aircraft already delivered,
    // i.e. a seller passed on the rest. See displayStatus().
    HANDOFF:   status('Partly delivered · needs seller', 'Needs seller', 'amber', 'repeat')
};
// What an order counts against the 24h limit: its aircraft at 100% list price (see buyer/lib/pricing.js).
export function orderListValue(order) {
    const items = Array.isArray(order.items) ? order.items : [];
    return items.reduce((s, it) => {
        if (Number(it.listPriceUSD) > 0) return s + Number(it.listPriceUSD) * (Number(it.qty) || 0);
        const pct = Number(it.pricePercent) || 100;
        return s + Math.round((Number(it.totalUSD) || 0) * 100 / pct);
    }, 0);
}
export const displayStatus = (order) => (order.status === 'PENDING' && order.filled > 0 ? 'HANDOFF' : order.status);

// Order lines with per-type delivery (same rules as orderItems() in lib/server.js):
// each line has "filled" and "locked"; older orders only have a total, spread over the lines.
export function orderLines(order) {
    const items = Array.isArray(order.items) ? order.items : [];
    const hasPerLine = items.some((it) => typeof it.filled === 'number');
    let rest = hasPerLine ? 0 : Number(order.filled) || 0;
    return items.map((it) => {
        let filled = Number(it.filled);
        if (!hasPerLine) { filled = Math.min(it.qty, rest); rest -= filled; }
        filled = Math.max(0, Math.min(it.qty, Math.floor(filled) || 0));
        return { ...it, filled, locked: Math.max(0, Math.min(filled, Math.floor(Number(it.locked)) || 0)) };
    });
}
// Take over (same rules as lib/server.js): TAKEOVER_HOURS after an order was taken, other sellers can join it.
// Each seller records only what they listed in-game; deliveryShares() says who listed how many of each type.
export const TAKEOVER_HOURS = 12;
export const orderHelpers = (order) => (Array.isArray(order.helpers) ? order.helpers : []).filter((h) => h && h.seller_id);
export function deliveryShares(order) {
    const items = orderLines(order);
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
        role: 'helper', sellerId: h.seller_id, name: h.seller_name, airline: h.seller_airline_name, alliance: h.seller_alliance,
        items: counts(h.items), joinedAt: h.joined_at
    }));
    shares.forEach((sh) => { if (sh.items) sh.total = sh.items.reduce((a, b) => a + b, 0); });
    return shares;
}
// [{ model, n }] that one seller listed (empty when nothing yet).
export const shareLines = (order, share) => {
    const items = orderLines(order);
    return share.items ? share.items.map((n, i) => ({ model: items[i]?.model, n })).filter((x) => x.n > 0) : [];
};
// Hours left before other sellers may take over a taken order (0 = now).
export const takeoverIn = (order, now = Date.now()) =>
    Math.max(0, TAKEOVER_HOURS - (now - new Date(order.claimed_at || order.created_at).getTime()) / 36e5);

// "Listed by each seller": one row per seller with their own counts. Shown to the buyer (so they buy the
// right aircraft from the right seller in-game) and to sellers. Hidden while only one seller is involved.
export function SellerShares({ order, userId = null, compact = false }) {
    const shares = deliveryShares(order).filter((sh) => sh.role !== 'earlier' || sh.total > 0);
    if (shares.length < 2) return null;
    const label = { earlier: t('earlier seller'), seller: t('seller'), helper: t('also delivering') };
    return html`<div className=${`rounded-2xl border border-slate-800 bg-slate-950 ${compact ? 'p-2.5' : 'p-3'} space-y-2`}>
        <p className="label text-slate-500">${t('Listed by each seller')}</p>
        <ul className="space-y-2">
            ${shares.map((sh, i) => html`<li key=${i} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
                <span className="font-bold text-white">${sh.airline || sh.name}</span>
                <span className="text-xs text-slate-500">${sh.alliance ? `${sh.alliance} · ` : ''}${sh.name}${sh.sellerId && sh.sellerId === userId ? ` ${t('(you)')}` : ''} · ${label[sh.role]}</span>
                <span className="basis-full text-slate-200">${sh.items
                    ? (shareLines(order, sh).map((x) => `${x.n}× ${x.model}`).join(', ') || html`<span className="text-slate-500">${t('nothing listed yet')}</span>`)
                    : plural(sh.total, 'aircraft')}</span>
            </li>`)}
        </ul>
    </div>`;
}

export const ACTIVE_STATUSES = ['PENDING', 'CLAIMED', 'PARTIAL'];
export const CLOSED_STATUSES = ['CANCELLED', 'DECLINED'];

const TONES = {
    amber: 'bg-amber-500/10 text-amber-300 border-amber-500/30',
    cyan: 'bg-cyan-500/10 text-cyan-300 border-cyan-500/30',
    violet: 'bg-violet-500/10 text-violet-300 border-violet-500/30',
    emerald: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30',
    slate: 'bg-slate-500/10 text-slate-300 border-slate-500/30',
    rose: 'bg-rose-500/10 text-rose-300 border-rose-500/30'
};
export const toneClass = (tone) => TONES[tone] || TONES.slate;

export function StatusBadge({ status }) {
    const meta = STATUS[status] || STATUS.PENDING;
    return html`<span className=${`inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-bold ${toneClass(meta.tone)}`}>
        <${Icon} name=${meta.icon} className="w-3.5 h-3.5" />${meta.label}
    </span>`;
}

// Sent → Taken → Delivering → Delivered
export function OrderStepper({ order }) {
    const steps = [t('Sent'), t('Seller assigned'), t('Delivering'), t('Delivered')];
    const reached = { PENDING: order.filled > 0 ? 2 : 0, CLAIMED: 1, PARTIAL: 2, FULFILLED: 3 }[order.status];
    if (reached === undefined) return null;
    // Accent colour while in progress, green once everything is delivered.
    const done = order.status === 'FULFILLED';
    const on = done ? 'bg-emerald-400 border-emerald-400 text-slate-950' : 'bg-sky-400 border-sky-400 text-slate-950';
    const line = done ? 'bg-emerald-400' : 'bg-sky-400';
    return html`<ol className="flex items-center gap-1 text-[10px] sm:text-[11px] font-semibold">
        ${steps.map((s, i) => html`
            <li key=${s} className="flex items-center gap-1 flex-1 min-w-0">
                <span className=${`w-5 h-5 shrink-0 rounded-full flex items-center justify-center border ${i <= reached ? on : 'border-slate-700 text-slate-500'}`}>
                    ${i < reached || order.status === 'FULFILLED' ? html`<${Icon} name="check" className="w-3 h-3" />` : i + 1}
                </span>
                <span className=${`truncate ${i <= reached ? 'text-slate-200' : 'text-slate-500'}`}>${s}</span>
                ${i < steps.length - 1 && html`<span className=${`h-px flex-1 min-w-2 ${i < reached ? line : 'bg-slate-700'}`}></span>`}
            </li>`)}
    </ol>`;
}

// One small delivery bar per aircraft type (only useful when an order has 2+ types).
export function ItemProgress({ order, compact = false }) {
    const lines = orderLines(order);
    if (lines.length < 2) return null;
    return html`<ul className=${compact ? 'space-y-1.5' : 'space-y-2.5'}>
        ${lines.map((it, i) => html`<li key=${i}>
            <div className="flex justify-between gap-3 text-xs mb-1">
                <span className="text-slate-300 truncate">${it.model}</span>
                <span className=${`shrink-0 font-bold tabular-nums ${it.filled >= it.qty ? 'text-emerald-300' : 'text-slate-300'}`}>${it.filled}/${it.qty}</span>
            </div>
            <${ProgressBar} value=${it.filled} max=${it.qty} />
        </li>`)}
    </ul>`;
}

// usage: a limit being used up (accent until 75%, then yellow, orange from 90%, red when full),
// instead of progress towards a goal (accent, green when done).
export function ProgressBar({ value, max, usage = false }) {
    const pct = max ? Math.round((value / max) * 100) : 0;
    const full = max > 0 && value >= max;   // exact, so 199 of 200 (rounds to 100%) still shows as in progress
    const fill = usage
        ? (full ? 'bg-red-500' : pct >= 90 ? 'bg-orange-500' : pct >= 75 ? 'bg-yellow-400' : 'bg-sky-400')
        : (full ? 'bg-emerald-400' : 'bg-sky-400');
    return html`<div className="h-2 rounded-full bg-slate-800 overflow-hidden">
        <div className=${`h-full rounded-full transition-all ${fill}`} style=${{ width: Math.min(100, pct) + '%' }}></div>
    </div>`;
}

// ------------------------------------------------------------------- icons
const pascal = (name) => name.replace(/(^|-)(\w)/g, (_, __, c) => c.toUpperCase());
export function Icon({ name, className = 'w-4 h-4' }) {
    const ref = useRef(null);
    useEffect(() => {
        const el = ref.current;
        const node = window.lucide?.icons?.[pascal(name)];
        if (!el || !node) return;
        const svg = lucide.createElement(node);
        svg.setAttribute('class', className);
        svg.setAttribute('aria-hidden', 'true');
        el.replaceChildren(svg);
    }, [name, className]);
    return html`<span ref=${ref} className="inline-flex shrink-0 items-center justify-center"></span>`;
}

// ------------------------------------------------------------------ toasts
const toastListeners = new Set();
let toastId = 0;
export function toast(message, kind = 'info') {
    const item = { id: ++toastId, message: tx(message), kind };
    toastListeners.forEach((fn) => fn(item));
}
export function Toasts() {
    const [items, setItems] = useState([]);
    useEffect(() => {
        const add = (item) => {
            setItems((list) => [...list, item]);
            setTimeout(() => setItems((list) => list.filter((x) => x.id !== item.id)), item.kind === 'error' ? 7000 : 4500);
        };
        toastListeners.add(add);
        return () => toastListeners.delete(add);
    }, []);
    const style = {
        info: 'border-slate-700 bg-slate-900',
        success: 'border-emerald-500/40 bg-emerald-950',
        error: 'border-rose-500/40 bg-rose-950'
    };
    const icon = { info: 'info', success: 'circle-check', error: 'circle-alert' };
    return html`<div className="fixed z-[80] bottom-24 lg:bottom-6 right-4 left-4 md:left-auto md:w-96 space-y-2 pointer-events-none" aria-live="polite">
        ${items.map((it) => html`<div key=${it.id} className=${`pointer-events-auto flex gap-3 items-start p-3.5 rounded-2xl border shadow-2xl animate-pop ${style[it.kind]}`}>
            <${Icon} name=${icon[it.kind]} className="w-5 h-5 mt-0.5" />
            <p className="text-sm font-medium leading-snug">${it.message}</p>
        </div>`)}
    </div>`;
}

// ------------------------------------------------------------------- modal
export function Modal({ open, onClose, title, subtitle, children, footer, size = 'md' }) {
    useEffect(() => {
        if (!open) return;
        const onKey = (e) => { if (e.key === 'Escape') onClose?.(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [open, onClose]);
    if (!open) return null;
    const width = { sm: 'md:max-w-md', md: 'md:max-w-lg', lg: 'md:max-w-2xl' }[size];
    // Rendered at the end of <body> (a portal), so a pop-up opened from inside a card is never trapped by the
    // card's blur (which would otherwise make "fixed" mean "fixed to the card").
    return ReactDOM.createPortal(html`<div className="fixed inset-0 z-[60] flex items-end md:items-center justify-center">
        <div className="absolute inset-0 bg-black/70 backdrop-blur-sm animate-fade" onClick=${onClose}></div>
        <div role="dialog" aria-modal="true" className=${`relative w-full ${width} max-h-[92vh] flex flex-col bg-slate-900 border border-slate-800 rounded-t-3xl md:rounded-3xl shadow-2xl animate-pop`}>
            <div className="flex items-start justify-between gap-4 p-4 md:p-5 border-b border-slate-800">
                <div className="min-w-0">
                    <h2 className="text-lg font-extrabold text-white">${tx(title)}</h2>
                    ${subtitle && html`<p className="text-xs text-slate-400 mt-0.5">${tx(subtitle)}</p>`}
                </div>
                <button onClick=${onClose} className="p-2 -m-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800" aria-label=${t('Close')}>
                    <${Icon} name="x" className="w-5 h-5" />
                </button>
            </div>
            <div className="p-4 md:p-5 overflow-y-auto">${children}</div>
            ${footer && html`<div className="p-3 md:p-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-slate-800 flex flex-wrap justify-end gap-2">${footer}</div>`}
        </div>
    </div>`, document.body);
}

// Promise-based confirm / text prompt (replaces window.confirm / prompt).
let dialogSetter = null;
export function ask({ title, message, confirmLabel = 'Confirm', danger = false, input = null }) {
    return new Promise((resolve) => dialogSetter?.({ title, message, confirmLabel, danger, input, resolve }));
}
export function DialogHost() {
    const [d, setD] = useState(null);
    const [text, setText] = useState('');
    useEffect(() => { dialogSetter = (v) => { setText(''); setD(v); }; return () => { dialogSetter = null; }; }, []);
    if (!d) return null;
    const close = (value) => { d.resolve(value); setD(null); };
    const needsText = d.input?.required && !text.trim();
    return html`<${Modal} open=${true} onClose=${() => close(false)} title=${d.title} size="sm"
        footer=${html`
            <${Button} variant="ghost" onClick=${() => close(false)}>${t('Back')}<//>
            <${Button} variant=${d.danger ? 'danger' : 'primary'} disabled=${needsText}
                onClick=${() => close(d.input ? text.trim() : true)}>${tx(d.confirmLabel)}<//>`}>
        <p className="text-sm text-slate-300 leading-relaxed whitespace-pre-line">${tx(d.message)}</p>
        ${d.input && html`<textarea autoFocus value=${text} onChange=${(e) => setText(e.target.value)} rows="3"
            placeholder=${tx(d.input.placeholder || '')} className="mt-4 w-full input"></textarea>`}
    <//>`;
}

// ----------------------------------------------------------------- buttons
export function Button({ variant = 'primary', size = 'md', icon, busy, className = '', children, ...props }) {
    const variants = {
        primary: 'bg-white text-slate-950 hover:bg-slate-200',
        accent: 'bg-sky-500 text-[#fff] hover:bg-sky-400',
        white: 'bg-white text-slate-950 hover:bg-slate-200',
        secondary: 'bg-slate-800 text-slate-100 border border-slate-700 hover:bg-slate-700',
        ghost: 'text-slate-300 hover:text-white hover:bg-slate-800',
        danger: 'bg-rose-500 text-[#fff] hover:bg-rose-400',
        discord: 'bg-[#5865F2] text-[#fff] hover:bg-[#4752C4]'
    };
    const sizes = { sm: 'px-3 py-1.5 text-xs', md: 'px-4 py-2.5 text-sm', lg: 'px-6 py-3.5 text-sm' };
    return html`<button ...${props} disabled=${props.disabled || busy}
        className=${`inline-flex items-center justify-center gap-2 rounded-full font-bold transition-all active:scale-[0.97] disabled:opacity-40 disabled:pointer-events-none ${variants[variant]} ${sizes[size]} ${className}`}>
        ${busy ? html`<${Spinner} />` : icon && html`<${Icon} name=${icon} className="w-4 h-4" />`}
        ${children}
    </button>`;
}

export function DiscordLogo({ className = 'w-5 h-5' }) {
    return html`<svg className=${className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"/></svg>`;
}

// The Echo loading screen: the small Echo wing with the division colours swiping through it
// (css/echo-loader.css). Use it wherever a page or panel is waiting for data; Spinner is the winglet for busy buttons.
//   <${EchoLoader} full />                 whole screen (first load, signing in)
//   <${EchoLoader} className="py-16" />    inside a page or card;  size="sm" for small spots
export function EchoLoader({ label = 'Loading', full = false, size = '', className = '' }) {
    return html`<div role="status" aria-live="polite"
        className=${full ? 'echo-loading-screen' : `flex flex-col items-center justify-center gap-3 ${className}`}>
        <span className=${`echo-loader ${size ? 'echo-loader-' + size : ''}`} aria-hidden="true"></span>
        ${label && html`<span className="echo-loader-text">${tx(label)}…</span>`}
    </div>`;
}

// Busy buttons: a tiny Echo winglet with the division colours swiping through it, on a small dark chip so it
// reads on every button colour (white, purple, red…). width: the winglet's width in px.
export function Spinner({ width = 15 }) {
    return html`<span className="inline-flex items-center justify-center shrink-0 rounded-md bg-slate-950/85 px-[3px] py-[3px]" role="status" aria-label=${t('Working')}>
        <span className="echo-loader" style=${{ width: `${width}px` }} aria-hidden="true"></span>
    </span>`;
}

export function Avatar({ account, size = 'w-8 h-8' }) {
    const name = account?.display_name || account?.discord_username || '?';
    return account?.avatar_url
        ? html`<img src=${account.avatar_url} alt="" className=${`${size} rounded-full object-cover bg-slate-800`} referrerPolicy="no-referrer" />`
        : html`<span className=${`${size} rounded-full bg-slate-700 flex items-center justify-center text-xs font-bold`}>${name[0]?.toUpperCase()}</span>`;
}

export function EmptyState({ icon, title, text, action }) {
    return html`<div className="text-center py-14 px-6 border border-dashed border-slate-800 rounded-3xl">
        <div className="w-14 h-14 mx-auto rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-center mb-4">
            <${Icon} name=${icon} className="w-6 h-6 text-slate-400" />
        </div>
        <h3 className="font-extrabold text-white">${tx(title)}</h3>
        ${text && html`<p className="text-sm text-slate-400 mt-1 max-w-sm mx-auto">${tx(text)}</p>`}
        ${action && html`<div className="mt-5">${action}</div>`}
    </div>`;
}

export function NotConfigured() {
    return html`<div className="min-h-screen flex items-center justify-center p-6">
        <div className="max-w-md text-center space-y-3">
            <${Icon} name="plug-zap" className="w-10 h-10 mx-auto text-amber-300" />
            <h1 className="text-xl font-extrabold">Echo Market isn't connected yet</h1>
            <p className="text-sm text-slate-400">The server is missing its Supabase settings
                (<code>SUPABASE_URL</code> and <code>SUPABASE_PUBLISHABLE_KEY</code> in this Vercel project → Settings → Environment Variables).
                Add them and redeploy. <a href="/api/health" className="underline">Open the setup checklist</a> to see what is missing.</p>
        </div>
    </div>`;
}

// Browser notification while a tab is open but in the background. Uses the service worker when
// the page has one (required on Android); "tag" makes a repeat of the same alert replace the old one.
export async function notifyBrowser(title, body, tag) {
    try {
        if (!('Notification' in window) || Notification.permission !== 'granted' || document.visibilityState === 'visible') return;
        const reg = await navigator.serviceWorker?.getRegistration?.();
        if (reg) await reg.showNotification(title, { body, icon: 'echo_logo.png', tag });
        else new Notification(title, { body, icon: 'echo_logo.png', tag });
    } catch { /* some browsers throw */ }
}

// ------------------------------------------------------------ push alerts
// Phone / browser alerts that arrive even when the site is closed (buyer site only).
export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
// iPhones only allow alerts for sites added to the Home Screen.
export const needsHomeScreen = () => /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.matchMedia('(display-mode: standalone)').matches;

function base64ToBytes(b64) {
    const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
export async function pushSubscription() {
    if (!pushSupported()) return null;
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? reg.pushManager.getSubscription() : null;
}
// Asks permission, subscribes this device and saves it on the server. Throws a readable error.
export async function enablePush() {
    if (!pushSupported()) throw new Error(needsHomeScreen()
        ? t('On iPhone, first add Echo Market to your Home Screen (Share → Add to Home Screen), then open it from there.')
        : t("This browser doesn't support alerts."));
    if (!CONFIG.VAPID_PUBLIC_KEY) throw new Error(t('Phone alerts are not set up on this site yet.'));
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error(t('Alerts are blocked. Allow notifications for this site in your browser settings, then try again.'));
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) ||
        (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64ToBytes(CONFIG.VAPID_PUBLIC_KEY) }));
    await api('/api/push', { action: 'subscribe', subscription: sub.toJSON() });
    return sub;
}
export async function disablePush() {
    const sub = await pushSubscription();
    if (!sub) return;
    await api('/api/push', { action: 'unsubscribe', endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe();
}

// =========================================================================
//  First-time walkthrough (buyer site and seller desk)
// =========================================================================
// The visible element for a tour anchor (desktop top bar or phone bottom bar).
function tourTarget(key) {
    if (!key) return null;
    return [...document.querySelectorAll(`[data-tour="${key}"]`)].find((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
    }) || null;
}

// A short first-time walkthrough that spotlights real buttons (elements with data-tour="<target>").
// steps: [{ target, icon, title(name), text }]. onDone(true) after the last step, onDone(false) when skipped.
// The first card also holds the language menu: it is the first thing a newcomer sees.
export function GuidedTour({ steps, name, onDone, finishLabel = 'Done', finishIcon = 'check', label = 'Tour' }) {
    const [i, setI] = useState(0);
    const [rect, setRect] = useState(null);
    const step = steps[i];
    const last = i === steps.length - 1;

    useEffect(() => {
        const measure = () => {
            const el = tourTarget(step.target);
            setRect(el ? el.getBoundingClientRect() : null);
        };
        measure();
        // Re-measure on resize, rotation and layout changes (the target moves between top and bottom bars).
        const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
        ro?.observe(document.documentElement);
        window.addEventListener('resize', measure);
        window.addEventListener('scroll', measure, true);
        return () => { ro?.disconnect(); window.removeEventListener('resize', measure); window.removeEventListener('scroll', measure, true); };
    }, [i]);
    useEffect(() => {
        const onKey = (e) => {
            if (e.key === 'Escape') onDone(false);
            if (e.key === 'ArrowRight' && !last) setI(i + 1);
            if (e.key === 'ArrowLeft' && i > 0) setI(i - 1);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [i]);

    // Card goes below the target, or above it when the target is near the bottom (phone nav bar).
    const pad = 8, vw = window.innerWidth, vh = window.innerHeight, cardW = Math.min(340, vw - 32);
    let cardStyle = { width: cardW + 'px' };
    if (rect) {
        const left = Math.max(16, Math.min(vw - cardW - 16, rect.left + rect.width / 2 - cardW / 2));
        cardStyle = rect.top > vh / 2
            ? { ...cardStyle, left: left + 'px', bottom: (vh - rect.top + pad + 10) + 'px' }
            : { ...cardStyle, left: left + 'px', top: (rect.bottom + pad + 10) + 'px' };
    }

    return html`<div className="fixed inset-0 z-[70]" role="dialog" aria-modal="true" aria-label=${tx(label)}>
        ${rect ? html`<div className="absolute rounded-2xl ring-2 ring-sky-300 transition-all duration-300 pointer-events-none"
            style=${{ left: rect.left - pad + 'px', top: rect.top - pad + 'px', width: rect.width + pad * 2 + 'px', height: rect.height + pad * 2 + 'px',
                boxShadow: '0 0 0 9999px rgba(3, 6, 20, 0.72)' }}></div>`
            : html`<div className="absolute inset-0 bg-[rgba(3,6,20,0.72)]"></div>`}
        <div className=${`absolute card !bg-slate-900 p-5 shadow-2xl animate-pop ${rect ? '' : 'left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2'}`} style=${cardStyle}>
            <div className="flex items-start gap-3">
                <span className="w-10 h-10 shrink-0 rounded-xl bg-sky-400/15 text-sky-300 flex items-center justify-center"><${Icon} name=${step.icon} className="w-5 h-5" /></span>
                <div className="min-w-0">
                    <h2 className="font-extrabold text-white leading-snug">${step.title(name)}</h2>
                    <p className="text-sm text-slate-300 mt-1 leading-relaxed">${tx(step.text)}</p>
                </div>
            </div>
            <div className="flex items-center gap-2 mt-4">
                <div className="flex gap-1 mr-auto" aria-label=${t('Step {n} of {total}', { n: i + 1, total: steps.length })}>
                    ${steps.map((_, j) => html`<span key=${j} className=${`h-1.5 rounded-full transition-all ${j === i ? 'w-5 bg-sky-400' : 'w-1.5 bg-slate-700'}`}></span>`)}
                </div>
                ${i === 0 && html`<${LanguageMenu} />`}
                ${!last && html`<${Button} variant="ghost" size="sm" onClick=${() => onDone(false)}>${t('Skip')}<//>`}
                ${i > 0 && html`<${Button} variant="secondary" size="sm" onClick=${() => setI(i - 1)}>${t('Back')}<//>`}
                ${last
                    ? html`<${Button} size="sm" icon=${finishIcon} onClick=${() => onDone(true)}>${tx(finishLabel)}<//>`
                    : html`<${Button} size="sm" onClick=${() => setI(i + 1)}>${i === 0 ? t('Show me') : t('Next')}<//>`}
            </div>
        </div>
    </div>`;
}
