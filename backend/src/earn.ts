import type { AlertsConfig, EarnEvent, EarnHolding, EarnInterest, EarnProduct, EarnProductView, EarnResponse, EarnTier, ExchangeType } from './types.js';
import type { BaseConnector } from './connectors/base.js';
import { dbAll, dbRun, metaGet, metaSet } from './db.js';
import { alertsWebhook } from './alerts.js';

// Stablecoin earn: interest history (per accrual day), current holdings with their effective APR,
// and a watch on each venue's stablecoin product list (new products, APR / bonus-band / status
// changes) → earn_events + Discord. Products are compared against the values at their last event
// (not the last scan), so a floating rate drifting slowly still shows up once it has moved enough.

const DAY_MS = 86_400_000;
const INTEREST_INTERVAL_MS = 60 * 60_000;
const PRODUCTS_INTERVAL_MS = 30 * 60_000;
/** First interest read goes this far back (venues keep 1–3 months); later reads roll over a week */
const FIRST_DAYS = 90;
const ROLLING_DAYS = 7;
/** A product missing from this many consecutive scans counts as removed */
const REMOVED_AFTER = 3;
/** Fixed rates: any move of at least this much counts (0.05 pt) */
const FIXED_EPS = 0.0005;

interface ProductState {
  p: EarnProduct;
  firstSeen: number;
  lastSeen: number;
  lastChange: number | null;
  base: { apr: number | null; tiers: string; extra: string; available: boolean };
  missing: number;
  removed: boolean;
}

interface AccountStatus {
  accountId: string; exchange: ExchangeType; label: string;
  interestSyncedAt: number | null; productsSyncedAt: number | null; error: string | null;
}

let alertsOn = true;
let floatThreshold = 0.01;
const products = new Map<string, ProductState>();
const holdings = new Map<string, EarnHolding[]>();
const status = new Map<string, AccountStatus>();
const running = new Set<string>();

const pctText = (v: number | null | undefined) => (v == null ? '—' : `${(v * 100).toFixed(2)}%`);
const amt = (n: number | null) => (n == null ? '∞' : n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(2)}K` : `${+n.toFixed(2)}`);
export const tiersText = (tiers: EarnTier[], additive: boolean): string =>
  tiers.map((t) => `${amt(t.min)}–${amt(t.max)}: ${additive ? '+' : ''}${pctText(t.apr)}`).join(', ');
const tiersSig = (p: EarnProduct) => (p.tiers.length ? `${p.tiersAdditive ? '+' : '='}${tiersText(p.tiers, p.tiersAdditive)}` : '');

export function earnInit(cfg: AlertsConfig | undefined): void {
  alertsOn = cfg?.earnAlerts !== false;
  const pts = Number(cfg?.earnAprChangePts);
  floatThreshold = Number.isFinite(pts) && pts > 0 ? pts / 100 : 0.01;
  for (const r of dbAll<{ key: string; data: string }>('SELECT key, data FROM earn_products')) {
    try { products.set(r.key, JSON.parse(r.data)); } catch { /* skip a corrupt row */ }
  }
  console.log(`[earn] ${products.size} known product(s); Discord earn alerts ${alertsOn ? 'on' : 'off (alerts.earnAlerts)'}, floating APR threshold ${(floatThreshold * 100).toFixed(2)} pt`);
}

function statusOf(c: { id: string; exchange: ExchangeType; label: string }): AccountStatus {
  let s = status.get(c.id);
  if (!s) {
    s = { accountId: c.id, exchange: c.exchange, label: c.label, interestSyncedAt: null, productsSyncedAt: null, error: null };
    status.set(c.id, s);
  }
  return s;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err)).substring(0, 300);

// --- interest -------------------------------------------------------------------------------------

async function syncInterest(connector: BaseConnector, acct: { id: string; exchange: ExchangeType; label: string }): Promise<void> {
  const key = `interest:${acct.id}`;
  if (running.has(key)) return;
  running.add(key);
  const st = statusOf(acct);
  try {
    const now = Date.now();
    const coverKey = `earn:cover:${acct.id}`;
    const first = metaGet(coverKey) == null;
    const since = now - (first ? FIRST_DAYS : ROLLING_DAYS) * DAY_MS;
    const list = await connector.fetchEarnInterest(since, now);
    if (list == null) { status.delete(acct.id); return; }
    for (const r of list) earnInterestUpsert(r);
    if (first) {
      metaSet(coverKey, String(since));
      console.log(`[earn] ${acct.id}: ${list.length} interest record(s) read ${FIRST_DAYS} d back`);
    }
    st.interestSyncedAt = now;
    if (st.error?.startsWith('interest')) st.error = null;
  } catch (err) {
    const msg = `interest: ${errText(err)}`;
    if (st.error !== msg) console.error(`[earn] ${acct.id}: ${msg}`);
    st.error = msg;
  } finally {
    running.delete(key);
  }
}

export function earnInterestUpsert(r: EarnInterest): void {
  dbRun('INSERT OR REPLACE INTO earn_interest (id, account, day, data) VALUES (?, ?, ?, ?)', r.id, r.accountId, r.day, JSON.stringify(r));
}

// --- products + holdings --------------------------------------------------------------------------

async function scanProducts(connector: BaseConnector, acct: { id: string; exchange: ExchangeType; label: string }): Promise<void> {
  const key = `products:${acct.id}`;
  if (running.has(key)) return;
  running.add(key);
  const st = statusOf(acct);
  try {
    const res = await connector.fetchEarn();
    if (res == null) { status.delete(acct.id); return; }
    holdings.set(acct.id, res.holdings);
    const day = new Date().toISOString().slice(0, 10);
    dbRun('INSERT OR REPLACE INTO earn_balance (day, account, amount) VALUES (?, ?, ?)', day, acct.id,
      res.holdings.reduce((s, h) => s + h.amount, 0));
    const events = diffProducts(acct.exchange, res.products);
    st.productsSyncedAt = Date.now();
    if (st.error?.startsWith('products')) st.error = null;
    if (events.length) {
      console.log(`[earn] ${acct.exchange}: ${events.length} product change(s)`);
      void notify(acct.exchange, events);
    }
  } catch (err) {
    const msg = `products: ${errText(err)}`;
    if (st.error !== msg) console.error(`[earn] ${acct.id}: ${msg}`);
    st.error = msg;
  } finally {
    running.delete(key);
  }
}

const isHeld = (key: string) => [...holdings.values()].some((l) => l.some((h) => h.productKey === key));

function saveProduct(s: ProductState): void {
  dbRun('INSERT OR REPLACE INTO earn_products (key, data) VALUES (?, ?)', s.p.key, JSON.stringify(s));
}

function addEvent(e: Omit<EarnEvent, 'id'>): EarnEvent {
  const id = dbRun('INSERT INTO earn_events (t, data) VALUES (?, ?)', e.time, JSON.stringify(e)) ?? 0;
  return { ...e, id };
}

/** Compare a venue's fresh product list with the stored state; returns the new events */
export function diffProducts(exchange: ExchangeType, list: EarnProduct[]): EarnEvent[] {
  const now = Date.now();
  const baselineKey = `earn:baseline:${exchange}`;
  const baseline = metaGet(baselineKey) != null;
  // An empty list is a failed / partial scan, not every product delisted at once
  if (!list.length) return [];
  const events: EarnEvent[] = [];
  const ev = (p: EarnProduct, kind: EarnEvent['kind'], before?: string, after?: string) => {
    if (baseline) events.push(addEvent({ time: now, kind, key: p.key, exchange, asset: p.asset, type: p.type, name: p.name, before, after, held: isHeld(p.key) }));
  };
  const seen = new Set<string>();
  for (const p of list) {
    if (seen.has(p.key)) continue;
    seen.add(p.key);
    const cur = { apr: p.apr, tiers: tiersSig(p), extra: p.extra ?? '', available: p.available };
    const s = products.get(p.key);
    if (!s || s.removed) {
      const next: ProductState = { p, firstSeen: s?.firstSeen ?? now, lastSeen: now, lastChange: baseline ? now : null, base: cur, missing: 0, removed: false };
      products.set(p.key, next);
      saveProduct(next);
      ev(p, 'new', s ? 'relisted' : undefined, [pctText(p.apr), p.tiers.length ? tiersText(p.tiers, p.tiersAdditive) : '', p.extra ?? ''].filter(Boolean).join(' · '));
      continue;
    }
    const b = s.base;
    let changed = false;
    if (b.available !== cur.available) {
      ev(p, 'status', b.available ? 'available' : 'unavailable', cur.available ? 'available' : 'unavailable');
      b.available = cur.available; changed = true;
    }
    const aprMove = b.apr == null || cur.apr == null ? (b.apr !== cur.apr ? Infinity : 0) : Math.abs(cur.apr - b.apr);
    if (aprMove >= (p.aprFloating ? floatThreshold : FIXED_EPS)) {
      ev(p, 'apr', pctText(b.apr), pctText(cur.apr));
      b.apr = cur.apr; changed = true;
    }
    if (b.tiers !== cur.tiers) {
      ev(p, 'tiers', b.tiers || '—', cur.tiers || '—');
      b.tiers = cur.tiers; changed = true;
    }
    if (b.extra !== cur.extra) {
      ev(p, 'extra', b.extra || '—', cur.extra || '—');
      b.extra = cur.extra; changed = true;
    }
    s.p = p;
    s.lastSeen = now;
    s.missing = 0;
    if (changed && baseline) s.lastChange = now;
    saveProduct(s);
  }
  for (const s of products.values()) {
    if (s.p.exchange !== exchange || seen.has(s.p.key) || s.removed) continue;
    s.missing += 1;
    if (s.missing >= REMOVED_AFTER) {
      s.removed = true;
      if (baseline) s.lastChange = now;
      ev(s.p, 'removed', pctText(s.p.apr), undefined);
    }
    saveProduct(s);
  }
  if (!baseline) {
    metaSet(baselineKey, String(now));
    console.log(`[earn] ${exchange}: product baseline recorded (${seen.size} stablecoin product(s))`);
  }
  return events;
}

const EXCHANGE_NAMES: Record<string, string> = { binance: 'Binance', okx: 'OKX', bybit: 'Bybit', bitget: 'Bitget', hyperliquid: 'Hyperliquid', ibkr: 'IBKR', mt5: 'MT5' };
const TYPE_ZH: Record<EarnProduct['type'], string> = { flexible: '活期', locked: '定期', onchain: '链上' };

function eventLine(e: EarnEvent): string {
  const s = products.get(e.key);
  const what = `**${e.asset}** ${TYPE_ZH[e.type]}${s?.p.termDays ? ` ${s.p.termDays}天` : ''}${e.name ? ` · ${e.name}` : ''}${s?.p.tag ? ` · ${s.p.tag}` : ''}${e.held ? ' · 🟢持有' : ''}`;
  switch (e.kind) {
    case 'new': return `🆕 ${what} ${e.before === 'relisted' ? '重新上架' : '新上架'}：${e.after}`;
    case 'removed': return `🗑️ ${what} 已下架（原 ${e.before}）`;
    case 'apr': return `📈 ${what} 基础年化 ${e.before} → ${e.after}`;
    case 'tiers': return `🎚️ ${what} 阶梯/加息 ${e.before} → ${e.after}`;
    case 'extra': return `🎁 ${what} 额外奖励 ${e.before} → ${e.after}`;
    case 'status': return `${e.after === 'available' ? '✅' : '⛔'} ${what} ${e.after === 'available' ? '可申购' : '暂停申购 / 售罄'}`;
  }
}

async function notify(exchange: ExchangeType, events: EarnEvent[]): Promise<void> {
  const webhook = alertsWebhook();
  if (!alertsOn || !webhook) return;
  // Removal of a product you don't hold is page-only
  const list = events.filter((e) => e.kind !== 'removed' || e.held);
  if (!list.length) return;
  const lines = list.map(eventLine);
  const shown: string[] = [];
  let len = 0;
  for (const l of lines) {
    if (len + l.length > 3600) break;
    shown.push(l);
    len += l.length + 1;
  }
  if (shown.length < lines.length) shown.push(`…另有 ${lines.length - shown.length} 条，见理财页`);
  try {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowed_mentions: { parse: [] },
        embeds: [{ title: `💰 稳定币理财变动 · ${EXCHANGE_NAMES[exchange] ?? exchange}`, description: shown.join('\n'), color: list.some((e) => e.held) ? 0xf59e0b : 0x3b82f6, timestamp: new Date().toISOString() }],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) console.error(`[earn] Discord webhook ${res.status}`);
  } catch (err) {
    console.error(`[earn] Discord webhook failed: ${errText(err)}`);
  }
}

// --- scheduling -----------------------------------------------------------------------------------

export function startEarn(accounts: Array<{ connector: BaseConnector; id: string; exchange: ExchangeType; label: string }>): void {
  accounts.forEach((a, i) => {
    // After the first balance polls (Bitget detects its account mode there)
    setTimeout(() => {
      void scanProducts(a.connector, a);
      setInterval(() => void scanProducts(a.connector, a), PRODUCTS_INTERVAL_MS);
    }, 30_000 + i * 4_000);
    setTimeout(() => {
      void syncInterest(a.connector, a);
      setInterval(() => void syncInterest(a.connector, a), INTEREST_INTERVAL_MS);
    }, 60_000 + i * 6_000);
  });
}

// --- read side ------------------------------------------------------------------------------------

export function earnGet(days = 365): EarnResponse {
  const from = new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
  const rows = dbAll<{ data: string }>('SELECT data FROM earn_interest WHERE day >= ?', from);
  const agg = new Map<string, EarnResponse['daily'][number]>();
  for (const { data } of rows) {
    const r = JSON.parse(data) as EarnInterest;
    const k = `${r.day}|${r.accountId}|${r.asset}`;
    const a = agg.get(k);
    if (a) a.amount += r.amount;
    else agg.set(k, { day: r.day, accountId: r.accountId, exchange: r.exchange, asset: r.asset, amount: r.amount });
  }
  const balances = dbAll<{ day: string; account: string; amount: number }>('SELECT day, account, amount FROM earn_balance WHERE day >= ? ORDER BY day', from)
    .map((b) => ({ day: b.day, accountId: b.account, amount: Number(b.amount) }));
  const cutoff = Date.now() - 14 * DAY_MS;
  const views: EarnProductView[] = [...products.values()]
    .filter((s) => !s.removed || (s.lastChange ?? s.lastSeen) > cutoff)
    .map((s) => ({ ...s.p, firstSeen: s.firstSeen, lastChange: s.lastChange, held: isHeld(s.p.key), removed: s.removed }));
  const events = dbAll<{ id: number; data: string }>('SELECT id, data FROM earn_events ORDER BY id DESC LIMIT 300')
    .map((r) => ({ ...(JSON.parse(r.data) as Omit<EarnEvent, 'id'>), id: Number(r.id) }));
  const iso = (t: number | null) => (t ? new Date(t).toISOString() : null);
  return {
    asOf: new Date().toISOString(),
    holdings: [...holdings.values()].flat(),
    daily: [...agg.values()].sort((a, b) => a.day.localeCompare(b.day)),
    balances,
    products: views,
    events,
    accounts: [...status.values()].map((s) => ({ ...s, interestSyncedAt: iso(s.interestSyncedAt), productsSyncedAt: iso(s.productsSyncedAt) })),
  };
}
