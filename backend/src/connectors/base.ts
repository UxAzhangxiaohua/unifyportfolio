import type { AccountConfig, AccountSnapshot, ClosedTrade, EarnHolding, EarnInterest, EarnProduct, EarnTier, FundFlow, Position, TradeCategory } from '../types.js';

/** Warning text marking data served from sticky()'s cache (scheduler.ts checks for it) */
export const STALE_MARKER = ': using data from ';

/** How long a failed sub-request may be served from its last good result */
const STICKY_MAX_AGE_MS = 15 * 60_000;

export abstract class BaseConnector {
  constructor(protected account: AccountConfig) {}

  abstract fetch(): Promise<AccountSnapshot>;

  /**
   * Stablecoin deposits/withdrawals since `sinceMs` (null = venue not supported).
   * Called alongside fetch() so a balance change and its withdrawal record are observed together.
   */
  async fetchFlows(_sinceMs: number, _untilMs?: number): Promise<FundFlow[] | null> {
    return null;
  }

  /**
   * The venue's own account-value history (USD, oldest first; null = not available). Used to fill
   * the equity curve before the first recorded sample (backfill.ts).
   */
  async fetchEquityHistory(): Promise<Array<{ t: number; v: number }> | null> {
    return null;
  }

  /**
   * Closed trades since `sinceMs` from the venue's own history (null = venue not supported).
   * Ids must be stable across calls (records are upserted). Polled by the scheduler every few minutes.
   */
  async fetchClosedTrades(_sinceMs: number): Promise<ClosedTrade[] | null> {
    return null;
  }

  /**
   * Stablecoin earn interest / reward payments in [sinceMs, untilMs] (null = venue not supported).
   * Ids must be stable across calls (records are upserted). Polled hourly by earn.ts.
   */
  async fetchEarnInterest(_sinceMs: number, _untilMs: number): Promise<EarnInterest[] | null> {
    return null;
  }

  /** Current stablecoin earn holdings + the venue's stablecoin earn product list (null = not supported) */
  async fetchEarn(): Promise<{ holdings: EarnHolding[]; products: EarnProduct[] } | null> {
    return null;
  }

  protected earnRecord(p: Omit<EarnInterest, 'id' | 'accountId' | 'exchange'> & { id: string }): EarnInterest {
    return { ...p, id: `${this.account.id}:${p.id}`, accountId: this.account.id, exchange: this.account.exchange };
  }

  protected earnHolding(p: Omit<EarnHolding, 'accountId' | 'exchange' | 'productKey' | 'apr'>): EarnHolding {
    return {
      ...p, accountId: this.account.id, exchange: this.account.exchange,
      productKey: `${this.account.exchange}:${p.productId}`,
      apr: blendApr(p.amount, p.baseApr, p.tiers, p.tiersAdditive),
    };
  }

  /** Build a venue ClosedTrade; pnl is net (fees included), fees negative = cost */
  protected trade(p: {
    id: string; symbol: string; side: 'long' | 'short'; entryPrice: number; exitPrice: number; quantity: number;
    pnl: number; fees: number; entryTime: number | null; exitTime: number; category: TradeCategory;
  }): ClosedTrade {
    const dir = p.side === 'long' ? 1 : -1;
    const entryTime = p.entryTime && p.entryTime > 0 && p.entryTime <= p.exitTime ? p.entryTime : null;
    return {
      id: `${this.account.id}:${p.id}`,
      accountId: this.account.id,
      exchange: this.account.exchange,
      symbol: p.symbol,
      side: p.side,
      entryPrice: p.entryPrice,
      exitPrice: p.exitPrice,
      quantity: p.quantity,
      realizedPnl: p.pnl,
      pnlPercent: p.entryPrice > 0 ? ((p.exitPrice - p.entryPrice) / p.entryPrice) * 100 * dir : 0,
      entryTime: entryTime ? new Date(entryTime).toISOString() : null,
      exitTime: new Date(p.exitTime).toISOString(),
      durationSeconds: entryTime ? Math.floor((p.exitTime - entryTime) / 1000) : null,
      category: p.category,
      source: 'venue',
      fees: p.fees,
    };
  }

  private stickyCache = new Map<string, { value: unknown; at: number }>();

  /**
   * Like optional(), but when the sub-request fails and it succeeded within the last 15 min,
   * serve that last good result (with a warning) instead of the fallback. A transient failure
   * of e.g. the earn or positions endpoint then doesn't make equity dip or positions look closed.
   * `label` must be unique per call site within the connector.
   */
  protected async sticky<T>(label: string, warnings: string[], fn: () => Promise<T>, fallback: T, quiet = false): Promise<T> {
    try {
      const value = await fn();
      this.stickyCache.set(label, { value, at: Date.now() });
      return value;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const prev = this.stickyCache.get(label);
      if (prev && Date.now() - prev.at < STICKY_MAX_AGE_MS) {
        warnings.push(`${label}${STALE_MARKER}${Math.round((Date.now() - prev.at) / 1000)}s ago — ${msg}`.substring(0, 300));
        return prev.value as T;
      }
      // quiet: product often simply not enabled for the account (e.g. options) — don't nag
      if (!quiet) warnings.push(`${label}: ${msg}`.substring(0, 300));
      return fallback;
    }
  }

  protected makeErrorSnapshot(error: string): AccountSnapshot {
    return {
      accountId: this.account.id,
      exchange: this.account.exchange,
      label: this.account.label,
      equity: 0,
      availableBalance: 0,
      unrealizedPnl: 0,
      marginUsed: null,
      marginRatio: null,
      positions: [],
      stables: [],
      fetchedAt: new Date().toISOString(),
      isDelayed: false,
      error,
    };
  }
}

/** Run an optional sub-request; on failure record a warning instead of failing the whole account. */
export async function optional<T>(label: string, warnings: string[], fn: () => Promise<T>, fallback: T, quiet = false): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    // quiet: product often simply not enabled for the account (e.g. options) — don't nag
    if (quiet) return fallback;
    warnings.push(`${label}: ${err instanceof Error ? err.message : String(err)}`.substring(0, 300));
    return fallback;
  }
}

const MONTHS: Record<string, string> = {
  JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
  JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12',
};

/**
 * Parse option symbols like:
 *   BTC-USD-241227-60000-C  (OKX)      BTC-241227-60000-C (Binance)
 *   BTC-27DEC24-60000-C     (Bybit/Deribit style)
 */
export function parseOptionSymbol(symbol: string): { underlying: string; type: 'call' | 'put'; strike: number; expiry: string } | null {
  const parts = symbol.split('-');
  if (parts.length < 4) return null;
  const cp = parts[parts.length - 1].toUpperCase();
  if (cp !== 'C' && cp !== 'P') return null;
  const strike = parseFloat(parts[parts.length - 2]);
  const date = parts[parts.length - 3].toUpperCase();
  let expiry = '';
  if (/^\d{6}$/.test(date)) {
    expiry = `20${date.slice(0, 2)}-${date.slice(2, 4)}-${date.slice(4, 6)}`;
  } else {
    const m = date.match(/^(\d{1,2})([A-Z]{3})(\d{2})$/);
    if (m && MONTHS[m[2]]) expiry = `20${m[3]}-${MONTHS[m[2]]}-${m[1].padStart(2, '0')}`;
  }
  if (!expiry || !Number.isFinite(strike)) return null;
  return { underlying: parts[0], type: cp === 'C' ? 'call' : 'put', strike, expiry };
}

/** Map a venue coin name to a tracked stablecoin (USDT0 = Hyperliquid's bridged USDT) */
export const stableCoin = (c: string): 'USDT' | 'USDC' | null =>
  c === 'USDT' || c === 'USDT0' ? 'USDT' : c === 'USDC' ? 'USDC' : null;

export const lower = (s: unknown): string | null => (typeof s === 'string' && s.trim() ? s.trim().toLowerCase() : null);

export const num = (s: unknown): number => {
  const n = typeof s === 'number' ? s : parseFloat(String(s ?? ''));
  return Number.isFinite(n) ? n : 0;
};

export function createConnector(account: AccountConfig): BaseConnector {
  // Dynamic import would create circular deps, so we use a registry pattern.
  // This is populated by the scheduler after importing all connectors.
  throw new Error(`No connector registered for exchange: ${account.exchange}`);
}

/** Funding quote for one perp: rate per interval (positive = longs pay shorts) */
export interface FundingQuote { rate: number; nextTime: number | null; intervalH: number | null }

const quoteCache = new Map<string, { at: number; value: unknown }>();
/** Short-lived cache for public market data shared across accounts (funding rates move slowly) */
export async function cachedPublic<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const hit = quoteCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
  const value = await fn();
  quoteCache.set(key, { at: Date.now(), value });
  return value;
}

/** Attach the funding quote and the estimated next payment (+ receive / − pay) to a perp position */
export function applyFunding(p: Position, q: FundingQuote | undefined): void {
  if (!q || !Number.isFinite(q.rate)) return;
  p.fundingRate = q.rate;
  p.fundingIntervalH = q.intervalH;
  p.nextFundingTime = q.nextTime;
  const sign = p.side === 'long' ? 1 : p.side === 'short' ? -1 : 0;
  p.nextFunding = -sign * p.marketValue * q.rate;
}

/** Stablecoins whose earn products / interest are tracked (≈ $1 each) */
export const EARN_STABLES = new Set(['USDT', 'USDC', 'USD1', 'FDUSD', 'USDE', 'PYUSD', 'RLUSD', 'TUSD', 'DAI', 'USDS', 'USDG', 'USDTB', 'XUSD', 'BFUSD', 'USDD']);
export const isEarnStable = (c: string | undefined | null): boolean => !!c && EARN_STABLES.has(c.toUpperCase());

const HOUR_MS = 3_600_000;
/**
 * Accrual day (UTC) of a payment. Daily payouts land between ~18:00 UTC the same day (Bitget, UTC+8
 * cut-off) and ~08:00 UTC the next day (Binance bonus, Bybit), so payment − 12 h falls on the day
 * the interest was earned. Hourly payouts (OKX) pass `lagH` = 0.5.
 */
export const accrualDay = (paidMs: number, lagH = 12): string => new Date(paidMs - lagH * HOUR_MS).toISOString().slice(0, 10);

/**
 * Effective APR on `amount`: additive bands are bonuses on top of `base` for the part of the amount in
 * the band; a ladder (not additive) charges each band's own rate on its part. null when nothing is known.
 */
export function blendApr(amount: number, base: number | null, tiers: EarnTier[], additive: boolean): number | null {
  if (!(amount > 0)) return additive ? base : tiers[0]?.apr ?? base;
  const part = (t: EarnTier) => Math.max(0, Math.min(amount, t.max ?? Infinity) - t.min);
  if (additive || !tiers.length) {
    if (base == null && !tiers.length) return null;
    return (base ?? 0) + tiers.reduce((s, t) => s + t.apr * part(t), 0) / amount;
  }
  const covered = tiers.reduce((s, t) => s + part(t), 0);
  const top = tiers[tiers.length - 1];
  // Amount beyond the last band earns the last band's rate
  return (tiers.reduce((s, t) => s + t.apr * part(t), 0) + top.apr * Math.max(0, amount - covered)) / amount;
}

/** "3%" / "3.5" (percent) → 0.03 / 0.035; '' → null */
export const pct = (s: unknown): number | null => {
  const v = parseFloat(String(s ?? '').replace('%', ''));
  return Number.isFinite(v) ? v / 100 : null;
};
