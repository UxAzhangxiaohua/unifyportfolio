import { createHmac } from 'node:crypto';
import { accrualDay, applyFunding, BaseConnector, cachedPublic, isEarnStable, lower, num, pct, stableCoin, type FundingQuote } from './base.js';
import type { AccountConfig, AccountSnapshot, BitgetCredentials, CfdAccountState, ClosedTrade, EarnHolding, EarnInterest, EarnProduct, EarnTier, FundFlow, Position, StableBalance } from '../types.js';
import { guessCategory } from '../categories.js';

// Bitget: V2 API for classic accounts, V3 for Unified Accounts (auto-detected). Read-only key is sufficient.
const BASE = 'https://api.bitget.com';
const STABLES = new Set(['USDT', 'USDC']);

interface BitgetSpotAsset { coin: string; available: string; frozen: string; locked: string }
interface BitgetFuturesAccount {
  marginCoin: string;
  accountEquity: string;
  usdtEquity: string;
  unrealizedPL: string;
  available: string;
}
interface BitgetPosition {
  symbol: string;
  marginCoin: string;
  holdSide: 'long' | 'short';
  total: string;
  openPriceAvg: string;
  markPrice: string;
  unrealizedPL: string;
  leverage: string;
  liquidationPrice: string;
  marginSize: string;
}
interface BitgetSavings { resultList: Array<{ productCoin: string; holdAmount: string }> }
type BitgetEarnRecord = Record<string, string> & { orderId: string; coinName?: string; productCoin?: string; coin?: string; settleCoinName?: string; productId?: string; amount: string; ts: string };
interface BitgetEarnProduct {
  productId: string; coin: string; periodType: string; period: string; apyType: string; status: string; productLevel?: string;
  apyList?: Array<Record<string, string>>;
}
interface BitgetEarnAsset {
  productId: string; productCoin: string; periodType: string; holdAmount: string; lastProfit?: string; totalProfit?: string;
  apy?: Array<Record<string, string>>;
}
// SharkFin rows: amount field name unverified, parsed defensively
interface BitgetSharkfin { resultList: Array<Record<string, string>> }

// V3 (Unified Account)
interface UtaAssets {
  accountEquity: string;
  usdtEquity: string;
  unrealisedPnl: string;
  imr: string;
  /** Maintenance margin (USD) and the effective equity it is measured against (verified live 2026-11-28, empty account) */
  mmr?: string;
  effEquity?: string;
  mgnRatio: string;
  assets: Array<Record<string, string>> | null;
}
interface UtaFunding { coin: string; balance: string; available: string; frozen: string }
type UtaPosition = Record<string, string>;

/** First non-empty field among alternatives (V3 field names vary between docs versions) */
const pick = (o: Record<string, string>, ...keys: string[]) => {
  for (const k of keys) if (o[k] != null && o[k] !== '') return o[k];
  return '';
};

/** CFD ledger row — /api/v3/cfd/account/financial-records (numbers as strings, ts in ms) */
interface CfdRecord {
  id: string; orderId: string; symbol: string; side: string; qty: string;
  openPrice: string; closePrice: string; cashFlow: string; fee: string; swap: string; ts: string;
}
const round2 = (x: number) => Math.round(x * 100) / 100;

/** Public CFD quotes (symbol → bid / ask), cached 15 s */
function bitgetCfdQuotes(): Promise<Map<string, { bid: number; ask: number }>> {
  return cachedPublic('bitget:cfd:tickers', 15_000, async () => {
    const res = await fetch(`${BASE}/api/v3/cfd/market/tickers`);
    const body = (await res.json()) as { code: string; msg: string; data: Array<{ symbol: string; bid1: string; ask1: string }> | null };
    if (!res.ok || body.code !== '00000') throw new Error(`Bitget CFD tickers ${res.status} code ${body.code}: ${body.msg}`);
    return new Map((body.data ?? []).map((t) => [t.symbol, { bid: num(t.bid1), ask: num(t.ask1) }]));
  });
}

const CFD_SIZES = [1, 10, 100, 1_000, 5_000, 10_000, 100_000];
/**
 * USD notional of a CFD position (lots × contract size × price). Bitget publishes no contract specs:
 * the size is backed out of the venue's own PnL (pnl = Δprice × lots × size, in USD for USD-quoted
 * symbols) and snapped to the nearest standard size; with too small a move to tell, a default per
 * asset (verified: XAUUSD 100, NAS100 1). Non-USD-quoted symbols use |pnl × price ÷ Δprice| (the
 * PnL already carries the FX rate), else they are left at 0 (unknown).
 */
function cfdNotional(symbol: string, lots: number, open: number, mark: number, pnl: number, side: 'long' | 'short'): number {
  if (!(lots > 0 && open > 0 && mark > 0)) return 0;
  const core = symbol.split('.')[0].toUpperCase();
  const move = (mark - open) * (side === 'long' ? 1 : -1);
  const informative = Math.abs(mark - open) / open > 0.0005 && Math.abs(pnl) >= 0.05;
  const isFx = /^[A-Z]{6}$/.test(core) && !/^(XAU|XAG|XPT|XPD)/.test(core);
  if (core.startsWith('USD') && isFx) {
    return lots * 100_000; // base currency is USD
  }
  if (!core.endsWith('USD') && /^[A-Z]{6}$/.test(core)) {
    return informative ? Math.abs((pnl * mark) / (mark - open)) : 0;
  }
  let size = core.startsWith('XAU') ? 100 : core.startsWith('XAG') ? 5_000 : isFx ? 100_000 : 1;
  if (informative && Math.sign(pnl) === Math.sign(move)) {
    const est = pnl / (move * lots);
    size = CFD_SIZES.reduce((best, c) => (Math.abs(Math.log(c / est)) < Math.abs(Math.log(best / est)) ? c : best), size);
  }
  return lots * size * mark;
}

/** CFD (TradFi) account — /api/v3/cfd/account/fund-detail, works for classic and unified accounts */
interface CfdFundDetail {
  balance: string; equity: string; pnl: string; marginUsed: string; marginFree: string; currency: string;
  leverage?: string; marginLevel?: string; marginCall?: string; marginStopOut?: string;
}
type CfdPosition = Record<string, string>;
const loggedCfdShapes = new Set<string>();

interface BitgetFlowRow {
  orderId: string; coin: string; size: string; fee?: string; status: string; chain?: string; toAddress?: string;
  /** V3: tx hash */ recordId?: string; /** V2: tx hash */ tradeId?: string;
  createdTime?: string; updatedTime?: string; cTime?: string; uTime?: string;
}

class BitgetApiError extends Error {
  constructor(message: string, public code: string) { super(message); }
}

const PRODUCTS = [
  { productType: 'USDT-FUTURES', marginCoin: 'USDT' },
  { productType: 'USDC-FUTURES', marginCoin: 'USDC' },
] as const;

export class BitgetConnector extends BaseConnector {
  private apiKey: string;
  private apiSecret: string;
  private passphrase: string;

  constructor(account: AccountConfig) {
    super(account);
    const creds = account.credentials as BitgetCredentials;
    this.apiKey = creds.apiKey;
    this.apiSecret = creds.apiSecret;
    this.passphrase = creds.passphrase;
  }

  /** null = not yet detected */
  private unified: boolean | null = null;
  private loggedClosedRow = false;
  private cfdTradesError = '';

  /**
   * Closed positions: classic /api/v2/mix/position/history-position (productType), unified
   * /api/v3/position/history-position (category); 3 months back, cursor-paged. Field names differ
   * between the two (and the V3 shape is unverified: no closed rows on the account so far), so
   * several spellings are accepted and the first raw row is logged once.
   */
  async fetchClosedTrades(sinceMs: number): Promise<ClosedTrade[] | null> {
    if (this.unified == null) return null; // account mode not detected yet (first fetch pending)
    const out: ClosedTrade[] = [];
    const now = Date.now();
    for (const productType of ['USDT-FUTURES', 'USDC-FUTURES', 'COIN-FUTURES']) {
      const rows: Record<string, unknown>[] = [];
      let cursor = '';
      for (let page = 0; page < 20; page++) {
        const params: Record<string, string> = { startTime: String(sinceMs), endTime: String(now), limit: '100' };
        let list: Record<string, unknown>[];
        let next = '';
        if (this.unified) {
          const r = await this.signedGet<{ list: Record<string, unknown>[] | null; cursor?: string | null }>(
            '/api/v3/position/history-position', { ...params, category: productType, ...(cursor ? { cursor } : {}) });
          list = r.list ?? [];
          next = r.cursor ?? '';
        } else {
          const r = await this.signedGet<{ list: Record<string, unknown>[] | null; endId?: string | null }>(
            '/api/v2/mix/position/history-position', { ...params, productType, ...(cursor ? { idLessThan: cursor } : {}) });
          list = r.list ?? [];
          next = r.endId ?? '';
        }
        rows.push(...list);
        if (list.length < 100 || !next || next === cursor) break;
        cursor = next;
      }
      for (const r of rows) {
        if (!this.loggedClosedRow) {
          this.loggedClosedRow = true;
          console.log(`[bitget] ${this.account.id}: first closed-position row: ${JSON.stringify(r).substring(0, 600)}`);
        }
        const pick = (...keys: string[]) => { for (const k of keys) if (r[k] != null && r[k] !== '') return r[k]; return undefined; };
        const entry = num(pick('openAvgPrice', 'openPriceAvg', 'avgOpenPrice', 'openPrice'));
        const exit = num(pick('closeAvgPrice', 'closePriceAvg', 'avgClosePrice', 'closePrice'));
        const qty = num(pick('closeTotalPos', 'closeSize', 'closedSize', 'size', 'totalPos'));
        const exitTime = num(pick('utime', 'uTime', 'updatedTime', 'updateTime', 'ctime'));
        if (!(entry > 0 && exit > 0 && qty > 0 && exitTime > 0)) continue;
        const symbol = String(pick('symbol') ?? '');
        const fees = num(pick('openFee')) + num(pick('closeFee')) + num(pick('totalFunding', 'fundingFee'));
        const net = pick('netProfit', 'netPnl', 'achievedProfits');
        const pnl = net != null ? num(net) : num(pick('pnl', 'realizedPnl')) + fees;
        const holdSide = String(pick('holdSide', 'posSide', 'side') ?? '').toLowerCase();
        out.push(this.trade({
          id: `bitget:${pick('positionId', 'id') ?? `${symbol}:${exitTime}`}`,
          symbol,
          side: holdSide.includes('short') || holdSide === 'sell' ? 'short' : 'long',
          entryPrice: entry,
          exitPrice: exit,
          quantity: qty,
          pnl,
          // Bitget reports fees as negative numbers
          fees,
          entryTime: num(pick('ctime', 'cTime', 'createdTime')) || null,
          exitTime,
          category: guessCategory(symbol),
        }));
      }
    }
    out.push(...(await this.fetchCfdTrades(sinceMs)));
    return out;
  }

  /**
   * CFD (TradFi) closes from /api/v3/cfd/account/financial-records (the MT5 login behind this
   * account is unreachable from the server, so the venue ledger is the only source). Rows:
   * close = symbol + closePrice > 0 (side = the closing order's side, cashFlow = gross PnL, swap);
   * open = closePrice 0 (carries the fee); symbol '' = transfers. A close is matched to the latest
   * earlier open of the same symbol + openPrice with the opposite side; its fee is pro-rated by
   * qty. Net = cashFlow + swap + open fee (matches the app). Ids `mt5-bitget:cfd:<recordId>` and
   * exchange 'mt5' continue the trades imported by hand on 2026-11-25.
   * Opens are read 30 d before `sinceMs` (window ≤ 90 d) so a position's fee and entry time are found.
   */
  private async fetchCfdTrades(sinceMs: number): Promise<ClosedTrade[]> {
    const now = Date.now();
    const start = Math.max(now - 89 * 86_400_000, Math.min(sinceMs, now) - 30 * 86_400_000);
    const rows: CfdRecord[] = [];
    try {
      let cursor = '';
      for (let page = 0; page < 40; page++) {
        const r = await this.signedGet<{ list?: CfdRecord[] | null; cursor?: string | null } | CfdRecord[] | null>(
          '/api/v3/cfd/account/financial-records',
          { startTime: String(start), endTime: String(now), limit: '50', ...(cursor ? { cursor } : {}) });
        const list = (Array.isArray(r) ? r : r?.list) ?? [];
        rows.push(...list);
        const next = Array.isArray(r) ? '' : String(r?.cursor ?? '');
        if (list.length < 50 || !next || next === cursor) break;
        cursor = next;
        await new Promise((res) => setTimeout(res, 1_200)); // tight rate limit on this endpoint
      }
      this.cfdTradesError = '';
    } catch (err) {
      // Accounts without TradFi fail here every time: log each distinct error once
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== this.cfdTradesError) console.warn(`[bitget] ${this.account.id}: CFD trades unavailable: ${msg.substring(0, 200)}`);
      this.cfdTradesError = msg;
      return [];
    }

    const opens = rows.filter((r) => r.symbol && num(r.closePrice) === 0 && num(r.qty) > 0);
    const out: ClosedTrade[] = [];
    for (const c of rows) {
      const exitTime = num(c.ts);
      if (!c.symbol || !(num(c.closePrice) > 0) || !(num(c.qty) > 0) || exitTime < sinceMs) continue;
      const qty = num(c.qty);
      const openSide = c.side === 'buy' ? 'sell' : 'buy';
      const open = opens
        .filter((o) => o.symbol === c.symbol && o.side === openSide && num(o.openPrice) === num(c.openPrice) && num(o.ts) <= exitTime)
        .sort((a, b) => num(b.ts) - num(a.ts))[0];
      const openFee = open ? num(open.fee) * Math.min(1, qty / num(open.qty)) : 0;
      // Bitget fees are negative (a cost); swap may be either sign
      const fees = round2(openFee + num(c.fee) + num(c.swap));
      const t = this.trade({
        id: `cfd:${c.id}`,
        symbol: c.symbol,
        side: c.side === 'buy' ? 'short' : 'long',
        entryPrice: num(c.openPrice),
        exitPrice: num(c.closePrice),
        quantity: qty,
        pnl: round2(num(c.cashFlow) + fees),
        fees,
        entryTime: open ? num(open.ts) : null,
        exitTime,
        category: guessCategory(c.symbol),
      });
      out.push({ ...t, id: `mt5-bitget:cfd:${c.id}`, exchange: 'mt5' });
    }
    return out;
  }

  async fetch(): Promise<AccountSnapshot> {
    try {
      if (this.unified !== true) {
        try {
          const snap = await this.fetchClassic();
          this.unified = false;
          return snap;
        } catch (err) {
          // 40085: "You are in Unified Account mode, and the Classic Account API is not supported"
          if (!(err instanceof BitgetApiError && err.code === '40085')) throw err;
          this.unified = true;
          console.log(`[bitget] ${this.account.id}: unified account detected, switching to V3 API`);
        }
      }
      return await this.fetchUnified();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[bitget] ${this.account.id}: ${msg}`);
      return this.makeErrorSnapshot(msg);
    }
  }

  /**
   * CFD (TradFi) account: balance/equity from fund-detail, positions from current-positions.
   * Position field names are not verified against a live position yet, so parse defensively
   * and log the first raw row per symbol to confirm the shape.
   */
  private async fetchCfd(warnings: string[]) {
    // Both CFD calls are quiet: keys/accounts without TradFi access would otherwise warn on every poll.
    // sticky() still warns (and serves the last good data) if they worked before and now fail.
    const [fund, rawPositions] = await Promise.all([
      this.sticky('CFD account', warnings, () => this.signedGet<CfdFundDetail>('/api/v3/cfd/account/fund-detail'), null, true),
      this.sticky('CFD positions', warnings, () => this.signedGet<CfdPosition[] | { list?: CfdPosition[] }>('/api/v3/cfd/trade/current-positions'), [], true),
    ]);
    const rows = (Array.isArray(rawPositions) ? rawPositions : rawPositions?.list ?? []) as CfdPosition[];
    // current-positions has no price: quote from the public CFD tickers (only while positions are open)
    const quotes = rows.length
      ? await this.sticky('CFD quotes', warnings, bitgetCfdQuotes, new Map<string, { bid: number; ask: number }>(), true)
      : new Map<string, { bid: number; ask: number }>();
    const positions: Position[] = [];
    for (const p of rows) {
      const symbol = pick(p, 'symbol', 'instId', 'productCode');
      if (!loggedCfdShapes.has(symbol)) {
        loggedCfdShapes.add(symbol);
        console.log(`[bitget] ${this.account.id}: CFD position shape ${JSON.stringify(p)}`);
      }
      const size = num(pick(p, 'volume', 'size', 'total', 'qty', 'lots', 'amount'));
      if (size === 0) continue;
      const sideRaw = pick(p, 'side', 'holdSide', 'posSide', 'direction', 'tradeSide').toLowerCase();
      const side: 'long' | 'short' = sideRaw === 'short' || sideRaw === 'sell' || sideRaw === '1' ? 'short' : 'long';
      const open = num(pick(p, 'openPrice', 'openPriceAvg', 'avgPrice', 'priceOpen', 'openAvgPrice'));
      const upl = num(pick(p, 'profit', 'unrealizedPL', 'unrealizedPnl', 'unrealisedPnl', 'pnl', 'floatingPnl'));
      // Closing price, as the platform values the position: a short closes at the ask, a long at the bid
      const q = quotes.get(symbol);
      const mark = num(pick(p, 'currentPrice', 'markPrice', 'priceCurrent', 'price', 'closePrice'))
        || (q ? (side === 'short' ? q.ask : q.bid) : 0);
      const notional = num(pick(p, 'positionValue', 'notional', 'marketValue'))
        || cfdNotional(symbol, Math.abs(size), open, mark, upl, side);
      positions.push({
        symbol,
        side,
        quantity: Math.abs(size),
        avgPrice: open,
        currentPrice: mark,
        unrealizedPnl: upl,
        marketValue: Math.abs(notional),
        leverage: num(pick(p, 'leverage')) || null,
        liquidationPrice: null,
        assetClass: 'cfd',
      });
    }
    // Account is USD-denominated; USDT ≈ USD. Balance excludes floating PnL (counted separately).
    const stable: StableBalance | null = fund && Math.abs(num(fund.balance)) >= 0.01
      ? { asset: 'USDT', location: 'trading', amount: num(fund.balance), source: 'CFD (TradFi)' }
      : null;
    const equity = num(fund?.equity), used = num(fund?.marginUsed);
    const notional = positions.reduce((s, p) => s + p.marketValue, 0);
    // Only surface the CFD panel when the account is actually funded or has positions
    const state: CfdAccountState | null = fund && (Math.abs(equity) >= 0.01 || positions.length)
      ? {
          name: 'Bitget CFD',
          currency: fund.currency || 'USD',
          balance: num(fund.balance),
          equity,
          floatingPnl: num(fund.pnl),
          usedMargin: used,
          freeMargin: num(fund.marginFree) || equity - used,
          // Bitget reports 999.99 when no margin is used
          marginLevel: used > 0 ? (num(fund.marginLevel) || (equity / used) * 100) : null,
          leverage: num(fund.leverage) || null,
          marginCallLevel: fund.marginCall ? num(fund.marginCall) : null,
          stopOutLevel: fund.marginStopOut ? num(fund.marginStopOut) : null,
          effectiveLeverage: equity > 0 ? notional / equity : null,
          notional,
        }
      : null;
    return { equity, pnl: num(fund?.pnl), marginUsed: used, positions, stable, state };
  }

  private async fetchUnified(): Promise<AccountSnapshot> {
    const warnings: string[] = [];
    const assets = await this.signedGet<UtaAssets>('/api/v3/account/assets');
    // V2 earn endpoints reject UTA keys with 40085; V3 mirrors the savings response shape
    const [cfd, funding, flexible, fixed, sharkfin, ...posLists] = await Promise.all([
      this.fetchCfd(warnings),
      this.sticky('UTA Funding', warnings, () => this.signedGet<UtaFunding[]>('/api/v3/account/funding-assets'), []),
      this.sticky('UTA Earn flexible', warnings, () => this.signedGet<BitgetSavings>('/api/v3/earn/savings/assets', { periodType: 'flexible' }), { resultList: [] }),
      this.sticky('UTA Earn fixed', warnings, () => this.signedGet<BitgetSavings>('/api/v3/earn/savings/assets', { periodType: 'fixed' }), { resultList: [] }, true),
      this.sticky('UTA SharkFin', warnings, () => this.signedGet<BitgetSharkfin>('/api/v3/earn/sharkfin/assets'), { resultList: [] }, true),
      ...PRODUCTS.map((p) =>
        this.sticky(`UTA ${p.productType} positions`, warnings, () =>
          this.signedGet<{ list: UtaPosition[] | null }>('/api/v3/position/current-position', { category: p.productType }), { list: [] })),
    ]);

    const stables: StableBalance[] = [];
    const add = (coin: string, location: StableBalance['location'], amount: number, source: string) => {
      if (STABLES.has(coin) && Math.abs(amount) >= 0.01) stables.push({ asset: coin as 'USDT' | 'USDC', location, amount, source });
    };
    for (const a of assets.assets ?? []) add(a.coin, 'trading', num(pick(a, 'balance', 'equity', 'available')), 'Unified account');
    for (const f of funding as UtaFunding[]) add(f.coin, 'funding', num(f.balance) || num(f.available) + num(f.frozen), 'Funding account');
    for (const r of (flexible as BitgetSavings).resultList ?? []) add(r.productCoin, 'earn', num(r.holdAmount), 'Earn Flexible');
    for (const r of (fixed as BitgetSavings).resultList ?? []) add(r.productCoin, 'earn', num(r.holdAmount), 'Earn Fixed');
    for (const r of (sharkfin as BitgetSharkfin).resultList ?? []) {
      add(pick(r, 'productCoin', 'subscribeCoin', 'coin'), 'earn', num(pick(r, 'holdAmount', 'amount', 'subscribeAmount')), 'SharkFin');
    }
    if (cfd.stable) stables.push(cfd.stable);

    const positions: Position[] = [];
    for (const list of posLists as Array<{ list: UtaPosition[] | null }>) {
      for (const p of list.list ?? []) {
        const size = num(pick(p, 'total', 'size', 'qty'));
        if (size === 0) continue;
        const mark = num(pick(p, 'markPrice', 'markPx'));
        const side = pick(p, 'posSide', 'holdSide', 'side').toLowerCase();
        positions.push({
          symbol: p.symbol,
          side: side === 'short' || side === 'sell' ? 'short' : 'long',
          quantity: Math.abs(size),
          avgPrice: num(pick(p, 'avgPrice', 'openPriceAvg', 'openAvgPrice')),
          currentPrice: mark,
          unrealizedPnl: num(pick(p, 'unrealisedPnl', 'unrealizedPnl', 'unrealizedPL')),
          marketValue: Math.abs(num(pick(p, 'positionValue', 'notional')) || size * mark),
          leverage: num(p.leverage) || null,
          liquidationPrice: num(pick(p, 'liquidationPrice', 'liqPrice')) > 0 ? num(pick(p, 'liquidationPrice', 'liqPrice')) : null,
          margin: num(pick(p, 'imr', 'margin', 'marginSize', 'positionIM')) || null,
          maintMargin: num(pick(p, 'mmr', 'keepMargin', 'positionMM')) || null,
          category: guessCategory(p.symbol),
          assetClass: 'crypto-perp',
        });
      }
    }

    await this.addFunding(positions, warnings);

    positions.push(...cfd.positions);

    // CFD uPnL comes from fund-detail (authoritative) rather than the defensively parsed rows
    const upl = positions.filter((p) => p.assetClass !== 'cfd').reduce((s, p) => s + p.unrealizedPnl, 0) + cfd.pnl;
    const offTrading = stables.filter((b) => b.location !== 'trading').reduce((s, b) => s + b.amount, 0);
    const equity = num(assets.usdtEquity) || num(assets.accountEquity);
    const imr = num(assets.imr);

    return {
      accountId: this.account.id,
      exchange: 'bitget',
      label: this.account.label,
      equity: equity + offTrading + cfd.equity,
      availableBalance: (assets.assets ?? []).filter((a) => STABLES.has(a.coin)).reduce((s, a) => s + num(a.available), 0),
      unrealizedPnl: upl,
      marginUsed: imr + cfd.marginUsed,
      marginRatio: equity > 0 ? imr / equity : null,
      maintMargin: assets.mmr != null && assets.mmr !== '' ? num(assets.mmr) : null,
      marginBalance: num(assets.effEquity) || equity || null,
      positions,
      stables,
      cfd: cfd.state ? [cfd.state] : undefined,
      fetchedAt: new Date().toISOString(),
      isDelayed: false,
      warnings: warnings.length ? warnings : undefined,
    };
  }

  private async fetchClassic(): Promise<AccountSnapshot> {
    const warnings: string[] = [];
    {
      // Spot is the "is the key valid" check
      const spot = await this.signedGet<BitgetSpotAsset[]>('/api/v2/spot/account/assets');

      const [cfd, futAccts, futPos, flexible, fixed] = await Promise.all([
        this.fetchCfd(warnings),
        Promise.all(PRODUCTS.map((p) =>
          this.sticky(`${p.productType} account`, warnings, () =>
            this.signedGet<BitgetFuturesAccount[]>('/api/v2/mix/account/accounts', { productType: p.productType }), []))),
        Promise.all(PRODUCTS.map((p) =>
          this.sticky(`${p.productType} positions`, warnings, () =>
            this.signedGet<BitgetPosition[]>('/api/v2/mix/position/all-position', p), []))),
        this.sticky('Earn flexible', warnings, () => this.signedGet<BitgetSavings>('/api/v2/earn/savings/assets', { periodType: 'flexible' }), { resultList: [] }),
        this.sticky('Earn fixed', warnings, () => this.signedGet<BitgetSavings>('/api/v2/earn/savings/assets', { periodType: 'fixed' }), { resultList: [] }, true),
      ]);

      const stables: StableBalance[] = [];
      const add = (coin: string, location: StableBalance['location'], amount: number, source: string) => {
        if (STABLES.has(coin) && Math.abs(amount) >= 0.01) stables.push({ asset: coin as 'USDT' | 'USDC', location, amount, source });
      };

      for (const a of spot) add(a.coin, 'funding', num(a.available) + num(a.frozen) + num(a.locked), 'Spot account');
      let futuresUpl = 0;
      let futuresEquity = 0;
      for (const list of futAccts) {
        for (const a of list) {
          const upl = num(a.unrealizedPL);
          futuresUpl += upl;
          futuresEquity += num(a.usdtEquity) || num(a.accountEquity);
          // accountEquity includes uPnL; uPnL is counted separately via positions
          add(a.marginCoin, 'trading', num(a.accountEquity) - upl, `${a.marginCoin}-M Futures`);
        }
      }
      for (const r of flexible.resultList ?? []) add(r.productCoin, 'earn', num(r.holdAmount), 'Earn Flexible');
      for (const r of fixed.resultList ?? []) add(r.productCoin, 'earn', num(r.holdAmount), 'Earn Fixed');
      if (cfd.stable) stables.push(cfd.stable);

      const positions: Position[] = [];
      let marginUsed = 0;
      for (const list of futPos) {
        for (const p of list) {
          const size = num(p.total);
          if (size === 0) continue;
          const mark = num(p.markPrice);
          marginUsed += num(p.marginSize);
          positions.push({
            symbol: p.symbol,
            side: p.holdSide === 'short' ? 'short' : 'long',
            quantity: Math.abs(size),
            avgPrice: num(p.openPriceAvg),
            currentPrice: mark,
            unrealizedPnl: num(p.unrealizedPL),
            marketValue: Math.abs(size * mark),
            leverage: num(p.leverage) || null,
            liquidationPrice: num(p.liquidationPrice) > 0 ? num(p.liquidationPrice) : null,
            margin: num(p.marginSize) || null,
            category: guessCategory(p.symbol),
            assetClass: 'crypto-perp',
          });
        }
      }

      await this.addFunding(positions, warnings);

      positions.push(...cfd.positions);
      const futuresMargin = marginUsed;
      marginUsed += cfd.marginUsed;
      const stableTotal = stables.reduce((s, b) => s + b.amount, 0);

      return {
        accountId: this.account.id,
        exchange: 'bitget',
        label: this.account.label,
        // Non-stable spot coins are intentionally excluded (derivatives + stables focus)
        // stables already include the CFD cash balance; add its floating PnL
        equity: stableTotal + futuresUpl + cfd.pnl,
        availableBalance: futAccts.flat().reduce((s, a) => s + num(a.available), 0),
        unrealizedPnl: futuresUpl + cfd.pnl,
        marginUsed,
        marginRatio: futuresEquity > 0 ? futuresMargin / futuresEquity : null,
        positions,
        stables,
        cfd: cfd.state ? [cfd.state] : undefined,
        fetchedAt: new Date().toISOString(),
        isDelayed: false,
        warnings: warnings.length ? warnings : undefined,
      };
    }
  }

  /**
   * Deposits/withdrawals. UTA: /api/v3/account/{deposit,withdrawal}-records (verified live: `size` is
   * gross incl. fee, `fee` is negative, `recordId` is the chain tx hash). Classic: V2 wallet records
   * (same field semantics assumed; not verified against a classic account).
   */
  /** Earn API generation: V3 for unified accounts (V2 rejects them with 40085), V2 for classic */
  private earnApi(): 'v2' | 'v3' {
    if (this.unified == null) throw new Error('account mode not detected yet');
    return this.unified ? 'v3' : 'v2';
  }

  /** Savings interest (orderType pay_interest), flexible + fixed. Paid ~18:30 UTC for the UTC+8 day */
  async fetchEarnInterest(sinceMs: number, untilMs: number): Promise<EarnInterest[]> {
    const v = this.earnApi();
    const out = new Map<string, EarnInterest>();
    // No working cursor (idLessThan is ignored): a full page means split the window
    const window = async (periodType: string, start: number, end: number): Promise<void> => {
      const r = await this.signedGet<{ resultList?: BitgetEarnRecord[] }>(`/api/${v}/earn/savings/records`,
        { periodType, orderType: 'pay_interest', startTime: String(start), endTime: String(end), limit: '100' });
      const rows = r.resultList ?? [];
      if (rows.length >= 100 && end - start > 60_000) {
        const mid = Math.floor((start + end) / 2);
        await window(periodType, start, mid);
        await window(periodType, mid + 1, end);
        return;
      }
      for (const row of rows) {
        const coin = String(pick(row, 'coinName', 'productCoin', 'coin', 'settleCoinName')).toUpperCase();
        if (!isEarnStable(coin)) continue;
        const t = num(row.ts);
        out.set(row.orderId, this.earnRecord({
          id: `interest:${row.orderId}`, asset: coin, amount: num(row.amount), time: t, day: accrualDay(t),
          productId: String(pick(row, 'productId') || coin), kind: periodType === 'fixed' ? 'locked' : 'interest',
        }));
      }
    };
    // ≤ 90 days per query
    for (const periodType of ['flexible', 'fixed']) {
      for (let start = sinceMs; start < untilMs; start += 89 * 86_400_000) {
        await window(periodType, start, Math.min(untilMs, start + 89 * 86_400_000 - 1));
      }
    }
    return [...out.values()];
  }

  async fetchEarn(): Promise<{ holdings: EarnHolding[]; products: EarnProduct[] }> {
    const v = this.earnApi();
    const [list, flexible, fixed] = await Promise.all([
      this.signedGet<BitgetEarnProduct[]>(`/api/${v}/earn/savings/product`, {}),
      this.signedGet<{ resultList?: BitgetEarnAsset[] }>(`/api/${v}/earn/savings/assets`, { periodType: 'flexible' }),
      this.signedGet<{ resultList?: BitgetEarnAsset[] }>(`/api/${v}/earn/savings/assets`, { periodType: 'fixed' }).catch(() => ({ resultList: [] })),
    ]);
    const ladder = (rows: Array<Record<string, string>> | undefined, lo: string, hi: string): EarnTier[] =>
      (rows ?? []).map((a) => ({ min: num(a[lo]), max: num(a[hi]) || null, apr: pct(a.currentApy) ?? 0 })).sort((a, b) => a.min - b.min);
    const products: EarnProduct[] = [];
    for (const p of list ?? []) {
      if (!isEarnStable(p.coin)) continue;
      const tiers = ladder(p.apyList, 'minStepVal', 'maxStepVal');
      const fixedTerm = p.periodType === 'fixed';
      products.push({
        key: `bitget:${p.productId}`, exchange: 'bitget', productId: p.productId, asset: p.coin.toUpperCase(),
        type: fixedTerm ? 'locked' : 'flexible',
        apr: tiers[0]?.apr ?? null, aprFloating: false,
        // A single band is just the rate; keep the list for ladders only
        tiers: tiers.length > 1 ? tiers : [], tiersAdditive: false,
        termDays: fixedTerm ? num(p.period) || null : null,
        available: p.status === 'in_progress', status: p.status,
        tag: p.productLevel && p.productLevel !== 'normal' ? p.productLevel : undefined,
      });
    }
    const holdings: EarnHolding[] = [];
    for (const [rows, type] of [[flexible.resultList, 'flexible'], [fixed.resultList, 'locked']] as const) {
      for (const a of rows ?? []) {
        if (!isEarnStable(a.productCoin) || num(a.holdAmount) < 0.01) continue;
        const tiers = ladder(a.apy, 'minApy', 'maxApy');
        holdings.push(this.earnHolding({
          productId: a.productId, asset: a.productCoin.toUpperCase(), type, amount: num(a.holdAmount),
          baseApr: tiers[0]?.apr ?? null, tiers, tiersAdditive: false,
          yesterday: a.lastProfit != null ? num(a.lastProfit) : null, cumulative: a.totalProfit != null ? num(a.totalProfit) : null,
        }));
      }
    }
    return { holdings, products };
  }

  async fetchFlows(sinceMs: number, untilMs = Date.now()): Promise<FundFlow[]> {
    // The record endpoints have no usable cursor here: a full page means more rows in the window,
    // so split it in half until every page is complete
    const { flows, full } = await this.flowsPage(sinceMs, untilMs);
    if (!full || untilMs - sinceMs < 60_000) return flows;
    const mid = Math.floor((sinceMs + untilMs) / 2);
    return [...await this.fetchFlows(sinceMs, mid), ...await this.fetchFlows(mid + 1, untilMs)];
  }

  private async flowsPage(sinceMs: number, untilMs: number): Promise<{ flows: FundFlow[]; full: boolean }> {
    const LIMIT = 100;
    const params = { startTime: String(sinceMs), endTime: String(untilMs), limit: String(LIMIT) };
    let unified = this.unified;
    let rows: [BitgetFlowRow[], BitgetFlowRow[]];
    if (unified !== true) {
      try {
        rows = await Promise.all([
          this.signedGet<BitgetFlowRow[]>('/api/v2/spot/wallet/withdrawal-records', params),
          this.signedGet<BitgetFlowRow[]>('/api/v2/spot/wallet/deposit-records', params),
        ]);
      } catch (err) {
        if (!(err instanceof BitgetApiError && err.code === '40085')) throw err;
        unified = true;
      }
    }
    if (unified === true) {
      rows = await Promise.all([
        this.signedGet<BitgetFlowRow[]>('/api/v3/account/withdrawal-records', params),
        this.signedGet<BitgetFlowRow[]>('/api/v3/account/deposit-records', params),
      ]);
    }
    const [wd, dep] = rows!;
    const status = (s: string): FundFlow['status'] => (s === 'success' ? 'done' : /fail|reject|cancel/i.test(s) ? 'failed' : 'pending');
    const flows: FundFlow[] = [];
    for (const [list, direction] of [[wd, 'out'], [dep, 'in']] as const) {
      for (const r of list ?? []) {
        const coin = stableCoin(r.coin);
        if (!coin) continue;
        const fee = Math.abs(num(r.fee));
        const size = num(r.size);
        const t = num(r.createdTime ?? r.cTime);
        const u = num(r.updatedTime ?? r.uTime);
        const st = status(r.status);
        flows.push({
          id: `${direction}:${r.orderId}`,
          direction,
          coin,
          amount: direction === 'out' ? size - fee : size,
          fee: direction === 'out' ? fee : 0,
          txId: lower(r.recordId ?? r.tradeId),
          address: lower(r.toAddress),
          network: r.chain ?? null,
          time: t,
          doneTime: st === 'done' ? u || t : null,
          status: st,
        });
      }
    }
    return { flows, full: (wd?.length ?? 0) >= LIMIT || (dep?.length ?? 0) >= LIMIT };
  }

  /** Current funding rate + next payment for perps (public endpoint, per symbol) */
  private async addFunding(positions: Position[], warnings: string[]): Promise<void> {
    const perps = positions.filter((p) => p.assetClass === 'crypto-perp');
    if (!perps.length) return;
    const quotes = await this.sticky('Funding rates', warnings, async () => {
      const out = new Map<string, FundingQuote>();
      await Promise.all([...new Set(perps.map((p) => p.symbol))].map(async (symbol) => {
        const productType = symbol.endsWith('USDC') ? 'USDC-FUTURES' : symbol.endsWith('USD') ? 'COIN-FUTURES' : 'USDT-FUTURES';
        const r = await cachedPublic(`bitget:fund:${symbol}`, 60_000, async () => {
          const res = await fetch(`${BASE}/api/v2/mix/market/current-fund-rate?${new URLSearchParams({ symbol, productType })}`);
          const body = (await res.json()) as { code: string; msg: string; data: Array<{ fundingRate: string; fundingRateInterval: string; nextUpdate: string }> };
          if (body.code !== '00000') throw new Error(`current-fund-rate ${symbol}: ${body.msg}`);
          return body.data[0];
        });
        if (r) out.set(symbol, { rate: num(r.fundingRate), nextTime: num(r.nextUpdate) || null, intervalH: num(r.fundingRateInterval) || null });
      }));
      return out;
    }, new Map<string, FundingQuote>(), true);
    for (const p of perps) applyFunding(p, quotes.get(p.symbol));
  }

  private async signedGet<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const timestamp = Date.now().toString();
    const qs = new URLSearchParams(params).toString();
    const requestPath = qs ? `${path}?${qs}` : path;
    const signature = createHmac('sha256', this.apiSecret).update(timestamp + 'GET' + requestPath).digest('base64');

    const res = await fetch(`${BASE}${requestPath}`, {
      headers: {
        'ACCESS-KEY': this.apiKey,
        'ACCESS-SIGN': signature,
        'ACCESS-TIMESTAMP': timestamp,
        'ACCESS-PASSPHRASE': this.passphrase,
        'Content-Type': 'application/json',
        locale: 'en-US',
      },
    });

    const text = await res.text();
    let body: { code: string; msg: string; data: T };
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`Bitget ${path} ${res.status}: ${text.substring(0, 200)}`);
    }
    if (!res.ok || body.code !== '00000') {
      throw new BitgetApiError(`Bitget ${path} ${res.status} code ${body.code}: ${body.msg}`, String(body.code));
    }
    return body.data;
  }
}
