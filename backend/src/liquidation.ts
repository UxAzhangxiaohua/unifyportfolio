import type { AccountSnapshot, AlertsConfig, Position } from './types.js';
import { guessCategory } from './categories.js';

// Liquidation risk of perps / futures, annotated onto each snapshot before it is cached
// (Position.liq, AccountSnapshot.risk) and used by the Discord alerts (alerts.ts).
//
// Distances are the adverse move of the *underlying* in %, so one set of tier lines per asset
// class works whatever the leverage: a 3x leveraged-ETF perp (SOXS) liquidating 30 % away is
// 10 % of its index away.
//
// Cross margin: a position's venue liquidation price assumes every other position stays put.
// Correlated books (GOOGL + NVDA long, SOXS short = one tech bet) fall together, so each
// position's distance is capped by its side's buffer: the move of every cross position on the
// same side (long-equivalent, inverse ETFs flipped: short SOXS = long) against it at once that
// takes the margin balance down to the maintenance margin. The other side is held flat — no
// hedge credit, but a hedge isn't counted as losing at the same time either.

/**
 * Default tier lines (warn / danger / critical), % adverse move of the underlying.
 * Rough daily σ behind them: BTC ~2.5–3 %, ETH / SOL ~3.5–4.5 %, alts 5–8 %, single stocks ~2–3 %
 * (earnings / Monday gaps 8–15 %), gold ~1–1.5 %. Warn ≈ 3σ, danger ≈ 2σ, critical ≈ one bad day.
 */
export const DEFAULT_LIQ_LEVELS: Record<string, number[]> = {
  btc: [8, 5, 3],
  major: [12, 8, 5],
  alt: [20, 12, 8],
  stock: [15, 10, 6],
  xau: [6, 4, 2.5],
};
const MAJORS = new Set(['ETH', 'SOL', 'BNB', 'XRP']);
export const DEFAULT_MMR_LEVELS = [50, 70, 85];

/** Leveraged / inverse ETF perps: daily leverage target (keep in sync with frontend lib/exposure.ts) */
const LEVERAGED_ETFS: Record<string, number> = { SOXL: 3, SOXS: -3, TQQQ: 3, SQQQ: -3, SNXX: 2, MUU: 2, KORU: 3 };

let liqLevels: Record<string, number[]> = DEFAULT_LIQ_LEVELS;
let mmrLevels: number[] = DEFAULT_MMR_LEVELS;

const parseLevels = (v: unknown, desc: boolean): number[] | null => {
  if (!Array.isArray(v)) return null;
  const n = [...new Set(v.map(Number).filter((x) => Number.isFinite(x) && x > 0))].sort((a, b) => (desc ? b - a : a - b));
  return n.length ? n : null;
};

export function initLiquidation(cfg: AlertsConfig | undefined): void {
  liqLevels = { ...DEFAULT_LIQ_LEVELS };
  for (const [k, v] of Object.entries(cfg?.liqLevels ?? {})) {
    const lv = parseLevels(v, true);
    const key = DEFAULT_LIQ_LEVELS[k.toLowerCase()] ? k.toLowerCase() : k.toUpperCase();
    if (lv) liqLevels[key] = lv;
    else console.warn(`[liq] alerts.liqLevels.${k} has no valid numbers — ignored`);
  }
  mmrLevels = parseLevels(cfg?.mmrLevels, false) ?? DEFAULT_MMR_LEVELS;
  if (cfg?.mmrLevels && !parseLevels(cfg.mmrLevels, false)) console.warn('[liq] alerts.mmrLevels has no valid numbers — using defaults');
}

export const getMmrLevels = () => mmrLevels;

/** Venue symbol → base ticker: SOXSUSDT, SOXS-USDT-SWAP, xyz:SOXS, 1000PEPEUSDT → SOXS / PEPE */
export function baseOf(symbol: string): string {
  let s = symbol.replace(/^[A-Za-z0-9]+:/, '');
  if (/^k[A-Z]/.test(s)) s = s.slice(1);
  s = s.toUpperCase().replace(/-(USDT|USDC|USD)-(SWAP|\d{6})$/, '').replace(/[-_]?PERP$/, '');
  s = s.replace(/-\d{1,2}[A-Z]{3}\d{2}$/, '').replace(/[-_]?(USDT|USDC|USD)$/, '').replace(/^1000+(?=[A-Z])/, '');
  return s.replace(/[-_]/g, '') || symbol;
}

const isContract = (p: Position) => p.assetClass === 'crypto-perp' || p.assetClass === 'crypto-future';

function tierClass(p: Position): string {
  const base = baseOf(p.symbol);
  if (liqLevels[base]) return base;
  const cat = p.category ?? guessCategory(p.symbol, p.assetClass);
  if (cat === 'stock' || LEVERAGED_ETFS[base]) return 'stock';
  if (cat === 'xau') return 'xau';
  if (base === 'BTC') return 'btc';
  return MAJORS.has(base) ? 'major' : 'alt';
}

/** Descending lines: tier = number of lines the distance is below */
export const tierBelow = (d: number | null, levels: number[]) => (d == null ? 0 : levels.filter((l) => d < l).length);
/** Ascending lines: tier = number of lines the value is at or above */
export const tierAbove = (v: number | null, levels: number[]) => (v == null ? 0 : levels.filter((l) => v >= l).length);

export function annotateLiquidation(s: AccountSnapshot): void {
  if (s.error) return;
  const contracts = s.positions.filter(isContract);
  const factor = (p: Position) => Math.abs(LEVERAGED_ETFS[baseOf(p.symbol)] ?? 1);

  // +1 = gains when the underlying rises (short inverse ETF = long)
  const dir = (p: Position) => (p.side === 'short' ? -1 : 1) * Math.sign(LEVERAGED_ETFS[baseOf(p.symbol)] ?? 1);
  let mmr: number | null = null;
  const sideBuffer = new Map<number, number>();
  const mb = s.marginBalance ?? null, mm = s.maintMargin ?? null;
  if (mm != null && mb != null && mb > 0) {
    mmr = mm / mb;
    for (const d of [1, -1]) {
      const exposure = contracts.filter((p) => dir(p) === d).reduce((t, p) => t + Math.abs(p.marketValue) * factor(p), 0);
      if (exposure > 0) sideBuffer.set(d, (Math.max(mb - mm, 0) / exposure) * 100);
    }
  }
  const buffer = sideBuffer.size ? Math.min(...sideBuffer.values()) : null;
  if (mm != null && (contracts.length || (mmr ?? 0) > 0)) {
    s.risk = { mmr, mmrTier: tierAbove(mmr == null ? null : mmr * 100, mmrLevels), mmrLevels, buffer };
  }

  for (const p of contracts) {
    const venueDistance = p.liquidationPrice && p.currentPrice
      ? Math.max((p.side === 'short' ? p.liquidationPrice - p.currentPrice : p.currentPrice - p.liquidationPrice) / p.currentPrice * 100, 0)
      : null;
    const own = venueDistance == null ? null : venueDistance / factor(p);
    const cap = sideBuffer.get(dir(p)) ?? null;
    const distance = own == null ? cap : cap == null ? own : Math.min(own, cap);
    const cls = tierClass(p);
    const levels = liqLevels[cls];
    p.liq = { venueDistance, distance, tier: tierBelow(distance, levels), levels, tierClass: cls };
  }
}
