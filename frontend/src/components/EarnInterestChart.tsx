import { useEffect, useMemo, useRef, useState } from 'react';
import type { ExchangeType } from '../types';
import { EXCHANGES, EXCHANGE_ORDER } from '../lib/exchanges';
import { fmtUSD } from '../lib/format';
import { tr, locale } from '../lib/i18n';

export interface DayBar {
  day: string;
  /** Interest per venue (USD) */
  parts: Partial<Record<ExchangeType, number>>;
  total: number;
  /** Earn principal recorded that day, when known */
  balance: number | null;
  /** Today: payments still coming in */
  partial: boolean;
}

const H = 220;
const PAD = { top: 12, right: 12, bottom: 26, left: 52 };
const GAP = 2;

/** Money with enough digits for cents-scale interest */
export const fmtInterest = (n: number) =>
  !Number.isFinite(n) ? '—' : Math.abs(n) >= 100 ? fmtUSD(n) : `$${n.toFixed(Math.abs(n) >= 1 ? 2 : Math.abs(n) >= 0.01 ? 3 : 4)}`;

function niceTicks(max: number): number[] {
  if (!(max > 0)) return [0];
  const raw = max / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = 0; v <= max + step * 0.001; v += step) out.push(+v.toFixed(10));
  if (out[out.length - 1] < max) out.push(+(out[out.length - 1] + step).toFixed(10));
  return out;
}

/** Axis labels: as many decimals as the tick step needs, $0 for the baseline */
function tickLabel(v: number, step: number): string {
  if (v === 0) return '$0';
  let d = 0;
  while (d < 4 && Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) > 1e-9) d++;
  return `$${v.toFixed(d)}`;
}

const dayLabel = (day: string, withYear = false) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(locale(), { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' });

/** Daily interest, stacked by venue (fixed venue order and colours, as everywhere else on the page) */
export function EarnInterestChart({ bars }: { bars: DayBar[] }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(800);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const venues = useMemo(() => EXCHANGE_ORDER.filter((x) => bars.some((b) => (b.parts[x] ?? 0) > 0)), [bars]);
  const ticks = useMemo(() => niceTicks(Math.max(0, ...bars.map((b) => b.total))), [bars]);
  const yMax = ticks[ticks.length - 1] || 1;
  const innerW = w - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const slot = bars.length ? innerW / bars.length : innerW;
  const barW = Math.max(1, Math.min(28, slot - Math.max(GAP, slot * 0.25)));
  const y = (v: number) => PAD.top + innerH - (v / yMax) * innerH;
  const labelEvery = Math.max(1, Math.ceil(bars.length / Math.max(2, Math.floor(innerW / 70))));

  const hb = hover != null ? bars[hover] : null;
  const tipLeft = hover != null ? PAD.left + slot * (hover + 0.5) : 0;

  return (
    <div>
      {venues.length > 1 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 px-5 pb-2 text-[12px] text-text-secondary">
          {venues.map((v) => (
            <span key={v} className="inline-flex items-center gap-1.5">
              <i className="w-2.5 h-2.5 rounded-[3px]" style={{ backgroundColor: EXCHANGES[v].color }} />{EXCHANGES[v].name}
            </span>
          ))}
        </div>
      )}
      <div ref={wrap} className="relative px-2 pb-3" onMouseLeave={() => setHover(null)}>
        <svg width={w} height={H} role="img" aria-label={tr('每日利息柱状图', 'Daily interest bar chart')} className="block">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={w - PAD.right} y1={y(t)} y2={y(t)} stroke="var(--color-border-card)" strokeWidth={1} strokeDasharray={t === 0 ? undefined : '2 4'} />
              <text x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end" fontSize={10.5} fill="var(--color-text-muted)" className="num">{tickLabel(t, ticks[1] ?? 1)}</text>
            </g>
          ))}
          {bars.map((b, i) => {
            const x = PAD.left + slot * i + (slot - barW) / 2;
            let acc = 0;
            const segs = venues.map((v) => ({ v, val: b.parts[v] ?? 0 })).filter((s) => s.val > 0);
            const dim = hover != null && hover !== i;
            return (
              <g key={b.day} opacity={(dim ? 0.45 : 1) * (b.partial ? 0.55 : 1)}>
                {segs.map((s, k) => {
                  const y0 = y(acc), y1 = y(acc + s.val);
                  acc += s.val;
                  const top = k === segs.length - 1;
                  // 2px surface gap between stacked segments
                  const h = Math.max(0, y0 - y1 - (k > 0 ? GAP : 0));
                  if (h <= 0.3) return null;
                  const r = top ? Math.min(4, barW / 2, h) : 0;
                  const yy = y1;
                  return (
                    <path key={s.v} fill={EXCHANGES[s.v].color}
                      d={`M${x},${yy + h} V${yy + r} Q${x},${yy} ${x + r},${yy} H${x + barW - r} Q${x + barW},${yy} ${x + barW},${yy + r} V${yy + h} Z`} />
                  );
                })}
              </g>
            );
          })}
          {bars.map((b, i) => (i % labelEvery === 0 || i === bars.length - 1) && (i === bars.length - 1 || bars.length - 1 - i >= labelEvery / 2) ? (
            <text key={b.day} x={PAD.left + slot * (i + 0.5)} y={H - 8} textAnchor="middle" fontSize={10.5} fill="var(--color-text-muted)">{dayLabel(b.day)}</text>
          ) : null)}
          {/* Hit targets: the whole column, bigger than the bar */}
          {bars.map((b, i) => (
            <rect key={b.day} x={PAD.left + slot * i} y={PAD.top} width={slot} height={innerH} fill="transparent"
              tabIndex={0} aria-label={`${b.day} ${fmtInterest(b.total)}`}
              onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} onBlur={() => setHover(null)} />
          ))}
        </svg>
        {hb && (
          <div className="pointer-events-none absolute top-1 z-10 card shadow-2xl px-3 py-2 text-[12px] w-[196px]"
            style={{ left: tipLeft + 210 < w ? tipLeft + Math.max(slot / 2, 8) + 4 : Math.max(0, tipLeft - Math.max(slot / 2, 8) - 200) }}>
            <div className="text-text-muted mb-1">{dayLabel(hb.day, true)}{hb.partial ? tr(' · 今日（未结算完）', ' · today (partial)') : ''}</div>
            <div className="num text-[15px] font-semibold text-text-primary mb-1">{fmtInterest(hb.total)}</div>
            {venues.filter((v) => (hb.parts[v] ?? 0) > 0).map((v) => (
              <div key={v} className="flex items-center gap-2">
                <i className="w-3 h-[2px] rounded" style={{ backgroundColor: EXCHANGES[v].color }} />
                <span className="num text-text-primary">{fmtInterest(hb.parts[v] ?? 0)}</span>
                <span className="text-text-muted ml-auto pl-3">{EXCHANGES[v].name}</span>
              </div>
            ))}
            {hb.balance != null && hb.balance > 0 && !hb.partial && (
              <div className="text-text-muted mt-1 pt-1 border-t border-border-card">
                {tr('折合年化', 'Annualized')} <span className="num text-text-secondary">{((hb.total * 365 / hb.balance) * 100).toFixed(2)}%</span>
                <span> · {tr('本金', 'principal')} <span className="num">{fmtUSD(hb.balance)}</span></span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
