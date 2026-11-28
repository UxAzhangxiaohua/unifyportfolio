import type { ReactNode } from 'react';
import type { AccountSnapshot } from '../types';
import { EXCHANGES } from '../lib/exchanges';
import { fmtCompact, fmtSigned, fmtUSD, pnlClass } from '../lib/format';
import { fmtLev } from '../lib/exposure';
import { liqTone, riskAccounts, type AccountRisk, type RiskGroup } from '../lib/risk';
import { tr } from '../lib/i18n';
import { CardHeader, EmptyState } from './ui';

function M({ label, value, foot, hint }: { label: string; value: ReactNode; foot?: ReactNode; hint?: string }) {
  return (
    <div className="flex flex-col gap-0.5 min-w-0" title={hint}>
      <span className="text-[11px] text-text-muted truncate">{label}</span>
      <span className="num text-[15px] font-semibold leading-tight truncate">{value}</span>
      {foot && <span className="text-[11px] text-text-muted truncate">{foot}</span>}
    </div>
  );
}

const TIER = () => [tr('安全', 'safe'), tr('警戒', 'warn'), tr('危险', 'danger'), tr('极危', 'critical')];

function GroupBlock({ r, g, kind, titled }: { r: AccountRisk; g: RiskGroup; kind: 'perp' | 'cfd'; titled: boolean }) {
  const mPct = g.equity > 0 ? g.margin / g.equity : null;
  return (
    <div className={`flex flex-col gap-3 ${titled && kind === 'cfd' ? 'pt-3 border-t border-border-card' : ''}`}>
      {titled && <div className="text-[11px] font-medium text-text-secondary">{kind === 'perp' ? tr('加密合约', 'Crypto perps') : tr('CFD 子账户', 'CFD sub-account')}</div>}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3">
        <M label={kind === 'perp' ? tr('交易权益', 'Trading equity') : tr('CFD 权益', 'CFD equity')} value={fmtUSD(g.equity, { decimals: false })}
          hint={kind === 'perp' ? tr('总权益 − 理财 − 资金账户 − CFD 子账户', 'Total − earn − funding − CFD sub-accounts') : undefined}
          foot={kind === 'perp' && Math.abs(r.a.equity - g.equity) >= 1 ? <>{tr('总', 'Total')} <span className="num">{fmtCompact(r.a.equity)}</span></> : undefined} />
        <M label={tr('保证金', 'Margin')} value={<>{g.marginEstimated && '≈'}{fmtUSD(g.margin, { decimals: false })}</>}
          hint={g.marginEstimated ? tr('交易所未提供，按 名义 ÷ 杠杆 估算', 'Not reported by the venue — estimated as notional ÷ leverage') : undefined}
          foot={mPct != null ? <span className={mPct >= 0.8 ? 'text-loss' : mPct >= 0.5 ? 'text-delayed' : ''}>{(mPct * 100).toFixed(1)}% {tr('权益', 'of eq.')}</span> : undefined} />
        <M label={tr('实际杠杆', 'Actual lev.')} value={g.lev != null ? fmtLev(g.lev) : '—'}
          hint={kind === 'perp' ? tr('合约总敞口 ÷ 交易权益', 'Perp gross exposure ÷ trading equity') : tr('CFD 名义价值 ÷ CFD 权益', 'CFD notional ÷ CFD equity')}
          foot={<>{tr('总敞口', 'Gross')} <span className="num">{fmtCompact(g.x.gross)}</span></>} />
        <M label={tr('多 / 空', 'Long / short')}
          value={<><span className="text-profit">{fmtCompact(g.x.long)}</span><span className="text-text-muted text-[12px]"> / </span><span className="text-loss">{fmtCompact(g.x.short)}</span></>} />
        <M label={tr('净敞口', 'Net')} value={<span className={pnlClass(g.x.net)}>{fmtSigned(g.x.net, { decimals: false })}</span>}
          foot={g.equity > 0 ? <>{tr('净杠杆', 'Net lev.')} <span className="num">{fmtLev(Math.abs(g.x.net) / g.equity)}</span></> : undefined} />
        {kind === 'cfd' ? (
          <M label={tr('保证金率', 'Margin level')} value={r.marginLevel != null ? `${r.marginLevel >= 10000 ? r.marginLevel.toFixed(0) : r.marginLevel.toFixed(1)}%` : '—'}
            hint={tr('权益 ÷ 已用保证金', 'Equity ÷ used margin')} foot={titled ? <>{tr('浮盈亏', 'uPnL')} <span className={`num ${pnlClass(g.upl)}`}>{fmtSigned(g.upl)}</span></> : undefined} />
        ) : r.liq != null ? (
          <M label={tr('最近强平', 'Nearest liq.')} value={<span className={liqTone(r.liq, r.liqTier)}>{r.liq.toFixed(1)}%</span>}
            hint={tr('距强平还差的标的不利波动（全仓时取交易所强平价与全仓同向缓冲中较近者；杠杆 ETF 按其倍数折算）', 'Adverse move of the underlying left before liquidation (cross: the nearer of the venue liq price and the all-positions buffer; leveraged ETFs scaled by their factor)')}
            foot={<>{r.liqSymbol}{r.liqTier != null && r.liqTier > 0 ? ` · ${TIER()[r.liqTier]}` : ''}</>} />
        ) : r.nextFunding != null ? (
          <M label={tr('下一轮资金费', 'Next funding')} value={<span className={pnlClass(r.nextFunding)}>{fmtSigned(r.nextFunding)}</span>} />
        ) : <M label={tr('最近强平', 'Nearest liq.')} value={<span className="text-text-muted">—</span>} />}
        {kind === 'perp' && r.a.risk && <MmrMetrics r={r} />}
      </div>
      {mPct != null && (
        <div className="h-1 rounded-full overflow-hidden bg-bg-inset" title={tr('保证金占权益', 'Margin ÷ equity')}>
          <div className={`h-full rounded-full ${mPct >= 0.8 ? 'bg-loss' : mPct >= 0.5 ? 'bg-delayed' : 'bg-accent'}`} style={{ width: `${Math.min(mPct, 1) * 100}%` }} />
        </div>
      )}
    </div>
  );
}

/** Cross-margin maintenance: MMR (liquidation at 100 %) and the all-positions buffer */
function MmrMetrics({ r }: { r: AccountRisk }) {
  const k = r.a.risk!;
  const mmr = k.mmr == null ? null : k.mmr * 100;
  const tone = k.mmrTier >= 2 ? 'text-loss' : k.mmrTier === 1 ? 'text-delayed' : '';
  return (
    <>
      <M label="MMR" value={<span className={tone}>{mmr == null ? '—' : `${mmr < 10 ? mmr.toFixed(2) : mmr.toFixed(1)}%`}</span>}
        hint={tr(`维持保证金 ÷ 保证金余额，100% 强平；报警线 ${k.mmrLevels.join(' / ')}%`, `Maintenance margin ÷ margin balance, liquidation at 100 %; alert lines ${k.mmrLevels.join(' / ')}%`)}
        foot={r.a.maintMargin != null ? <>{tr('维持', 'MM')} <span className="num">{fmtCompact(r.a.maintMargin)}</span></> : undefined} />
      <M label={tr('同向缓冲', 'Same-side buffer')} value={k.buffer == null ? '—' : `${k.buffer.toFixed(1)}%`}
        hint={tr('同方向的全仓合约（反向 ETF 空单算多头）一起逆向波动多少会触发强平，另一方向不动：(保证金余额 − 维持保证金) ÷ 该方向 Σ|名义 × ETF 倍数|，取多空两方向中较小者', 'How far all cross positions on one side (short inverse ETF = long) can move against you together, other side flat, before liquidation: (margin balance − MM) ÷ that side\'s Σ|notional × ETF factor|, the smaller side result')} />
    </>
  );
}

/** One card per account holding derivatives: equity, margin, actual leverage, L/S/net, uPnL, nearest liquidation */
export function AccountRiskCards({ accounts }: { accounts: AccountSnapshot[] }) {
  const risks = riskAccounts(accounts);
  return (
    <section className="card overflow-hidden">
      <CardHeader title={tr('各账户风险', 'Risk by account')}
        sub={tr('仅列出有合约 / CFD / 期权持仓的账户；加密合约与 CFD（MT5）分开计算杠杆', 'Accounts with perps / CFD / options only; crypto perps and CFD (MT5) leverage computed separately')} />
      {risks.length === 0 ? <EmptyState>{tr('当前没有衍生品持仓', 'No derivative positions')}</EmptyState> : (
        <div className="grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-3 gap-3 px-5 pb-5">
          {risks.map((r) => <RiskCard key={r.a.accountId} r={r} />)}
        </div>
      )}
    </section>
  );
}

function RiskCard({ r }: { r: AccountRisk }) {
  const { a } = r;
  const ex = EXCHANGES[a.exchange];
  // Crypto perps and CFD (MT5 / CFD sub-account) are separate leverage groups
  const showCfd = r.cfd != null;
  const showPerp = r.perps.length > 0 || r.options.length > 0 || !showCfd;
  const counts = [
    r.perps.length ? tr(`合约 ${r.perps.length}`, `${r.perps.length} perps`) : null,
    r.cfds.length ? `CFD ${r.cfds.length}` : null,
    r.options.length ? tr(`期权 ${r.options.length}`, `${r.options.length} options`) : null,
  ].filter(Boolean).join(' · ');

  return (
    <div className={`relative rounded-xl border bg-bg-surface/60 p-4 flex flex-col gap-3.5 min-w-0 overflow-hidden ${a.error ? 'border-loss/30' : 'border-border-card'}`}>
      <div className="absolute inset-x-0 top-0 h-px" style={{ background: `linear-gradient(90deg, ${ex.color}, transparent 70%)` }} />
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-6 h-6 rounded-md grid place-items-center text-[10px] font-bold shrink-0" style={{ backgroundColor: `${ex.color}1f`, color: ex.color }}>{ex.short}</span>
          <div className="min-w-0">
            <div className="text-[13px] font-medium truncate">{a.label}</div>
            <div className="text-[11px] text-text-muted truncate">{counts}</div>
          </div>
        </div>
        <div className="text-right shrink-0">
          <div className={`num text-[16px] font-semibold ${pnlClass(r.upl)}`}>{fmtSigned(r.upl)}</div>
          <div className="text-[11px] text-text-muted">{tr('未实现盈亏', 'uPnL')}</div>
        </div>
      </div>

      {showPerp && <GroupBlock r={r} g={r.perp} kind="perp" titled={!!showCfd} />}
      {showCfd && r.cfd && <GroupBlock r={r} g={r.cfd} kind="cfd" titled={showPerp} />}
    </div>
  );
}
