import { useMemo, useState, type ReactNode } from 'react';
import type { EarnEvent, EarnHolding, EarnProductView, EarnResponse, EarnTier, ExchangeType } from '../types';
import { useEarn } from '../hooks/usePortfolio';
import { Tile } from '../components/KpiRow';
import { CardHeader, EmptyState, ExchangeTag, Segmented } from '../components/ui';
import { EarnInterestChart, fmtInterest, type DayBar } from '../components/EarnInterestChart';
import { EXCHANGES, earnUrl } from '../lib/exchanges';
import { fmtUSD, timeAgo } from '../lib/format';
import { tr, locale } from '../lib/i18n';

type AssetFilter = 'all' | 'USDT' | 'USDC' | 'other';
type Range = '30' | '90' | 'all';

const DAY_MS = 86_400_000;
const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

function useStored<T extends string>(key: string, allowed: readonly T[], def: T): [T, (v: T) => void] {
  const [v, set] = useState<T>(() => {
    try { const s = localStorage.getItem(key) as T | null; return s && allowed.includes(s) ? s : def; } catch { return def; }
  });
  return [v, (n: T) => { set(n); try { localStorage.setItem(key, n); } catch { /* ignore */ } }];
}

const assetOk = (f: AssetFilter, a: string) => (f === 'all' ? true : f === 'other' ? a !== 'USDT' && a !== 'USDC' : a === f);
const pct = (v: number | null | undefined, d = 2) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`);
const amt = (n: number | null) => (n == null ? '∞' : n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}K` : `${+n.toFixed(2)}`);
const typeLabel = (t: EarnHolding['type'], term?: number | null) =>
  t === 'flexible' ? tr('活期', 'Flexible') : t === 'locked' ? (term ? tr(`定期 ${term} 天`, `Locked ${term}d`) : tr('定期', 'Locked')) : tr('链上', 'On-chain');

/** Product label linking to the venue's earn page (new tab) */
function ProductLink({ exchange, type, asset, children }: { exchange: ExchangeType; type: EarnHolding['type']; asset: string; children: ReactNode }) {
  const url = earnUrl(exchange, type, asset);
  if (!url) return <>{children}</>;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="hover:text-accent hover:underline underline-offset-2"
      title={tr(`在 ${EXCHANGES[exchange].name} 打开`, `Open on ${EXCHANGES[exchange].name}`)}>
      {children}<span className="ml-1 text-text-muted">↗</span>
    </a>
  );
}

/** "基础 1.67% + 3.00% ≤5K" / ladder "6.00% ≤300 · 2.48% 300–1M" */
function bandsText(base: number | null, tiers: EarnTier[], additive: boolean): string {
  if (!tiers.length) return '';
  if (additive) {
    return `${tr('基础', 'base')} ${pct(base)} + ${tiers.map((t) => `${pct(t.apr)} ${t.min > 0 ? `${amt(t.min)}–` : '≤'}${amt(t.max)}`).join(' / ')}`;
  }
  return tiers.map((t) => `${pct(t.apr)} ${t.min > 0 ? `${amt(t.min)}–` : '≤'}${amt(t.max)}`).join(' · ');
}

/** Best rate the product pays (on its best band) and the amount that band covers */
function bestRate(p: EarnProductView): { apr: number | null; cap: number | null } {
  if (!p.tiers.length) return { apr: p.apr, cap: null };
  if (p.tiersAdditive) {
    const top = p.tiers.reduce((a, b) => (b.apr > a.apr ? b : a));
    return { apr: (p.apr ?? 0) + top.apr, cap: top.max != null ? top.max - top.min : null };
  }
  const top = p.tiers.reduce((a, b) => (b.apr > a.apr ? b : a));
  return { apr: top.apr, cap: top.max != null ? top.max - top.min : null };
}

export function EarnPage() {
  const { data, isLoading, error, isFetching } = useEarn();
  const [asset, setAsset] = useStored<AssetFilter>('unify.earnAsset', ['all', 'USDT', 'USDC', 'other'], 'all');
  const [range, setRange] = useStored<Range>('unify.earnRange', ['30', '90', 'all'], '30');

  if (isLoading) return <div className="card"><EmptyState>{tr('加载理财数据…', 'Loading earn data…')}</EmptyState></div>;
  if (error || !data) return <div className="card"><EmptyState>{tr('理财数据加载失败', 'Failed to load earn data')}: {error?.message}</EmptyState></div>;

  return (
    <div className={`space-y-4 transition-opacity ${isFetching ? 'opacity-95' : ''}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Segmented value={asset} onChange={setAsset} options={[
          { value: 'all', label: tr('全部', 'All') }, { value: 'USDT', label: 'USDT' }, { value: 'USDC', label: 'USDC' }, { value: 'other', label: tr('其他稳定币', 'Other') },
        ]} />
        <Segmented value={range} onChange={setRange} options={[
          { value: '30', label: '30D' }, { value: '90', label: '90D' }, { value: 'all', label: tr('全部', 'All') },
        ]} />
        <span className="text-[12px] text-text-muted">{tr('按计息日（UTC）统计；利息次日到账', 'By accrual day (UTC); interest is paid the next day')}</span>
      </div>
      <EarnBody data={data} asset={asset} range={range} />
    </div>
  );
}

function EarnBody({ data, asset, range }: { data: EarnResponse; asset: AssetFilter; range: Range }) {
  const today = utcDay(Date.now());
  const yesterday = utcDay(Date.now() - DAY_MS);
  const labels = useMemo(() => Object.fromEntries(data.accounts.map((a) => [a.accountId, a.label])), [data.accounts]);

  const holdings = data.holdings.filter((h) => assetOk(asset, h.asset)).sort((a, b) => b.amount - a.amount);
  const daily = data.daily.filter((d) => assetOk(asset, d.asset));
  const principal = holdings.reduce((s, h) => s + h.amount, 0);
  const withApr = holdings.filter((h) => h.apr != null);
  const aprBase = withApr.reduce((s, h) => s + h.amount, 0);
  const blended = aprBase > 0 ? withApr.reduce((s, h) => s + h.amount * (h.apr ?? 0), 0) / aprBase : null;
  const estDaily = withApr.reduce((s, h) => s + (h.amount * (h.apr ?? 0)) / 365, 0);

  const byDay = new Map<string, DayBar>();
  for (const d of daily) {
    const b = byDay.get(d.day) ?? { day: d.day, parts: {}, total: 0, balance: null, partial: d.day === today };
    b.parts[d.exchange] = (b.parts[d.exchange] ?? 0) + d.amount;
    b.total += d.amount;
    byDay.set(d.day, b);
  }
  // Principal per day: only meaningful for "all assets" (balances are recorded per account, not per coin)
  const balByDay = new Map<string, number>();
  if (asset === 'all') for (const b of data.balances) balByDay.set(b.day, (balByDay.get(b.day) ?? 0) + b.amount);

  const firstDay = daily.length ? daily.reduce((m, d) => (d.day < m ? d.day : m), daily[0].day) : yesterday;
  const start = range === 'all' ? firstDay : utcDay(Date.now() - (Number(range) - 1) * DAY_MS);
  const bars: DayBar[] = [];
  const end = byDay.has(today) ? today : yesterday;
  for (let t = Date.parse(`${start}T00:00:00Z`); utcDay(t) <= end; t += DAY_MS) {
    const day = utcDay(t);
    const b = byDay.get(day) ?? { day, parts: {}, total: 0, balance: null, partial: day === today };
    b.balance = balByDay.get(day) ?? null;
    bars.push(b);
  }
  const sum = (from: string, to = yesterday) => daily.filter((d) => d.day >= from && d.day <= to).reduce((s, d) => s + d.amount, 0);
  const yest = sum(yesterday);
  const avg7 = sum(utcDay(Date.now() - 7 * DAY_MS)) / 7;
  const rangeDays = bars.filter((b) => !b.partial).length || 1;
  const rangeSum = bars.filter((b) => !b.partial).reduce((s, b) => s + b.total, 0);
  const allSum = daily.filter((d) => d.day <= yesterday).reduce((s, d) => s + d.amount, 0);
  const byAsset = (a: string) => holdings.filter((h) => h.asset === a).reduce((s, h) => s + h.amount, 0);

  return (
    <>
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <Tile label={tr('理财本金', 'Earn principal')} value={fmtUSD(principal)}
          foot={<span className="num">USDT {fmtUSD(byAsset('USDT'))} · USDC {fmtUSD(byAsset('USDC'))}</span>} />
        <Tile label={tr('当前加权年化', 'Blended APR now')} value={pct(blended)}
          hint={tr('各持仓按本金加权：基础利率 + 阶梯加息', 'Amount-weighted: base rate + bonus bands')}
          foot={<span className="num">{tr('预计', 'est.')} {fmtInterest(estDaily)}/{tr('天', 'day')} · {fmtUSD(estDaily * 30)}/{tr('月', 'mo')}</span>} />
        <Tile label={tr('昨日利息', 'Yesterday')} value={fmtInterest(yest)}
          foot={<span className="num">{tr('7 日均', '7d avg')} {fmtInterest(avg7)}{principal > 0 ? ` · ${tr('折合', '≈')} ${pct((yest * 365) / principal)}` : ''}</span>} />
        <Tile label={range === 'all' ? tr('区间利息（全部）', 'Interest (all)') : tr(`近 ${range} 日利息`, `Last ${range}d interest`)} value={fmtInterest(rangeSum)}
          foot={<span className="num">{tr('日均', 'avg/day')} {fmtInterest(rangeSum / rangeDays)}</span>} />
        <Tile label={tr('累计已记录利息', 'Total recorded')} value={fmtInterest(allSum)}
          foot={<span>{daily.length ? tr(`自 ${firstDay}`, `since ${firstDay}`) : '—'}</span>} />
      </div>

      <section className="card overflow-hidden">
        <CardHeader title={tr('每日利息', 'Daily interest')} sub={tr('按交易所堆叠 · 悬停查看明细', 'stacked by venue · hover for details')} />
        {bars.some((b) => b.total > 0) ? <EarnInterestChart bars={bars} /> : <EmptyState>{tr('暂无利息记录（首次同步约在启动 1 分钟后）', 'No interest records yet (first sync ~1 min after start)')}</EmptyState>}
      </section>

      <HoldingsTable holdings={holdings} labels={labels} daily={daily} yesterday={yesterday} />
      <ProductRadar products={data.products.filter((p) => assetOk(asset, p.asset))} events={data.events} holdings={holdings} />
      <EventsFeed events={data.events.filter((e) => assetOk(asset, e.asset))} products={data.products} />
      <SyncStatus data={data} />
    </>
  );
}

function HoldingsTable({ holdings, labels, daily, yesterday }: {
  holdings: EarnHolding[]; labels: Record<string, string>; daily: EarnResponse['daily']; yesterday: string;
}) {
  const recYest = (h: EarnHolding) => daily.filter((d) => d.day === yesterday && d.accountId === h.accountId && d.asset === h.asset).reduce((s, d) => s + d.amount, 0);
  // Several products of one coin on one account share their records: show the venue's own per-product figure then
  const shared = (h: EarnHolding) => holdings.filter((x) => x.accountId === h.accountId && x.asset === h.asset).length > 1;
  return (
    <section className="card overflow-hidden">
      <CardHeader title={tr('当前理财持仓', 'Earn holdings')} sub={tr('有效年化 = 基础利率 + 本金所在阶梯的加息', 'effective APR = base rate + the bonus bands your amount falls in')} />
      {holdings.length === 0 ? <EmptyState>{tr('没有稳定币理财持仓', 'No stablecoin earn holdings')}</EmptyState> : (
        <div className="overflow-x-auto">
          <table className="data">
            <thead><tr>
              <th>{tr('账户', 'Account')}</th><th>{tr('币种', 'Asset')}</th>
              <th className="r">{tr('本金', 'Amount')}</th><th className="r">{tr('有效年化', 'Eff. APR')}</th><th>{tr('产品', 'Product')}</th><th>{tr('利率构成', 'Rate breakdown')}</th>
              <th className="r">{tr('预计日收益', 'Est. / day')}</th><th className="r">{tr('昨日实收', 'Yesterday')}</th><th className="r">{tr('累计收益', 'Cumulative')}</th>
            </tr></thead>
            <tbody>
              {holdings.map((h) => {
                const y = shared(h) ? h.yesterday ?? null : recYest(h);
                return (
                  <tr key={`${h.accountId}:${h.productKey}`}>
                    <td><ExchangeTag exchange={h.exchange} label={labels[h.accountId] ?? EXCHANGES[h.exchange].name} /></td>
                    <td className="font-medium">{h.asset}</td>
                    <td className="r num">{fmtUSD(h.amount, { decimals: true })}</td>
                    <td className="r num font-semibold">{pct(h.apr)}</td>
                    <td className="text-text-secondary"><ProductLink exchange={h.exchange} type={h.type} asset={h.asset}>{typeLabel(h.type)}</ProductLink></td>
                    <td className="text-text-muted text-[12px]">{bandsText(h.baseApr, h.tiers, h.tiersAdditive) || (h.baseApr != null ? `${tr('浮动', 'floating')} ${pct(h.baseApr)}` : '—')}</td>
                    <td className="r num">{h.apr != null ? fmtInterest((h.amount * h.apr) / 365) : '—'}</td>
                    <td className="r num text-text-secondary">{y == null ? '—' : fmtInterest(y)}</td>
                    <td className="r num text-text-secondary">{h.cumulative != null ? fmtInterest(h.cumulative) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ProductRadar({ products, events, holdings }: { products: EarnProductView[]; events: EarnEvent[]; holdings: EarnHolding[] }) {
  const [onlyOpen, setOnlyOpen] = useState(true);
  const [showVip, setShowVip] = useState(false);
  const [all, setAll] = useState(false);
  const weekAgo = Date.now() - 7 * DAY_MS;
  const newKeys = new Set(events.filter((e) => e.kind === 'new' && e.time >= weekAgo).map((e) => e.key));
  const changed = new Set(events.filter((e) => e.kind !== 'new' && e.time >= Date.now() - 3 * DAY_MS).map((e) => e.key));
  // Your best rate per coin, to flag products that pay clearly more
  const mine = new Map<string, number>();
  for (const h of holdings) if (h.apr != null) mine.set(h.asset, Math.max(mine.get(h.asset) ?? 0, h.apr));

  const rows = products
    .filter((p) => (!onlyOpen || (p.available && !p.removed)) && (showVip || !p.tag))
    .map((p) => ({ p, best: bestRate(p) }))
    .sort((a, b) => (b.best.apr ?? -1) - (a.best.apr ?? -1));
  const shown = all ? rows : rows.slice(0, 25);

  return (
    <section className="card overflow-hidden">
      <CardHeader title={tr('稳定币理财产品', 'Stablecoin earn products')} sub={tr('各交易所当前在售 · 每 30 分钟扫描', 'listed by each venue · scanned every 30 min')} right={
        <>
          <label className="chip inline-flex items-center gap-1.5 cursor-pointer"><input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} />{tr('只看可申购', 'Open only')}</label>
          <label className="chip inline-flex items-center gap-1.5 cursor-pointer"><input type="checkbox" checked={showVip} onChange={(e) => setShowVip(e.target.checked)} />{tr('含 VIP / 专属', 'Incl. VIP / special')}</label>
        </>
      } />
      {rows.length === 0 ? <EmptyState>{tr('暂无产品数据（首次扫描约在启动 30 秒后）', 'No products yet (first scan ~30 s after start)')}</EmptyState> : (
        <div className="overflow-x-auto">
          <table className="data">
            <thead><tr>
              <th>{tr('交易所', 'Venue')}</th><th>{tr('币种', 'Asset')}</th>
              <th className="r">{tr('最高年化', 'Top APR')}</th><th>{tr('额度', 'Band')}</th><th>{tr('类型', 'Type')}</th><th className="r">{tr('基础年化', 'Base APR')}</th>
              <th>{tr('额外 / 备注', 'Extra / notes')}</th><th>{tr('首次发现', 'First seen')}</th>
            </tr></thead>
            <tbody>
              {shown.map(({ p, best }) => {
                const better = !p.held && best.apr != null && mine.has(p.asset) && best.apr - (mine.get(p.asset) ?? 0) >= 0.01;
                return (
                  <tr key={p.key} className={p.removed || !p.available ? 'opacity-50' : ''}>
                    <td><ExchangeTag exchange={p.exchange as ExchangeType} /></td>
                    <td className="font-medium">{p.asset}</td>
                    <td className={`r num font-semibold ${better ? 'text-profit' : ''}`} title={better ? tr('高于你当前该币种最高年化 1pt 以上', '≥ 1 pt above your best rate on this coin') : undefined}>{pct(best.apr)}</td>
                    <td className="num text-text-muted text-[12px]">{best.cap != null ? `≤ ${amt(best.cap)}` : p.tiers.length ? tr('不限', 'no cap') : ''}</td>
                    <td className="text-text-secondary"><ProductLink exchange={p.exchange} type={p.type} asset={p.asset}>{typeLabel(p.type, p.termDays)}{p.name ? <span className="text-text-muted"> · {p.name}</span> : null}</ProductLink></td>
                    <td className="r num text-text-secondary">{p.tiers.length && p.tiersAdditive ? pct(p.apr) : p.aprFloating ? `~${pct(p.apr)}` : pct(p.apr)}</td>
                    <td className="text-[12px]">
                      <span className="inline-flex flex-wrap gap-1 items-center">
                        {newKeys.has(p.key) && <span className="chip !text-accent !border-accent/40">NEW</span>}
                        {changed.has(p.key) && <span className="chip !text-delayed !border-delayed/40">{tr('有变动', 'changed')}</span>}
                        {p.held && <span className="chip !text-profit !border-profit/40">{tr('持有中', 'held')}</span>}
                        {p.tag && <span className="chip">{p.tag}</span>}
                        {p.removed ? <span className="chip">{tr('已下架', 'delisted')}</span> : !p.available && <span className="chip">{tr('暂停 / 售罄', 'paused / sold out')}</span>}
                        {p.extra && <span className="text-text-muted truncate max-w-[260px]" title={p.extra}>{p.extra}</span>}
                        {!p.tiersAdditive && p.tiers.length > 1 && <span className="text-text-muted">{bandsText(null, p.tiers, false)}</span>}
                      </span>
                    </td>
                    <td className="text-text-muted text-[12px] num">{new Date(p.firstSeen).toLocaleDateString(locale(), { month: 'short', day: 'numeric' })}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {rows.length > 25 && (
            <div className="px-5 py-3 text-center">
              <button className="chip hover:border-border-hover" onClick={() => setAll(!all)}>{all ? tr('收起', 'Show less') : tr(`显示全部 ${rows.length} 个`, `Show all ${rows.length}`)}</button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function eventText(e: EarnEvent, p: EarnProductView | undefined): { icon: string; text: string } {
  switch (e.kind) {
    case 'new': return { icon: '🆕', text: `${e.before === 'relisted' ? tr('重新上架', 'relisted') : tr('新上架', 'new listing')}：${e.after ?? ''}` };
    case 'removed': return { icon: '🗑️', text: tr(`已下架（原 ${e.before}）`, `delisted (was ${e.before})`) };
    case 'apr': return { icon: '📈', text: `${p?.tiersAdditive && p.tiers.length ? tr('基础年化', 'base APR') : tr('年化', 'APR')} ${e.before} → ${e.after}` };
    case 'tiers': return { icon: '🎚️', text: `${tr('阶梯 / 加息', 'bands')} ${e.before} → ${e.after}` };
    case 'extra': return { icon: '🎁', text: `${tr('额外奖励', 'extra rewards')} ${e.before} → ${e.after}` };
    case 'status': return { icon: e.after === 'available' ? '✅' : '⛔', text: e.after === 'available' ? tr('恢复申购', 'open for subscription') : tr('暂停申购 / 售罄', 'paused / sold out') };
  }
}

function EventsFeed({ events, products }: { events: EarnEvent[]; products: EarnProductView[] }) {
  const [all, setAll] = useState(false);
  const byKey = new Map(products.map((p) => [p.key, p]));
  const shown = all ? events : events.slice(0, 15);
  return (
    <section className="card overflow-hidden">
      <CardHeader title={tr('产品变动', 'Product changes')} sub={tr('新上架 · 利率 / 加息 / 申购状态变化（同时推送 Discord）', 'new listings · rate / bonus / availability changes (also sent to Discord)')} />
      {events.length === 0 ? (
        <EmptyState>{tr('已记录各交易所产品基线，之后的新产品和利率变动会出现在这里', 'Product baseline recorded; new products and rate changes will show up here')}</EmptyState>
      ) : (
        <div className="px-5 pb-4 space-y-1.5">
          {shown.map((e) => {
            const p = byKey.get(e.key);
            const { icon, text } = eventText(e, p);
            return (
              <div key={e.id} className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
                <span className="num text-text-muted text-[12px] w-[92px] shrink-0">{new Date(e.time).toLocaleString(locale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</span>
                <span>{icon}</span>
                <ExchangeTag exchange={e.exchange} />
                <span className="font-medium">{e.asset}</span>
                <span className="text-text-muted"><ProductLink exchange={e.exchange} type={e.type} asset={e.asset}>{typeLabel(e.type, p?.termDays)}{e.name ? ` · ${e.name}` : ''}</ProductLink></span>
                {e.held && <span className="chip !text-profit !border-profit/40">{tr('持有中', 'held')}</span>}
                <span className="text-text-secondary num">{text}</span>
              </div>
            );
          })}
          {events.length > 15 && (
            <div className="pt-2 text-center">
              <button className="chip hover:border-border-hover" onClick={() => setAll(!all)}>{all ? tr('收起', 'Show less') : tr(`显示全部 ${events.length} 条`, `Show all ${events.length}`)}</button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function SyncStatus({ data }: { data: EarnResponse }) {
  if (!data.accounts.length) return null;
  return (
    <div className="text-[11px] text-text-muted flex flex-wrap gap-x-4 gap-y-1 px-1">
      {data.accounts.map((a) => (
        <span key={a.accountId} className={a.error ? 'text-loss/80' : ''} title={a.error ?? undefined}>
          {a.label}: {tr('利息', 'interest')} {a.interestSyncedAt ? timeAgo(a.interestSyncedAt) : '—'} · {tr('产品', 'products')} {a.productsSyncedAt ? timeAgo(a.productsSyncedAt) : '—'}{a.error ? ` · ${a.error.substring(0, 80)}` : ''}
        </span>
      ))}
    </div>
  );
}
