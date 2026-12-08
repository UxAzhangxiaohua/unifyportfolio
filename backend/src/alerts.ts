import type { AccountSnapshot, AlertsConfig, Position } from './types.js';
import { baseOf, getMmrLevels, initLiquidation } from './liquidation.js';

// CFD margin-level alerts → Discord webhook.
// Each CFD sub-account sits in a tier = how many thresholds its margin level is below
// (default thresholds 150 / 100 / 80 %). An alert fires when the tier worsens; it goes back
// to a better tier only once the level is HYSTERESIS points above that threshold, so a level
// hovering around a line doesn't spam. Recovering above all thresholds sends one all-clear.
// State is in memory: after a restart an account already below a threshold alerts once more.

const HYSTERESIS = 5;
const DEFAULT_LEVELS = [150, 100, 80];

let webhook: string | null = null;
let liqAlertsOn = false;
let levels: number[] = DEFAULT_LEVELS;
const tiers = new Map<string, number>();

export function initAlerts(cfg: AlertsConfig | undefined): void {
  // The dev test instance shares accounts.json with production: it must not send duplicate alerts
  const url = process.env.DISABLE_ALERTS === '1' ? '' : cfg?.discordWebhook?.trim() || '';
  // The example config's placeholder is not a webhook
  webhook = /^https:\/\/\S+$/.test(url) && !url.includes('YOUR_') ? url : null;
  if (url && !webhook) console.warn('[alerts] alerts.discordWebhook is not a usable URL (placeholder?) — ignored');
  initLiquidation(cfg);
  // Off unless asked for: the user sizes margin as the max acceptable loss and exits by stop-loss
  liqAlertsOn = cfg?.liquidationAlerts === true;
  levels = DEFAULT_LEVELS;
  if (Array.isArray(cfg?.marginLevels)) {
    // Accept numeric strings too ("150"); an unusable list falls back to the defaults
    const parsed = [...new Set(cfg.marginLevels.map(Number).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => b - a);
    if (parsed.length) levels = parsed;
    else console.warn(`[alerts] alerts.marginLevels has no valid numbers — using ${DEFAULT_LEVELS.join('/')}`);
  }
  console.log(webhook
    ? `[alerts] Discord margin-level alerts on: < ${levels.join('% / < ')}%`
    : '[alerts] no alerts.discordWebhook configured — margin-level / liquidation alerts off');
  if (webhook) console.log(`[alerts] liquidation / MMR alerts ${liqAlertsOn ? 'on' : 'off (alerts.liquidationAlerts)'}`);
}

/** The configured Discord webhook (null when alerts are off / on the dev instance) */
export const alertsWebhook = (): string | null => webhook;

const tierOf = (lvl: number | null) => (lvl == null ? 0 : levels.filter((t) => lvl < t).length);

export function checkMarginAlerts(s: AccountSnapshot): void {
  if (!webhook || s.error) return;
  for (const c of s.cfd ?? []) {
    if (c.equityOnly) continue;
    const key = `${s.accountId}|${c.name}`;
    const prev = tiers.get(key) ?? 0;
    const lvl = c.marginLevel;
    let tier = tierOf(lvl);
    if (tier < prev) {
      // Improve only past the hysteresis band of the threshold being left
      const line = levels[prev - 1];
      if (lvl != null && lvl < line + HYSTERESIS) tier = prev;
    }
    if (tier === prev) continue;
    tiers.set(key, tier);
    const kind = tier > prev ? 'worse' : tier === 0 ? 'clear' : null;
    // A failed send rolls the tier back so the next poll retries it
    if (kind) void send(s, c, tier, kind).then((ok) => { if (!ok && tiers.get(key) === tier) tiers.set(key, prev); });
  }
}

const fmt = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function send(s: AccountSnapshot, c: NonNullable<AccountSnapshot['cfd']>[number], tier: number, kind: 'worse' | 'clear'): Promise<boolean> {
  const lvl = c.marginLevel;
  const lvlText = lvl == null ? '—' : `${lvl.toFixed(1)}%`;
  const severe = tier === levels.length;
  const title = kind === 'clear'
    ? `✅ 保证金率已恢复 ${lvlText}（≥ ${levels[0]}%）`
    : `${severe ? '🚨' : '⚠️'} 保证金率 ${lvlText} < ${levels[tier - 1]}%`;
  const color = kind === 'clear' ? 0x22c55e : severe ? 0xef4444 : tier >= 2 ? 0xf97316 : 0xeab308;
  const body = {
    content: severe && kind === 'worse' ? '@here' : undefined,
    allowed_mentions: { parse: severe && kind === 'worse' ? ['everyone'] : [] },
    embeds: [{
      title,
      description: `**${s.label}**${c.name && c.name !== 'MT5' ? ` · ${c.name}` : ''}`,
      color,
      fields: [
        { name: '权益', value: fmt(c.equity), inline: true },
        { name: `已用保证金${c.marginEstimated ? '（估算）' : ''}`, value: fmt(c.usedMargin), inline: true },
        { name: '浮动盈亏', value: `${c.floatingPnl >= 0 ? '+' : ''}${fmt(c.floatingPnl)}`, inline: true },
        { name: '实际杠杆', value: c.effectiveLeverage == null ? '—' : `${c.effectiveLeverage.toFixed(1)}x`, inline: true },
        { name: '名义敞口', value: fmt(c.notional), inline: true },
      ],
      timestamp: new Date().toISOString(),
    }],
  };
  return postDiscord(body, `${s.accountId} ${title}`);
}

async function postDiscord(body: unknown, what: string): Promise<boolean> {
  try {
    const res = await fetch(webhook!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'unifyportfolio-alerts' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error(`[alerts] Discord webhook HTTP ${res.status}: ${(await res.text()).substring(0, 200)}`);
      return false;
    }
    console.log(`[alerts] sent: ${what}`);
    return true;
  } catch (err) {
    console.error(`[alerts] Discord webhook failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Liquidation alerts (perps / futures) — tiers from liquidation.ts (Position.liq, AccountSnapshot.risk)
//
// Per position: fires when the liquidation distance (adverse move of the underlying, capped by the
// account's cross-margin buffer) drops into a worse tier; going back needs the distance 10 % above
// the line (≥ 0.5 pt). Per account: MMR tiers (alerts.mmrLevels, default 50 / 70 / 85 %), back
// needs 5 pts below the line. Critical tier pings @here. A position that disappears keeps its state
// for 10 min, so a poll that briefly misses it doesn't re-alert.

const liqState = new Map<string, { tier: number; seen: number }>();
const FORGET_MS = 10 * 60_000;
const TIER_NAME = ['安全', '警戒', '危险', '极危'];
const TIER_EMOJI = ['✅', '⚠️', '🟠', '🚨'];
const TIER_COLOR = [0x22c55e, 0xeab308, 0xf97316, 0xef4444];
const pct = (n: number | null | undefined, d = 1) => (n == null ? '—' : `${n.toFixed(d)}%`);
const px = (n: number) => (n >= 1000 ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : n >= 1 ? n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '') : n.toPrecision(4));

/** New tier after hysteresis; `better(line)` = value is clearly back on the safe side of that line */
function step(prev: number, raw: number, better: (line: number) => boolean, lines: number[]): number {
  if (raw >= prev) return raw;
  let t = prev;
  while (t > raw && better(lines[t - 1])) t--;
  return t;
}

export function checkLiqAlerts(s: AccountSnapshot): void {
  if (!webhook || !liqAlertsOn || s.error) return;
  const now = Date.now();
  // Transitions of this poll go out as one message (a crash moves every cross position at once)
  const out: Array<{ key: string; prev: number; tier: number; body: { content?: string; embeds: unknown[] } }> = [];
  const update = (key: string, raw: number, better: (line: number) => boolean, lines: number[], msg: (tier: number, prev: number) => unknown) => {
    const prev = liqState.get(key)?.tier ?? 0;
    const tier = step(prev, raw, better, lines);
    liqState.set(key, { tier, seen: now });
    if (tier === prev) return;
    // Only worse tiers and the final all-clear are sent; partial recoveries update silently
    if (tier < prev && tier !== 0) return;
    out.push({ key, prev, tier, body: msg(tier, prev) as { content?: string; embeds: unknown[] } });
  };

  const risk = s.risk;
  if (risk && risk.mmr != null) {
    const lines = getMmrLevels();
    const mmrPct = risk.mmr * 100;
    update(`${s.accountId}|mmr`, risk.mmrTier, (line) => mmrPct <= line - HYSTERESIS, lines, (tier) => mmrBody(s, tier, lines));
  }

  for (const p of s.positions) {
    if (!p.liq) continue;
    const { distance, levels: lines } = p.liq;
    update(`${s.accountId}|${p.symbol}|${p.side}`, p.liq.tier,
      (line) => distance == null || distance >= line + Math.max(line * 0.1, 0.5), lines, (tier) => liqBody(s, p, tier));
  }

  if (out.length) {
    // Discord allows 10 embeds per message; the worst tiers first
    out.sort((a, b) => b.tier - a.tier);
    const critical = out.some((o) => o.tier === 3);
    const body = { ...ping(critical ? 3 : 0), embeds: out.flatMap((o) => o.body.embeds).slice(0, 10) };
    void postDiscord(body, `${s.accountId} ${out.map((o) => `${o.key.split('|').slice(1).join(' ')} ${o.prev}→${o.tier}`).join(', ')}`).then((ok) => {
      if (ok) return;
      // Roll back so the next poll retries
      for (const o of out) { const cur = liqState.get(o.key); if (cur?.tier === o.tier) cur.tier = o.prev; }
    });
  }

  for (const [k, v] of liqState) if (k.startsWith(`${s.accountId}|`) && now - v.seen > FORGET_MS) liqState.delete(k);
}

const ping = (tier: number) => (tier === 3 ? { content: '@here', allowed_mentions: { parse: ['everyone'] } } : { allowed_mentions: { parse: [] } });

function accountFields(s: AccountSnapshot) {
  const r = s.risk;
  const contracts = s.positions.filter((p) => p.liq);
  const gross = contracts.reduce((t, p) => t + Math.abs(p.marketValue), 0);
  const mb = s.marginBalance ?? null;
  return [
    { name: 'MMR', value: pct(r?.mmr == null ? null : r.mmr * 100, 2), inline: true },
    { name: '同向缓冲', value: pct(r?.buffer), inline: true },
    { name: '实际杠杆', value: mb && mb > 0 ? `${(gross / mb).toFixed(2)}x` : '—', inline: true },
    { name: '保证金余额', value: mb == null ? '—' : fmt(mb), inline: true },
    { name: '维持保证金', value: s.maintMargin == null ? '—' : fmt(s.maintMargin), inline: true },
  ];
}

function liqBody(s: AccountSnapshot, p: Position, tier: number) {
  const l = p.liq!;
  const side = p.side === 'short' ? '空' : '多';
  const title = tier === 0
    ? `✅ ${baseOf(p.symbol)} ${side} 距强平已恢复 ${pct(l.distance)}（≥ ${l.levels[0]}%）`
    : `${TIER_EMOJI[tier]} ${baseOf(p.symbol)} ${side} 距强平 ${pct(l.distance)} · ${TIER_NAME[tier]}（< ${l.levels[tier - 1]}%）`;
  const capped = l.distance != null && (l.venueDistance == null || l.distance < l.venueDistance - 0.05);
  return {
    ...ping(tier),
    embeds: [{
      title,
      description: `**${s.label}** · ${p.symbol} · 档位 ${l.tierClass} ${l.levels.join(' / ')}%` +
        (capped ? '\n距离按同向缓冲计（同方向全仓持仓一起逆向时先到）' : ''),
      color: TIER_COLOR[tier],
      fields: [
        { name: '标记价', value: px(p.currentPrice), inline: true },
        { name: '强平价', value: p.liquidationPrice ? px(p.liquidationPrice) : '—', inline: true },
        { name: '交易所强平距离', value: pct(l.venueDistance), inline: true },
        { name: '名义价值', value: fmt(Math.abs(p.marketValue)), inline: true },
        { name: '浮动盈亏', value: `${p.unrealizedPnl >= 0 ? '+' : ''}${fmt(p.unrealizedPnl)}`, inline: true },
        { name: '杠杆设置', value: p.leverage ? `${p.leverage}x` : '—', inline: true },
        ...accountFields(s),
      ],
      timestamp: new Date().toISOString(),
    }],
  };
}

function mmrBody(s: AccountSnapshot, tier: number, lines: number[]) {
  const mmr = s.risk?.mmr == null ? null : s.risk.mmr * 100;
  const title = tier === 0
    ? `✅ 账户 MMR 已恢复 ${pct(mmr, 2)}（< ${lines[0]}%）`
    : `${TIER_EMOJI[tier]} 账户 MMR ${pct(mmr, 2)} · ${TIER_NAME[tier]}（≥ ${lines[tier - 1]}%，100% 强平）`;
  return {
    ...ping(tier),
    embeds: [{ title, description: `**${s.label}**`, color: TIER_COLOR[tier], fields: accountFields(s), timestamp: new Date().toISOString() }],
  };
}
