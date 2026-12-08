import { createHmac } from 'node:crypto';
import { accrualDay, applyFunding, BaseConnector, cachedPublic, isEarnStable, lower, num, parseOptionSymbol, pct, stableCoin, type FundingQuote } from './base.js';
import type { AccountConfig, AccountSnapshot, BybitCredentials, ClosedTrade, EarnHolding, EarnInterest, EarnProduct, EarnTier, FundFlow, Position, StableBalance, TradeCategory } from '../types.js';
import { guessCategory } from '../categories.js';

// Bybit V5 API (Unified Trading Account). Read-only key is sufficient.
const BASE = 'https://api.bybit.com';
const RECV_WINDOW = '10000';
const STABLES = new Set(['USDT', 'USDC', 'BUSD', 'TUSD', 'FDUSD', 'USDE', 'DAI']);

interface BybitResponse<T> {
  retCode: number;
  retMsg: string;
  result: T;
}

interface BybitCoin {
  coin: string;
  walletBalance: string;
  usdValue: string;
  unrealisedPnl: string;
}

interface BybitWallet {
  accountType: string;
  totalEquity: string;
  totalAvailableBalance: string;
  totalPerpUPL: string;
  totalInitialMargin: string;
  accountIMRate: string;
  totalMaintenanceMargin?: string;
  totalMarginBalance?: string;
  coin: BybitCoin[];
}

/** /v5/position/closed-pnl row: one per closing order (closedPnl is net of open + close fees) */
interface BybitClosedPnl {
  symbol: string;
  orderId: string;
  side: 'Buy' | 'Sell'; // side of the closing order: Buy closes a short
  closedSize: string;
  avgEntryPrice: string;
  avgExitPrice: string;
  closedPnl: string;
  openFee?: string;
  closeFee?: string;
  createdTime: string;
  updatedTime: string;
}

interface BybitPosition {
  symbol: string;
  side: 'Buy' | 'Sell' | '';
  size: string;
  avgPrice: string;
  markPrice: string;
  unrealisedPnl: string;
  positionValue: string;
  leverage: string;
  liqPrice: string;
  positionIM?: string;
  positionMM?: string;
  createdTime?: string;
  delta?: string;
  gamma?: string;
  vega?: string;
  theta?: string;
}

/** Public option ticker — greeks are per 1 contract (1 unit of underlying) */
interface BybitOptionTicker {
  symbol: string;
  delta: string;
  gamma: string;
  vega: string;
  theta: string;
  markIv: string;
  underlyingPrice: string;
  indexPrice: string;
}

interface BybitFundCoin { coin: string; walletBalance: string }
/** /v5/asset/asset-overview — the only V5 endpoint that exposes the TradFi (MT5 CFD) account */
interface BybitAssetOverview {
  list: Array<{ accountType: string; totalEquity: string; coinDetail?: Array<{ coin: string; equity: string }> }>;
}
interface BybitEarnPos { coin: string; amount: string; productId?: string; totalPnl?: string; yesterdayYield?: string }
interface BybitEarnYield { id: string; productId: string; coin: string; amount: string; yieldType: string; status: string; createdAt: string }
interface BybitEarnProduct {
  category: string; productId: string; coin: string; estimateApr: string; status: string; minStakeAmount?: string; duration?: string; term?: number;
  hasTieredApr?: boolean; tierAprDetails?: Array<{ min: string; max: string; estimateApr: string }>;
  bonusEvents?: Array<Record<string, unknown>>; remainingPoolAmount?: string; swapCoin?: string;
}
const EARN_CATEGORIES = [['FlexibleSaving', 'flexible'], ['OnChain', 'onchain']] as const;

interface BybitWithdrawal { withdrawId: string; coin: string; chain: string; amount: string; withdrawFee: string; toAddress: string; txID: string; status: string; createTime: string; updateTime: string }
interface BybitDeposit { id: string; coin: string; chain: string; amount: string; toAddress: string; txID: string; status: number; successAt: string }

/** /v5/account/transaction-log row. `size` = position size after the entry; SETTLEMENT `funding` is signed cash (− paid) */
interface BybitTxLog { id: string; symbol: string; type: string; funding: string; size: string; transactionTime: string }
interface LedgerRow { sym: string; t: number; settle: boolean; funding: number; size: number }
interface BybitLinearTicker { fundingRate: string; nextFundingTime: string; fundingIntervalHour?: string }

const DAY = 86_400_000;
/** transaction-log allows at most 7 days per query */
const LOG_WINDOW = 7 * DAY - 60_000;
/** Don't look further back than this for funding since open */
const LEDGER_MAX_AGE = 30 * DAY;

interface BybitInstrument { symbol: string; deliveryTime: string; priceFilter: { tickSize: string } }
/** Instrument specs never change for a listed option — cache across polls */
const instrumentCache = new Map<string, { expiryTs: number | null; tickSize: number | null }>();

export class BybitConnector extends BaseConnector {
  private apiKey: string;
  private apiSecret: string;
  /** Linear transaction log (settlements + trades), used for funding since open. In memory; refilled on restart */
  private ledger = new Map<string, LedgerRow>();
  private ledgerFrom = 0;
  private ledgerTo = 0;

  constructor(account: AccountConfig) {
    super(account);
    const creds = account.credentials as BybitCredentials;
    this.apiKey = creds.apiKey;
    this.apiSecret = creds.apiSecret;
  }

  async fetch(): Promise<AccountSnapshot> {
    const warnings: string[] = [];
    try {
      const [walletRes, linearUsdt, linearUsdc] = await Promise.all([
        this.signedGet<{ list: BybitWallet[] }>('/v5/account/wallet-balance', { accountType: 'UNIFIED' }),
        this.signedGet<{ list: BybitPosition[] }>('/v5/position/list', { category: 'linear', settleCoin: 'USDT' }),
        this.signedGet<{ list: BybitPosition[] }>('/v5/position/list', { category: 'linear', settleCoin: 'USDC' }),
      ]);
      const [options, fund, earnFlex, earnChain, overview] = await Promise.all([
        this.sticky('Options', warnings, () => this.signedGet<{ list: BybitPosition[] }>('/v5/position/list', { category: 'option' }), { list: [] }, true),
        this.sticky('Funding', warnings, () => this.signedGet<{ balance: BybitFundCoin[] }>('/v5/asset/transfer/query-account-coins-balance', { accountType: 'FUND', coin: 'USDT,USDC' }), { balance: [] }),
        this.sticky('Earn', warnings, () => this.signedGet<{ list: BybitEarnPos[] }>('/v5/earn/position', { category: 'FlexibleSaving' }), { list: [] }),
        this.sticky('On-chain Earn', warnings, () => this.signedGet<{ list: BybitEarnPos[] }>('/v5/earn/position', { category: 'OnChain' }), { list: [] }, true),
        this.sticky('TradFi', warnings, () => this.signedGet<BybitAssetOverview>('/v5/asset/asset-overview', {}), { list: [] }),
      ]);

      const wallet = walletRes.list[0];
      if (!wallet) throw new Error('Bybit: no UNIFIED wallet returned');

      const stables: StableBalance[] = [];
      const add = (coin: string, location: StableBalance['location'], amount: number, source: string) => {
        if ((coin === 'USDT' || coin === 'USDC') && Math.abs(amount) >= 0.01) stables.push({ asset: coin, location, amount, source });
      };
      for (const c of wallet.coin ?? []) add(c.coin, 'trading', num(c.walletBalance), 'Unified Trading');
      for (const c of fund.balance ?? []) add(c.coin, 'funding', num(c.walletBalance), 'Funding account');
      for (const e of earnFlex.list ?? []) add(e.coin, 'earn', num(e.amount), 'Flexible Savings');
      for (const e of earnChain.list ?? []) add(e.coin, 'earn', num(e.amount), 'On-chain Earn');
      // TradFi (MT5 CFD) account: equity only (incl. floating CFD PnL) — positions aren't exposed via V5
      const tradfi = (overview.list ?? []).find((a) => a.accountType === 'TradFi');
      const tradfiEquity = num(tradfi?.totalEquity);
      for (const c of tradfi?.coinDetail ?? []) add(c.coin, 'trading', num(c.equity), 'TradFi (CFD)');

      const positions: Position[] = [];

      // Spot holdings (non-stable coins) — kept for completeness, hidden by default in the UI
      for (const c of wallet.coin ?? []) {
        const qty = num(c.walletBalance);
        if (qty === 0 || STABLES.has(c.coin)) continue;
        const usd = num(c.usdValue);
        positions.push({
          symbol: c.coin,
          side: qty > 0 ? 'long' : 'short',
          quantity: Math.abs(qty),
          avgPrice: 0,
          currentPrice: Math.abs(usd / qty),
          unrealizedPnl: 0,
          marketValue: Math.abs(usd),
          leverage: null,
          liquidationPrice: null,
          assetClass: 'crypto-spot',
        });
      }

      // Stock / ETF / commodity perps (GOOGLUSDT, SOXSUSDT, XAUUSDT) — the name alone reads as crypto
      const linearOpen = [...linearUsdt.list, ...linearUsdc.list].some((p) => num(p.size) !== 0);
      const symbolTypes = linearOpen
        ? await this.sticky('Instrument types', warnings, () => this.linearSymbolTypes(), new Map<string, string>(), true)
        : new Map<string, string>();
      for (const p of [...linearUsdt.list, ...linearUsdc.list]) {
        const size = num(p.size);
        if (size === 0) continue;
        positions.push({
          symbol: p.symbol,
          side: p.side === 'Sell' ? 'short' : 'long',
          quantity: size,
          avgPrice: num(p.avgPrice),
          currentPrice: num(p.markPrice),
          unrealizedPnl: num(p.unrealisedPnl),
          marketValue: Math.abs(num(p.positionValue)),
          leverage: num(p.leverage) || null,
          liquidationPrice: num(p.liqPrice) || null,
          margin: num(p.positionIM) || null,
          maintMargin: num(p.positionMM) || null,
          category: bybitCategory(p.symbol, symbolTypes.size ? symbolTypes.get(p.symbol) ?? '' : undefined),
          // Dated linear futures look like BTCUSDT-27DEC24 / BTC-27DEC24
          assetClass: /-\d{1,2}[A-Z]{3}\d{2}$/.test(p.symbol) ? 'crypto-future' : 'crypto-perp',
        });
      }

      // Funding: current rate + next payment (public tickers), and funding since open (transaction log)
      const linear = [...linearUsdt.list, ...linearUsdc.list].filter((p) => num(p.size) !== 0);
      const perps = positions.filter((p) => p.assetClass === 'crypto-perp');
      if (perps.length) {
        const [quotes, paid] = await Promise.all([
          this.sticky('Funding rates', warnings, () => this.fundingQuotes(perps.map((p) => p.symbol)), new Map<string, FundingQuote>(), true),
          this.sticky('Funding history', warnings, () => this.fundingSinceOpen(linear), new Map<string, number>()),
        ]);
        for (const p of perps) {
          applyFunding(p, quotes.get(p.symbol));
          p.fundingPnl = paid.get(p.symbol) ?? null;
        }
      }

      const openOptions = (options.list ?? []).filter((p) => num(p.size) !== 0);
      // One sticky key for all tickers (per-symbol keys grew stickyCache forever); the closure
      // returns the map so a failed cycle serves the last good tickers
      const tickers = openOptions.length
        ? await this.sticky('Option tickers', warnings, async () => {
            const rows = await Promise.all(openOptions.map(async (p) => {
              const t = await this.publicGet<{ list: BybitOptionTicker[] }>('/v5/market/tickers', { category: 'option', symbol: p.symbol });
              return [p.symbol, t.list?.[0]] as const;
            }));
            return new Map(rows.filter((r): r is readonly [string, BybitOptionTicker] => !!r[1]));
          }, new Map<string, BybitOptionTicker>(), true)
        : new Map<string, BybitOptionTicker>();

      // Specs are cached for the process lifetime; a failed lookup is simply retried next cycle
      await Promise.all(openOptions.filter((p) => !instrumentCache.has(p.symbol)).map(async (p) => {
        try {
          const r = await this.publicGet<{ list: BybitInstrument[] }>('/v5/market/instruments-info', { category: 'option', symbol: p.symbol });
          const i = r.list?.[0];
          if (i) instrumentCache.set(p.symbol, { expiryTs: num(i.deliveryTime) || null, tickSize: num(i.priceFilter?.tickSize) || null });
        } catch { /* expiry falls back to 08:00 UTC, tick size unknown */ }
      }));

      for (const p of openOptions) {
        const size = num(p.size);
        const spec = instrumentCache.get(p.symbol);
        const parsed = parseOptionSymbol(p.symbol.replace(/-(USDT|USDC)$/, ''));
        const t = tickers.get(p.symbol);
        const sign = p.side === 'Sell' ? -1 : 1;
        // Prefer per-contract ticker greeks × size × side; fall back to the position's own (already position-level) greeks
        const greek = (perContract: string | undefined, positionLevel: string | undefined) =>
          perContract != null && perContract !== '' ? num(perContract) * size * sign
          : positionLevel != null && positionLevel !== '' ? num(positionLevel) : null;
        positions.push({
          symbol: p.symbol,
          side: p.side === 'Sell' ? 'short' : 'long',
          quantity: size,
          avgPrice: num(p.avgPrice),
          currentPrice: num(p.markPrice),
          unrealizedPnl: num(p.unrealisedPnl),
          marketValue: Math.abs(num(p.positionValue)),
          leverage: null,
          liquidationPrice: null,
          assetClass: 'option',
          option: parsed ? {
            ...parsed,
            delta: greek(t?.delta, p.delta),
            gamma: greek(t?.gamma, p.gamma),
            theta: greek(t?.theta, p.theta),
            vega: greek(t?.vega, p.vega),
            iv: t?.markIv ? num(t.markIv) : null,
            underlyingPrice: t ? num(t.underlyingPrice) || num(t.indexPrice) || null : null,
            expiryTs: spec?.expiryTs ?? null,
            tickSize: spec?.tickSize ?? null,
          } : undefined,
        });
      }

      const offTrading = stables.filter((s) => s.location !== 'trading').reduce((s, b) => s + b.amount, 0);
      const upl = positions.reduce((s, p) => s + p.unrealizedPnl, 0);

      return {
        accountId: this.account.id,
        exchange: 'bybit',
        label: this.account.label,
        equity: num(wallet.totalEquity) + offTrading + tradfiEquity,
        availableBalance: num(wallet.totalAvailableBalance),
        unrealizedPnl: upl,
        marginUsed: num(wallet.totalInitialMargin),
        marginRatio: wallet.accountIMRate ? num(wallet.accountIMRate) : null,
        // Unified cross margin: accountMMRate = totalMaintenanceMargin ÷ totalMarginBalance (verified live 2026-11-28)
        maintMargin: wallet.totalMaintenanceMargin != null ? num(wallet.totalMaintenanceMargin) : null,
        marginBalance: wallet.totalMarginBalance != null ? num(wallet.totalMarginBalance) : null,
        positions,
        stables,
        cfd: tradfi && Math.abs(tradfiEquity) >= 0.01 ? [{
          name: 'Bybit TradFi (MT5)', equityOnly: true, currency: 'USDT',
          balance: tradfiEquity, equity: tradfiEquity, floatingPnl: 0, usedMargin: 0, freeMargin: 0,
          marginLevel: null, leverage: null, marginCallLevel: null, stopOutLevel: null, effectiveLeverage: null, notional: 0,
        }] : undefined,
        fetchedAt: new Date().toISOString(),
        isDelayed: false,
        warnings: warnings.length ? warnings : undefined,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[bybit] ${this.account.id}: ${msg}`);
      return this.makeErrorSnapshot(msg);
    }
  }

  /** On-chain + off-chain withdrawals and on-chain deposits. Query window is capped at 7 days. */
  async fetchFlows(sinceMs: number, untilMs = Date.now()): Promise<FundFlow[]> {
    // ≤ 7 days per query
    sinceMs = Math.max(sinceMs, untilMs - 7 * 86_400_000 + 60_000);
    // The record endpoints have no usable cursor here: a full page means more rows in the window,
    // so split it in half until every page is complete
    const { flows, full } = await this.flowsPage(sinceMs, untilMs);
    if (!full || untilMs - sinceMs < 60_000) return flows;
    const mid = Math.floor((sinceMs + untilMs) / 2);
    return [...await this.fetchFlows(sinceMs, mid), ...await this.fetchFlows(mid + 1, untilMs)];
  }

  private async flowsPage(sinceMs: number, untilMs: number): Promise<{ flows: FundFlow[]; full: boolean }> {
    const LIMIT = 50;
    const range = { startTime: String(sinceMs), endTime: String(untilMs), limit: String(LIMIT) };
    const [wd, dep] = await Promise.all([
      this.signedGet<{ rows: BybitWithdrawal[] }>('/v5/asset/withdraw/query-record', { ...range, withdrawType: '2' }),
      this.signedGet<{ rows: BybitDeposit[] }>('/v5/asset/deposit/query-record', range),
    ]);
    const flows: FundFlow[] = [];
    for (const w of wd.rows ?? []) {
      const coin = stableCoin(w.coin);
      if (!coin) continue;
      const status: FundFlow['status'] = w.status === 'success' || w.status === 'BlockchainConfirmed' ? 'done'
        : ['CancelByUser', 'Reject', 'Fail'].includes(w.status) ? 'failed' : 'pending';
      flows.push({
        id: `out:${w.withdrawId}`, direction: 'out', coin, amount: num(w.amount), fee: num(w.withdrawFee),
        txId: lower(w.txID), address: lower(w.toAddress), network: w.chain || null,
        time: num(w.createTime), doneTime: status === 'done' ? num(w.updateTime) || null : null, status,
      });
    }
    for (const d of dep.rows ?? []) {
      const coin = stableCoin(d.coin);
      if (!coin) continue;
      // 3 success, 10012 credited to funding pool; 4 failed; others pending
      const status: FundFlow['status'] = d.status === 3 || d.status === 10012 ? 'done' : d.status === 4 ? 'failed' : 'pending';
      flows.push({
        id: `in:${d.id}`, direction: 'in', coin, amount: num(d.amount), fee: 0,
        txId: lower(d.txID), address: lower(d.toAddress), network: d.chain || null,
        time: num(d.successAt), doneTime: status === 'done' ? num(d.successAt) || null : null, status,
      });
    }
    return { flows, full: (wd.rows ?? []).length >= LIMIT || (dep.rows ?? []).length >= LIMIT };
  }

  /**
   * Closed positions: /v5/position/closed-pnl (linear + option; ≤ 7 days per query, 2 years back).
   */
  async fetchClosedTrades(sinceMs: number): Promise<ClosedTrade[]> {
    const types = await this.linearSymbolTypes().catch(() => new Map<string, string>());
    const out: ClosedTrade[] = [];
    for (const category of ['linear', 'option'] as const) {
      for (let end = Date.now(); end > sinceMs; end -= 7 * DAY) {
        const start = Math.max(sinceMs, end - 7 * DAY + 1000);
        const rows = await this.paged<BybitClosedPnl>('/v5/position/closed-pnl', { category, startTime: String(start), endTime: String(end) });
        for (const r of rows) {
          const fees = -(num(r.openFee) + num(r.closeFee));
          out.push(this.trade({
            id: `bybit:${category}:${r.orderId}:${r.updatedTime}`,
            symbol: r.symbol,
            side: r.side === 'Buy' ? 'short' : 'long',
            entryPrice: num(r.avgEntryPrice),
            exitPrice: num(r.avgExitPrice),
            quantity: num(r.closedSize),
            pnl: num(r.closedPnl),
            fees,
            entryTime: null,
            exitTime: num(r.updatedTime),
            category: category === 'option' ? 'option' : bybitCategory(r.symbol, types.get(r.symbol)),
          }));
        }
      }
    }
    return out;
  }

  /** /v5/earn/yield — daily payouts (≈ 00:50 UTC for the previous day); ≤ 30 days per query */
  async fetchEarnInterest(sinceMs: number, untilMs: number): Promise<EarnInterest[]> {
    const out = new Map<string, EarnInterest>();
    for (const [category, type] of EARN_CATEGORIES) {
      for (let start = sinceMs; start < untilMs; start += 30 * 86_400_000) {
        const end = Math.min(untilMs, start + 30 * 86_400_000 - 1);
        const rows = await this.paged<BybitEarnYield>('/v5/earn/yield', { category, startTime: String(start), endTime: String(end) });
        for (const r of rows) {
          if (!isEarnStable(r.coin) || (r.status && r.status !== 'Success')) continue;
          const t = num(r.createdAt);
          out.set(r.id, this.earnRecord({
            id: `yield:${r.id}`, asset: r.coin.toUpperCase(), amount: num(r.amount), time: t, day: accrualDay(t),
            productId: r.productId, kind: type === 'onchain' ? 'onchain' : r.yieldType === 'Normal' ? 'interest' : (r.yieldType || 'interest').toLowerCase(),
          }));
        }
      }
    }
    return [...out.values()];
  }

  async fetchEarn(): Promise<{ holdings: EarnHolding[]; products: EarnProduct[] }> {
    const products: EarnProduct[] = [];
    const holdings: EarnHolding[] = [];
    for (const [category, type] of EARN_CATEGORIES) {
      const [list, pos] = await Promise.all([
        cachedPublic(`bybit:earn:${category}`, 60_000, () => this.publicGet<{ list: BybitEarnProduct[] }>('/v5/earn/product', { category })),
        this.signedGet<{ list: BybitEarnPos[] }>('/v5/earn/position', { category }),
      ]);
      const byId = new Map<string, EarnProduct>();
      for (const p of list.list ?? []) {
        if (!isEarnStable(p.coin)) continue;
        const base = pct(p.estimateApr);
        // Tier rates include the base rate: store the bonus on top of it
        const tiers: EarnTier[] = (p.hasTieredApr ? p.tierAprDetails ?? [] : [])
          .map((t) => ({ min: num(t.min), max: num(t.max) > 0 ? num(t.max) : null, apr: Math.max(0, (pct(t.estimateApr) ?? 0) - (base ?? 0)) }))
          .filter((t) => t.apr > 1e-6)
          .sort((a, b) => a.min - b.min);
        const bonus = (p.bonusEvents ?? []).map((e) => JSON.stringify(e)).join(' ');
        const prod: EarnProduct = {
          key: `bybit:${p.productId}`, exchange: 'bybit', productId: p.productId, asset: p.coin.toUpperCase(), type,
          name: p.swapCoin ? `via ${p.swapCoin}` : undefined,
          apr: base, aprFloating: true, tiers, tiersAdditive: true, extra: bonus ? `bonus ${bonus.substring(0, 200)}` : undefined,
          termDays: num(p.term) || null, available: p.status === 'Available', status: p.status,
          minAmount: num(p.minStakeAmount) || null,
          quotaLeft: p.remainingPoolAmount && num(p.remainingPoolAmount) >= 0 ? num(p.remainingPoolAmount) : null,
        };
        products.push(prod);
        byId.set(p.productId, prod);
      }
      for (const h of pos.list ?? []) {
        if (!isEarnStable(h.coin) || num(h.amount) < 0.01) continue;
        const prod = h.productId ? byId.get(h.productId) : undefined;
        holdings.push(this.earnHolding({
          productId: h.productId ?? h.coin, asset: h.coin.toUpperCase(), type, amount: num(h.amount),
          baseApr: prod?.apr ?? null, tiers: prod?.tiers ?? [], tiersAdditive: true,
          yesterday: h.yesterdayYield != null ? num(h.yesterdayYield) : null, cumulative: h.totalPnl != null ? num(h.totalPnl) : null,
        }));
      }
    }
    return { holdings, products };
  }

  /** All rows of a cursor-paginated list endpoint */
  private async paged<T>(path: string, params: Record<string, string>): Promise<T[]> {
    const all: T[] = [];
    let cursor = '';
    for (let page = 0; page < 20; page++) {
      const r = await this.signedGet<{ list: T[]; nextPageCursor?: string }>(path, { ...params, limit: '100', ...(cursor ? { cursor } : {}) });
      all.push(...(r.list ?? []));
      if (!r.nextPageCursor || (r.list ?? []).length < 100) break;
      cursor = r.nextPageCursor;
    }
    return all;
  }

  /** symbol → symbolType ('stock', 'ETF', 'commodity', 'forex', 'innovation', '') */
  private linearSymbolTypes(): Promise<Map<string, string>> {
    return cachedPublic('bybit:symbolTypes', 6 * 3_600_000, async () => {
      const m = new Map<string, string>();
      let cursor = '';
      for (let page = 0; page < 10; page++) {
        const r = await this.publicGet<{ list: Array<{ symbol: string; symbolType?: string }>; nextPageCursor?: string }>(
          '/v5/market/instruments-info', { category: 'linear', limit: '1000', ...(cursor ? { cursor } : {}) });
        for (const i of r.list) m.set(i.symbol, i.symbolType ?? '');
        if (!r.nextPageCursor) break;
        cursor = r.nextPageCursor;
      }
      return m;
    });
  }

  private async fundingQuotes(symbols: string[]): Promise<Map<string, FundingQuote>> {
    const out = new Map<string, FundingQuote>();
    await Promise.all([...new Set(symbols)].map(async (symbol) => {
      const t = await cachedPublic(`bybit:ticker:${symbol}`, 60_000, async () =>
        (await this.publicGet<{ list: BybitLinearTicker[] }>('/v5/market/tickers', { category: 'linear', symbol })).list[0]);
      if (t) out.set(symbol, { rate: num(t.fundingRate), nextTime: num(t.nextFundingTime) || null, intervalH: num(t.fundingIntervalHour) || null });
    }));
    return out;
  }

  /** Fetch one ≤7-day window of the linear transaction log; returns the earliest time actually covered */
  private async loadLog(start: number, end: number): Promise<number> {
    let cursor = '';
    let earliest = end;
    for (let page = 0; page < 40; page++) {
      const r = await this.signedGet<{ list: BybitTxLog[]; nextPageCursor?: string }>('/v5/account/transaction-log', {
        accountType: 'UNIFIED', category: 'linear', startTime: String(start), endTime: String(end), limit: '50', ...(cursor ? { cursor } : {}),
      });
      for (const x of r.list ?? []) {
        const t = num(x.transactionTime);
        earliest = Math.min(earliest, t);
        this.ledger.set(x.id, { sym: x.symbol, t, settle: x.type === 'SETTLEMENT', funding: num(x.funding), size: num(x.size) });
      }
      cursor = r.nextPageCursor ?? '';
      if (!cursor) return start;
    }
    return earliest; // truncated (rows come newest first): only covered back to the oldest row seen
  }

  /**
   * Funding received (+) / paid (−) per symbol since the position was opened: the sum of SETTLEMENT
   * rows after max(createdTime, last log entry that left the position flat). createdTime alone can
   * predate a full close + reopen. Incremental: new rows every 5 min (or right after the hour, when
   * settlements post), history back-filled once.
   */
  private lastLedgerPoll = 0;
  private async fundingSinceOpen(linear: BybitPosition[]): Promise<Map<string, number>> {
    const now = Date.now();
    if (!this.ledgerTo) this.ledgerFrom = this.ledgerTo = now;
    const hourTurned = Math.floor(now / 3_600_000) !== Math.floor(this.lastLedgerPoll / 3_600_000) && now % 3_600_000 > 90_000;
    if (now - this.lastLedgerPoll > 5 * 60_000 || hourTurned) {
      for (let s = this.ledgerTo - 120_000; s < now; s += LOG_WINDOW) await this.loadLog(s, Math.min(s + LOG_WINDOW, now));
      this.ledgerTo = now;
      this.lastLedgerPoll = now;
    }
    const want = Math.max(Math.min(...linear.map((p) => num(p.createdTime) || now)), now - LEDGER_MAX_AGE);
    while (this.ledgerFrom > want + 1000) {
      const s = Math.max(want, this.ledgerFrom - LOG_WINDOW);
      const reached = await this.loadLog(s, this.ledgerFrom);
      this.ledgerFrom = reached;
      if (reached > s) break;
    }
    for (const [id, r] of this.ledger) if (r.t < now - LEDGER_MAX_AGE - DAY) this.ledger.delete(id);
    if (this.ledgerFrom < now - LEDGER_MAX_AGE - DAY) this.ledgerFrom = now - LEDGER_MAX_AGE - DAY;

    const rows = [...this.ledger.values()];
    const out = new Map<string, number>();
    for (const p of linear) {
      let from = num(p.createdTime);
      for (const r of rows) if (r.sym === p.symbol && !r.settle && r.size === 0 && r.t > from) from = r.t;
      let sum = 0;
      for (const r of rows) if (r.sym === p.symbol && r.settle && r.t > from) sum += r.funding;
      out.set(p.symbol, sum);
    }
    return out;
  }

  private async publicGet<T>(path: string, params: Record<string, string>): Promise<T> {
    const res = await fetch(`${BASE}${path}?${new URLSearchParams(params)}`);
    if (!res.ok) throw new Error(`Bybit ${path} ${res.status}`);
    const body = (await res.json()) as BybitResponse<T>;
    if (body.retCode !== 0) throw new Error(`Bybit ${path} retCode ${body.retCode}: ${body.retMsg}`);
    return body.result;
  }

  private async signedGet<T>(path: string, params: Record<string, string>): Promise<T> {
    const timestamp = Date.now().toString();
    const queryString = new URLSearchParams(params).toString();
    const signature = createHmac('sha256', this.apiSecret)
      .update(timestamp + this.apiKey + RECV_WINDOW + queryString)
      .digest('hex');

    const res = await fetch(`${BASE}${path}?${queryString}`, {
      headers: {
        'X-BAPI-API-KEY': this.apiKey,
        'X-BAPI-TIMESTAMP': timestamp,
        'X-BAPI-RECV-WINDOW': RECV_WINDOW,
        'X-BAPI-SIGN': signature,
      },
    });

    if (!res.ok) {
      throw new Error(`Bybit ${path} ${res.status}: ${(await res.text()).substring(0, 200)}`);
    }

    const body = (await res.json()) as BybitResponse<T>;
    if (body.retCode !== 0) {
      throw new Error(`Bybit ${path} retCode ${body.retCode}: ${body.retMsg}`);
    }
    return body.result;
  }
}

function bybitCategory(symbol: string, symbolType: string | undefined): TradeCategory {
  switch (symbolType) {
    case 'stock': case 'ETF': return 'stock';
    case 'commodity': case 'forex': return 'xau';
    case undefined: return guessCategory(symbol);
    default: return guessCategory(symbol) === 'xau' ? 'xau' : 'crypto';
  }
}
