import type { ExchangeType } from '../types';
import { tr } from './i18n';

export const EXCHANGES: Record<ExchangeType, { name: string; short: string; color: string }> = {
  binance: { name: 'Binance', short: 'BN', color: '#F0B90B' },
  okx: { name: 'OKX', short: 'OKX', color: '#A3ABBD' },
  bybit: { name: 'Bybit', short: 'BB', color: '#FF6B3D' },
  bitget: { name: 'Bitget', short: 'BG', color: '#3AA8F5' },
  hyperliquid: { name: 'Hyperliquid', short: 'HL', color: '#5EEAD4' },
  ibkr: { name: 'IBKR', short: 'IB', color: '#6E8BFF' },
  mt5: { name: 'MT5', short: 'MT5', color: '#C084FC' },
};

export const EXCHANGE_ORDER: ExchangeType[] = ['binance', 'okx', 'bybit', 'bitget', 'hyperliquid', 'mt5', 'ibkr'];

/**
 * Venue page for an earn product (checked 2026-12-08). Only Binance has a per-coin page; Bitget,
 * Bybit and OKX open their product-category list (Bitget's ?productCoin= does not filter it).
 */
export function earnUrl(exchange: ExchangeType, type: 'flexible' | 'locked' | 'onchain', asset: string): string | null {
  switch (exchange) {
    case 'binance': return `https://www.binance.com/en/earn/${encodeURIComponent(asset.toUpperCase())}`;
    case 'bitget': return type === 'onchain' ? 'https://www.bitget.com/finance/onchain-earn' : 'https://www.bitget.com/finance/savings';
    case 'bybit': return type === 'onchain' ? 'https://www.bybit.com/en/earn/on-chain-earn/' : 'https://www.bybit.com/en/earn/easy-earn/';
    case 'okx': return type === 'onchain' ? 'https://www.okx.com/earn/onchain-earn' : 'https://www.okx.com/earn/simple-earn';
    default: return null;
  }
}

export const locationLabel = (l: 'trading' | 'funding' | 'earn') =>
  ({ trading: tr('交易账户', 'Trading'), funding: tr('资金账户', 'Funding'), earn: tr('理财', 'Earn') })[l];
