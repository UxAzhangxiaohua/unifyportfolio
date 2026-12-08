export type ExchangeType = 'ibkr' | 'binance' | 'okx' | 'hyperliquid' | 'bybit' | 'bitget' | 'mt5';

/** 'cfd' = TradFi CFD (gold, forex, indices, oil) */
export type AssetClass = 'stock' | 'etf' | 'crypto-spot' | 'crypto-perp' | 'crypto-future' | 'option' | 'cfd';

export type StableLocation = 'trading' | 'funding' | 'earn';

export interface StableBalance {
  asset: 'USDT' | 'USDC';
  location: StableLocation;
  amount: number;
  source?: string;
}

export interface OptionDetails {
  underlying: string;
  type: 'call' | 'put';
  strike: number;
  expiry: string;
  /**
   * Position-level greeks: already multiplied by quantity and signed for side
   * (a short position flips the sign). delta/gamma are in underlying units,
   * theta is USD per calendar day, vega is USD per 1 vol point (1% IV).
   */
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  vega?: number | null;
  /** Mark implied volatility as a decimal (0.52 = 52%) */
  iv?: number | null;
  /** Underlying / index price in USD used for $delta and scenario PnL */
  underlyingPrice?: number | null;
  /** Exact expiry/delivery time (ms epoch) when the venue reports it; else assume 08:00 UTC on `expiry` */
  expiryTs?: number | null;
  /** Order price tick size (in premium currency) when known */
  tickSize?: number | null;
  /** Set when premium/prices are quoted in a coin (e.g. BTC) rather than USD */
  premiumCcy?: string;
  /** Underlying units per contract of `quantity` (OKX BTC-USD options: 0.01). Omitted = 1 */
  /** null = the venue has a multiplier but it could not be fetched (PnL unknown, never assume 1) */
  contractMultiplier?: number | null;
}

export interface Position {
  symbol: string;
  side: 'long' | 'short' | 'flat';
  quantity: number;
  avgPrice: number;
  currentPrice: number;
  unrealizedPnl: number;
  marketValue: number;
  leverage: number | null;
  liquidationPrice: number | null;
  /** Initial margin held by this position (USD), when the venue reports it */
  margin?: number | null;
  /** Funding received (+) / paid (−) since open, USD; null = venue doesn't expose it */
  fundingPnl?: number | null;
  /** Predicted rate for the next settlement, per interval (positive = longs pay) */
  fundingRate?: number | null;
  fundingIntervalH?: number | null;
  nextFundingTime?: number | null;
  /** Estimated next payment: + receive / − pay (USD) */
  nextFunding?: number | null;
  /** CFD (MT5): SL / TP price; price PnL (USD) if closed there */
  sl?: number | null;
  tp?: number | null;
  tpPnl?: number | null;
  slPnl?: number | null;
  assetClass: AssetClass;
  option?: OptionDetails;
  /** Perps / futures: stock / crypto / xau from venue metadata */
  category?: 'stock' | 'crypto' | 'xau' | 'option';
  maintMargin?: number | null;
  /** Backend liquidation tiers (backend liquidation.ts) */
  liq?: LiqRisk;
}

/** Distances in %: adverse move of the underlying (leveraged-ETF perps ÷ their factor) */
export interface LiqRisk {
  /** Venue liquidation price vs mark */
  venueDistance: number | null;
  /** min(venue distance, account cross buffer) ÷ ETF factor */
  distance: number | null;
  /** 0 safe · 1 warn · 2 danger · 3 critical */
  tier: number;
  levels: number[];
  tierClass: string;
}

export interface AccountLiqRisk {
  /** Maintenance margin ÷ margin balance (fraction; 1 = liquidation) */
  mmr: number | null;
  mmrTier: number;
  mmrLevels: number[];
  /** % move of every cross position against it at once that liquidates the account */
  buffer: number | null;
}

/** CFD / margin account metrics (Bitget CFD, Bybit TradFi). Monetary values in USD. */
export interface CfdAccountState {
  /** Display name of the CFD sub-account, e.g. "Bitget CFD" */
  name: string;
  /** Only equity is known (venue doesn't expose margin/positions, e.g. Bybit TradFi/MT5) */
  equityOnly?: boolean;
  /** Account currency as reported by the venue (values here are converted to USD) */
  currency: string;
  balance: number;
  equity: number;
  /** equity − balance */
  floatingPnl: number;
  usedMargin: number;
  freeMargin: number;
  /** equity / usedMargin × 100 (%); null when no margin is used */
  marginLevel: number | null;
  /** Account leverage setting, e.g. 2000 for 1:2000; null when unlimited/unknown */
  leverage: number | null;
  /** Raw leverage text when not numeric (e.g. "unlimited") */
  leverageText?: string;
  /** Margin-call / stop-out thresholds in margin-level % */
  marginCallLevel: number | null;
  stopOutLevel: number | null;
  /** Σ position notional (USD) / equity — the account's actual leverage */
  effectiveLeverage: number | null;
  /** Σ position notional in USD */
  notional: number;
  /** usedMargin is an estimate (Σ notional ÷ leverage) — the venue didn't report it */
  marginEstimated?: boolean;
}

export interface AccountSnapshot {
  accountId: string;
  exchange: ExchangeType;
  label: string;
  equity: number;
  availableBalance: number;
  unrealizedPnl: number;
  marginUsed: number | null;
  marginRatio: number | null;
  positions: Position[];
  stables: StableBalance[];
  fetchedAt: string;
  isDelayed: boolean;
  error?: string;
  warnings?: string[];
  /** Present for CFD / margin-broker accounts (one per CFD sub-account) */
  cfd?: CfdAccountState[];
  maintMargin?: number | null;
  marginBalance?: number | null;
  risk?: AccountLiqRisk;
}

export type TransferState = 'in_transit' | 'completed' | 'external_out' | 'external_in' | 'failed';

export interface TransferView {
  id: string;
  state: TransferState;
  coin: string;
  amount: number;
  fee: number;
  fromAccount: string | null;
  toAccount: string | null;
  network: string | null;
  /** ms */
  startedAt: number;
  arrivedAt: number | null;
  /** Withdrawal to a configured cash-out address */
  payout?: boolean;
}

export interface PayoutView {
  id: string;
  account: string;
  coin: string;
  amount: number;
  fee: number;
  network: string | null;
  status: 'pending' | 'done' | 'failed';
  /** ms */
  time: number;
}

export interface PayoutsResponse {
  configured: boolean;
  payouts: PayoutView[];
}

export interface TransfersResponse {
  inTransit: number;
  transfers: TransferView[];
}

export interface PortfolioResponse {
  /** Σ account equity + funds in transit between tracked accounts */
  totalEquity: number;
  inTransit?: number;
  totalUnrealizedPnl: number;
  accounts: AccountSnapshot[];
  timestamp: string;
}

export interface HistoryPoint {
  t: number; // unix seconds
  v: number; // equity value
}

export interface HistoryResponse {
  points: HistoryPoint[];
  pnl: number;
  pnlPercent: number;
  period: string;
  /** Total scope: points before this unix time are reconstructed (before the first recorded sample) */
  backfilledBefore?: number;
}

export interface MetricsResponse {
  sharpeRatio: number | null;
  maxDrawdown: number;
  maxDrawdownPercent: number;
  totalEquity: number;
  /** estimated: measured from a reconstructed (pre-history) point */
  changes: Record<string, { pnl: number; percent: number; estimated?: boolean } | null>;
}

export type TimePeriod = '1h' | '4h' | '24h' | '1w' | '30d' | 'all';

/** xau = gold (and any other commodity / FX); stock includes index contracts (NAS100, USTEC) */
export type TradeCategory = 'stock' | 'crypto' | 'xau' | 'option';


export interface ClosedTrade {
  id: string;
  accountId: string;
  exchange: ExchangeType;
  symbol: string;
  side: 'long' | 'short';
  /** null when unknown (MT5 close whose opening deal is outside the history window) */
  entryPrice: number | null;
  exitPrice: number;
  quantity: number;
  realizedPnl: number;
  pnlPercent: number;
  /** null when the venue's close record doesn't say when the position was opened */
  entryTime: string | null;
  exitTime: string;
  durationSeconds: number | null;
  category?: TradeCategory;
  /** venue = the venue's own trade / closed-position history (exact, net of fees); inferred = from position changes */
  source?: 'venue' | 'inferred';
  fees?: number;
}

export interface TradesResponse {
  trades: ClosedTrade[];
}

// === Earn (stablecoin savings) ===

/** One interest / reward payment from a venue's earn history (stablecoins only, USD ≈ amount) */
export interface EarnInterest {
  /** Stable across calls: `${accountId}:${venue record id}` */
  id: string;
  accountId: string;
  exchange: ExchangeType;
  asset: string;
  amount: number;
  /** Payment time, unix ms */
  time: number;
  /** Accrual day (UTC, YYYY-MM-DD) — the day the interest was earned, usually the day before payment */
  day: string;
  /** Venue product id (or coin when the venue has one product per coin) */
  productId: string;
  /** 'interest' | 'realtime' | 'bonus' | 'locked' | 'onchain' … */
  kind: string;
}

/** An APR band: `apr` applies to the part of the amount in [min, max) (max null = no cap) */
export interface EarnTier { min: number; max: number | null; apr: number }

/** A stablecoin earn product as listed by the venue (APRs are fractions: 0.03 = 3 %) */
export interface EarnProduct {
  /** `${exchange}:${productId}` */
  key: string;
  exchange: ExchangeType;
  productId: string;
  asset: string;
  type: 'flexible' | 'locked' | 'onchain';
  /** Venue display name / protocol, when it has one */
  name?: string;
  /** Headline APR: the floating base rate, or the first band for laddered products */
  apr: number | null;
  /** Base rate moves with the market (only big moves count as a change) */
  aprFloating: boolean;
  /** Bonus bands (additive = on top of `apr`) or a ladder (not additive = the band's whole rate) */
  tiers: EarnTier[];
  tiersAdditive: boolean;
  /** Extra rewards text (airdrop APR, bonus events) — any change counts */
  extra?: string;
  termDays: number | null;
  available: boolean;
  status: string;
  minAmount?: number | null;
  /** Pool quota left (asset units), when the venue reports it */
  quotaLeft?: number | null;
  /** e.g. 'vip', 'new user' — products not every account can buy */
  tag?: string;
}

/** A current earn holding of an account */
export interface EarnHolding {
  accountId: string;
  exchange: ExchangeType;
  /** Matches EarnProduct.key when the product is listed */
  productKey: string;
  productId: string;
  asset: string;
  type: EarnProduct['type'];
  amount: number;
  /** Effective APR on this amount (base + bonus bands / ladder blend), null = unknown */
  apr: number | null;
  /** Bands the effective APR was blended from */
  tiers: EarnTier[];
  tiersAdditive: boolean;
  baseApr: number | null;
  /** Venue's own "yesterday" / cumulative figures, when reported */
  yesterday?: number | null;
  cumulative?: number | null;
}

export interface EarnEvent {
  id: number;
  /** unix ms */
  time: number;
  kind: 'new' | 'removed' | 'apr' | 'tiers' | 'extra' | 'status';
  key: string;
  exchange: ExchangeType;
  asset: string;
  type: EarnProduct['type'];
  name?: string;
  before?: string;
  after?: string;
  /** The user holds this product */
  held: boolean;
}

export interface EarnProductView extends EarnProduct {
  firstSeen: number;
  lastChange: number | null;
  held: boolean;
  /** Not listed in the latest scans (kept a while after removal) */
  removed: boolean;
}

export interface EarnResponse {
  asOf: string;
  holdings: EarnHolding[];
  /** Interest per accrual day (UTC), account and asset */
  daily: Array<{ day: string; accountId: string; exchange: ExchangeType; asset: string; amount: number }>;
  /** Recorded earn principal per day (last value seen that day) */
  balances: Array<{ day: string; accountId: string; amount: number }>;
  products: EarnProductView[];
  events: EarnEvent[];
  accounts: Array<{ accountId: string; exchange: ExchangeType; label: string; interestSyncedAt: string | null; productsSyncedAt: string | null; error: string | null }>;
}
