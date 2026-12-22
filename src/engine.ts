/**
 * Strategy engine, risk rules, position sizing and backtester.
 * Pure functions only (no DOM, no network), so the same code drives live trading and backtests.
 *
 * Ported from the original Streamlit bot (EMA trend, swing structure, order blocks, fair value gaps,
 * liquidity sweeps, RSI, support/resistance) and rebuilt for scalping:
 *   - every setup needs a trend-aligned trigger candle (EMA20 pullback rejection or liquidity sweep)
 *   - two higher timeframes, trend strength (ADX), volume and BTC direction must support it
 *   - the evidence is turned into a 0-100 CONFIDENCE score; the bot only trades at 75 or above
 *
 * Confidence is a weighted confluence score. It is NOT a statistical win probability: use the
 * Backtest tab to see the real win rate your data gives at each confidence level.
 */

export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number };
export type Side = "Buy" | "Sell";
export type Trend = 1 | 0 | -1;

/** Pairs that are always scanned when listed (the three the bot was originally built for). */
export const PRIORITY = ["BTCUSDT", "ETHUSDT", "XAUUSDT"] as const;
export const label = (sym: string) => sym.replace(/USDT$/, "");
export const SYMBOL_RE = /^[A-Z0-9]{2,20}USDT$/;

/** id = Bybit kline interval. htf / htf2 = the two higher timeframes used as trend filters. */
export const TIMEFRAMES = [
  { id: "1", label: "1m", min: 1, htf: "5", htfMin: 5, htf2: "15", htf2Min: 15 },
  { id: "3", label: "3m", min: 3, htf: "15", htfMin: 15, htf2: "60", htf2Min: 60 },
  { id: "5", label: "5m", min: 5, htf: "15", htfMin: 15, htf2: "60", htf2Min: 60 },
  { id: "15", label: "15m", min: 15, htf: "60", htfMin: 60, htf2: "240", htf2Min: 240 },
] as const;
export type TfId = (typeof TIMEFRAMES)[number]["id"];
export const tfById = (id: string) => TIMEFRAMES.find((t) => t.id === id)!;

export const RULES = {
  minDeposit: 100, // USD
  stakePct: 0.05, // margin per trade = 5% of balance (or of the fixed base when compounding is off)
  maxLeverage: 3,
  maxOpen: 3, // also one position per symbol (Bybit one-way mode nets same-symbol orders)
  maxDaily: 10,
  targetDaily: 4, // a target, not a quota: the bot never lowers its standards to reach it
  maxConsecLosses: 4,
  minConfidence: 75, // percent
  rr: 1.8, // take-profit = 1.8 x stop distance
  beAtR: 1.0, // move the stop to break-even once price has run 1R
  beBufferPct: 0.0014, // break-even stop sits this far past entry so it covers round-trip fees
  timeStopBars: 15, // close if neither stop nor target after N candles of the signal timeframe
  feeRT: 0.0013, // round-trip taker fees (2 x 0.055%) plus ~0.02% slippage, as a fraction of price
  maxFeeR: 0.25, // skip setups where fees would cost more than 0.25R
  minSlAtr: 1.0,
  maxSlAtr: 2.5,
  minAdx: 18,
} as const;

/* ------------------------------------------------------------------ indicators */

export function ema(v: number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = new Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = i === 0 ? v[0] : v[i] * k + out[i - 1] * (1 - k);
  return out;
}

export function rsi(c: number[], n = 14): number[] {
  const out: number[] = new Array(c.length).fill(50);
  let ag = 0, al = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    const g = Math.max(d, 0), l = Math.max(-d, 0);
    if (i <= n) {
      ag += g / n; al += l / n;
      if (i < n) continue;
    } else {
      ag = (ag * (n - 1) + g) / n; al = (al * (n - 1) + l) / n;
    }
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

export function atr(c: Candle[], n = 14): number[] {
  const out: number[] = new Array(c.length).fill(NaN);
  let prev = 0;
  for (let i = 1; i < c.length; i++) {
    const tr = Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c));
    if (i < n) prev += tr / n;
    else if (i === n) { prev += tr / n; out[i] = prev; }
    else { prev = (prev * (n - 1) + tr) / n; out[i] = prev; }
  }
  return out;
}

/** Wilder ADX with +DI / -DI. ADX measures trend strength (not direction). */
export function adx(c: Candle[], n = 14) {
  const len = c.length;
  const out = { adx: new Array<number>(len).fill(NaN), pdi: new Array<number>(len).fill(NaN), mdi: new Array<number>(len).fill(NaN) };
  let trS = 0, pS = 0, mS = 0, dxSum = 0, dxCount = 0, prevAdx = NaN;
  for (let i = 1; i < len; i++) {
    const up = c[i].h - c[i - 1].h, dn = c[i - 1].l - c[i].l;
    const pdm = up > dn && up > 0 ? up : 0, mdm = dn > up && dn > 0 ? dn : 0;
    const tr = Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c));
    if (i <= n) { trS += tr; pS += pdm; mS += mdm; if (i < n) continue; }
    else { trS += tr - trS / n; pS += pdm - pS / n; mS += mdm - mS / n; }
    const p = trS ? (100 * pS) / trS : 0, m = trS ? (100 * mS) / trS : 0;
    out.pdi[i] = p; out.mdi[i] = m;
    const dx = p + m ? (100 * Math.abs(p - m)) / (p + m) : 0;
    if (dxCount < n) { dxSum += dx; dxCount++; if (dxCount === n) { prevAdx = dxSum / n; out.adx[i] = prevAdx; } }
    else { prevAdx = (prevAdx * (n - 1) + dx) / n; out.adx[i] = prevAdx; }
  }
  return out;
}

/** fractal swing points: indices where the bar is the extreme of +-k bars */
function swings(c: Candle[], k = 3) {
  const hi: number[] = [], lo: number[] = [];
  for (let i = k; i < c.length - k; i++) {
    let isH = true, isL = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (c[j].h >= c[i].h) isH = false;
      if (c[j].l <= c[i].l) isL = false;
    }
    if (isH) hi.push(i);
    if (isL) lo.push(i);
  }
  return { hi, lo };
}

const mirror = (c: Candle[]): Candle[] => c.map((x) => ({ t: x.t, o: -x.o, h: -x.l, l: -x.h, c: -x.c, v: x.v }));

/** EMA20 / EMA50 trend of a candle series: 1 up, -1 down, 0 mixed */
export function trendOf(c: Candle[]): Trend {
  if (c.length < 55) return 0;
  const cl = c.map((x) => x.c), a = ema(cl, 20), b = ema(cl, 50), i = cl.length - 1;
  return cl[i] > a[i] && a[i] > b[i] ? 1 : cl[i] < a[i] && a[i] < b[i] ? -1 : 0;
}

/* ------------------------------------------------------------------ signal */

/** Evidence weights. They add up to MAX_POINTS; confidence = points / MAX_POINTS. */
const W = { stack: 15, structure: 12, htf1: 15, htf2: 10, adx: 10, rsi: 8, volume: 8, trigger: 10, zones: 6, room: 6, btc: 8 };
const MAX_POINTS = Object.values(W).reduce((a, b) => a + b, 0);

export interface Signal {
  side: Side;
  confidence: number; // 0-100
  price: number; // reference price (close of the signal candle)
  slDist: number; // stop distance in price units
  rr: number;
  atr: number;
  feeR: number; // round-trip fees expressed in R
  reasons: string[];
}

interface Raw { pts: number; slDist: number; atr: number; price: number; reasons: string[] }

/**
 * Evaluates a LONG setup. Shorts are evaluated by mirroring prices, so the logic exists once.
 * btc: BTC's higher-timeframe trend seen from this trade's direction ('self' when the pair is BTC).
 */
function evalLong(c: Candle[], h1: Candle[], h2: Candle[], btc: Trend | "self" | null, word: string): Raw | null {
  const n = c.length;
  if (n < 80 || h1.length < 55) return null;
  const i = n - 1;
  const bar = c[i];
  const range = bar.h - bar.l;
  // cheap exit first: the trigger candle must close strongly in the trade direction
  if (!(bar.c > bar.o && range > 0 && (bar.c - bar.l) / range >= 0.55)) return null;

  const cl = c.map((x) => x.c);
  const e20 = ema(cl, 20), e50 = ema(cl, 50);
  const e200 = n >= 200 ? ema(cl, 200) : e50;
  const r = rsi(cl), a = atr(c);
  const atrv = a[i], price = cl[i];
  if (!(atrv > 0)) return null;

  // ---- trigger: EMA20 pullback rejection and/or liquidity sweep
  const low3 = Math.min(c[i].l, c[i - 1].l, c[i - 2].l);
  const pullback = low3 <= e20[i] + 0.25 * atrv && price > e20[i];
  let lowRef = Infinity;
  for (let k = i - 20; k <= i - 4; k++) lowRef = Math.min(lowRef, c[k].l);
  const sweep = low3 < lowRef && price > lowRef;
  if (!pullback && !sweep) return null;
  if (price - e20[i] > 1.2 * atrv) return null; // already stretched away from value: do not chase

  // ---- hard vetoes: never trade against the trend
  if (!(price > e50[i] && e20[i] > e50[i])) return null;
  const ad = adx(c);
  const adxv = ad.adx[i];
  if (!(adxv >= RULES.minAdx) || !(ad.pdi[i] > ad.mdi[i])) return null; // chop, or sellers in control
  if (r[i] > 78) return null;
  const t1 = trendOf(h1);
  if (t1 === -1) return null;
  const sw = swings(c);
  const sh = sw.hi.slice(-2), sl2 = sw.lo.slice(-2);
  let structure = 0;
  if (sh.length === 2 && sl2.length === 2) {
    const hh = c[sh[1]].h > c[sh[0]].h, hl = c[sl2[1]].l > c[sl2[0]].l;
    const lh = c[sh[1]].h < c[sh[0]].h, ll = c[sl2[1]].l < c[sl2[0]].l;
    if (lh && ll) return null;
    if (hh && hl) structure = 1;
  }
  if (btc === -1) return null; // alt against a falling BTC

  let pts = 0;
  const reasons: string[] = [];

  // ---- evidence
  if (price > e20[i] && e20[i] > e50[i] && e50[i] > e200[i]) { pts += W.stack; reasons.push(`EMA20 > EMA50 > EMA200: clean ${word} stack`); }
  else pts += 7;
  if (structure) { pts += W.structure; reasons.push(`Higher highs and higher lows (${word} structure)`); } else pts += 5;
  if (t1 === 1) { pts += W.htf1; reasons.push("Higher timeframe trend agrees"); } else pts += 6;
  const t2 = trendOf(h2);
  if (t2 === 1) { pts += W.htf2; reasons.push("Second higher timeframe agrees"); } else if (t2 === 0) pts += 4;
  if (adxv >= 25) { pts += W.adx; reasons.push(`Strong trend (ADX ${adxv.toFixed(0)})`); } else if (adxv >= 20) pts += 6; else pts += 2;
  if (r[i] >= 45 && r[i] <= 68 && r[i] > r[i - 1]) { pts += W.rsi; reasons.push(`RSI ${r[i].toFixed(0)} rising with room to run`); }
  else if (r[i] >= 45 && r[i] <= 72) pts += 4;
  let vsum = 0;
  for (let k = i - 20; k < i; k++) vsum += c[k].v;
  const vr = vsum > 0 ? c[i].v / (vsum / 20) : 0;
  if (vr >= 1.2) { pts += W.volume; reasons.push(`Volume ${vr.toFixed(1)}x average on the trigger`); } else if (vr >= 0.9) pts += 4;
  if (pullback && sweep) { pts += W.trigger; reasons.push("EMA20 pullback rejection plus liquidity sweep"); }
  else if (pullback) { pts += 6; reasons.push("Pullback to EMA20 rejected"); }
  else { pts += 6; reasons.push("Liquidity sweep below recent lows, closed back above"); }

  // order block (last down candle before an impulse >= 1.4 ATR) and fair value gap
  for (let k = i - 1; k > Math.max(5, i - 40); k--) {
    if (c[k].c - c[k].o > 1.4 * a[k] && c[k - 1].c < c[k - 1].o) {
      const ob = c[k - 1];
      if (Math.min(c[i].l, c[i - 1].l) <= ob.h + 0.3 * atrv && price >= ob.l) { pts += 3; reasons.push("Reacting from a demand order block"); }
      break;
    }
  }
  for (let k = i - 1; k > Math.max(2, i - 30); k--) {
    if (c[k].l > c[k - 2].h) {
      if (low3 <= c[k].l && price >= c[k - 2].h) { pts += 3; reasons.push("Filling a fair value gap"); }
      break;
    }
  }

  // ---- stop: below the recent swing low, bounded by ATR
  let swingLow = Infinity;
  for (let k = i - 7; k <= i; k++) swingLow = Math.min(swingLow, c[k].l);
  let dist = price - (swingLow - 0.25 * atrv);
  if (dist < RULES.minSlAtr * atrv) dist = RULES.minSlAtr * atrv;
  if (dist > RULES.maxSlAtr * atrv) return null; // structure stop too wide for a scalp

  // ---- room to the next resistance
  const tpDist = RULES.rr * dist;
  let res = Infinity;
  for (const idx of sw.hi.slice(-12)) if (c[idx].h > price) res = Math.min(res, c[idx].h);
  const room = res - price;
  if (room < 0.45 * tpDist) return null;
  if (room >= tpDist) { pts += W.room; reasons.push("Clear air to the target"); } else if (room >= 0.8 * tpDist) pts += 3;

  // ---- BTC direction
  if (btc === "self") pts += t1 === 1 ? W.btc : 3;
  else if (btc === 1) { pts += W.btc; reasons.push("BTC is trending the same way"); } else pts += 3;

  return { pts, slDist: dist, atr: atrv, price, reasons };
}

/**
 * Returns the stronger of the long/short setup, or null if there is no valid trigger.
 * The caller decides whether confidence >= RULES.minConfidence.
 */
export function evaluate(c: Candle[], h1: Candle[], h2: Candle[], btc: Trend | "self" | null): Signal | null {
  const L = evalLong(c, h1, h2, btc, "bullish");
  const S = evalLong(mirror(c), mirror(h1), mirror(h2), btc === "self" || btc === null ? btc : ((-btc) as Trend), "bearish");
  let best: { raw: Raw; side: Side } | null = null;
  if (L) best = { raw: L, side: "Buy" };
  if (S && (!best || S.pts > best.raw.pts)) best = { raw: S, side: "Sell" };
  if (!best) return null;
  const { raw, side } = best;
  const price = side === "Buy" ? raw.price : -raw.price;
  const feeR = RULES.feeRT / (raw.slDist / Math.abs(price));
  if (feeR > RULES.maxFeeR) return null; // not enough room to beat fees
  return {
    side, confidence: Math.min(100, Math.round((raw.pts / MAX_POINTS) * 100)), price, slDist: raw.slDist, rr: RULES.rr,
    atr: raw.atr, feeR, reasons: [...raw.reasons, `Fees cost ${feeR.toFixed(2)}R round trip`],
  };
}

export interface MarketRead { price: number; trend: "Bullish" | "Bearish" | "Ranging"; htf: "Bullish" | "Bearish" | "Ranging"; rsi: number }
export function readMarket(c: Candle[], h: Candle[]): MarketRead | null {
  if (c.length < 60 || h.length < 55) return null;
  const name = (t: Trend) => (t === 1 ? "Bullish" : t === -1 ? "Bearish" : "Ranging");
  const cl = c.map((x) => x.c);
  return { price: cl[cl.length - 1], trend: name(trendOf(c)), htf: name(trendOf(h)), rsi: rsi(cl)[cl.length - 1] };
}

/* ------------------------------------------------------------------ sizing */

export interface Spec { tick: number; qtyStep: number; minQty: number; maxQty: number; minNotional: number }

const decimals = (step: number) => (String(step).includes("e-") ? Number(String(step).split("e-")[1]) : (String(step).split(".")[1] || "").length);
export const roundTo = (v: number, step: number) => +(Math.round(v / step) * step).toFixed(decimals(step));
export const floorTo = (v: number, step: number) => +(Math.floor(v / step + 1e-9) * step).toFixed(decimals(step));
export const priceDecimals = (tick: number) => decimals(tick);

/**
 * margin = 5% of the stake base, notional = margin x leverage. Rounds DOWN so the stake never exceeds 5%.
 * base = current balance when compounding, or min(balance, fixed base) when it is off.
 */
export function stake(base: number, price: number, lev: number, spec: Spec) {
  const margin = base * RULES.stakePct;
  let qty = floorTo((margin * lev) / price, spec.qtyStep);
  if (spec.maxQty > 0) qty = Math.min(qty, spec.maxQty);
  const minBase = Math.max(spec.minQty * price, spec.minNotional) / (lev * RULES.stakePct);
  if (qty < spec.minQty || qty * price < spec.minNotional) return { ok: false as const, qty: 0, margin, notional: 0, minBase };
  return { ok: true as const, qty, margin, notional: qty * price, minBase };
}

/* ------------------------------------------------------------------ backtest */

export interface BtTrade { t: number; side: Side; r: number; eqPct: number; bars: number; conf: number }
export interface BtResult {
  trades: number; wins: number; winRate: number; avgR: number; netR: number; profitFactor: number;
  maxDdR: number; perDay: number; returnPct: number; days: number; list: BtTrade[];
}
export interface BtParams { tfMin: number; h1Min: number; h2Min: number; lev: number; self: boolean }

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Walks candles bar by bar. Entries happen on the NEXT bar's open (no look-ahead). Applies fees, break-even,
 * the time stop, the daily cap and the 4-loss lock. btcH1 = BTC candles on the same higher timeframe as h1.
 */
export async function backtest(c: Candle[], h1: Candle[], h2: Candle[], btcH1: Candle[] | null, p: BtParams): Promise<BtResult> {
  const out: BtTrade[] = [];
  const tfMs = p.tfMin * 60000, m1 = p.h1Min * 60000, m2 = p.h2Min * 60000;
  let p1 = 0, p2 = 0, pb = 0, i = 210, day = -1, dayTrades = 0, streak = 0, locked = false, n = 0;
  while (i < c.length - 2) {
    if (++n % 150 === 0) await tick();
    const d = Math.floor(c[i].t / 86400000);
    if (d !== day) { day = d; dayTrades = 0; streak = 0; locked = false; }
    if (locked || dayTrades >= RULES.maxDaily) { i++; continue; }
    const now = c[i].t + tfMs;
    while (p1 < h1.length && h1[p1].t + m1 <= now) p1++;
    while (p2 < h2.length && h2[p2].t + m2 <= now) p2++;
    if (btcH1) while (pb < btcH1.length && btcH1[pb].t + m1 <= now) pb++;
    if (p1 < 60) { i++; continue; }
    const btc: Trend | "self" | null = p.self ? "self" : btcH1 && pb >= 60 ? trendOf(btcH1.slice(Math.max(0, pb - 120), pb)) : null;
    const sig = evaluate(c.slice(Math.max(0, i - 299), i + 1), h1.slice(Math.max(0, p1 - 299), p1), h2.slice(Math.max(0, p2 - 299), p2), btc);
    if (!sig || sig.confidence < RULES.minConfidence) { i++; continue; }

    const dir = sig.side === "Buy" ? 1 : -1;
    const entry = c[i + 1].o, dist = sig.slDist;
    let sl = entry - dir * dist;
    const tp = entry + dir * sig.rr * dist;
    const end = Math.min(c.length - 1, i + 1 + RULES.timeStopBars);
    let exit = NaN, be = false, j = i + 1;
    for (; j <= end; j++) {
      const b = c[j];
      if (dir > 0 ? b.l <= sl : b.h >= sl) { exit = sl; break; } // stop first when both are inside one bar
      if (dir > 0 ? b.h >= tp : b.l <= tp) { exit = tp; break; }
      const fav = dir > 0 ? b.h - entry : entry - b.l;
      if (!be && fav >= RULES.beAtR * dist) { be = true; sl = entry + dir * RULES.beBufferPct * entry; }
    }
    if (Number.isNaN(exit)) { j = end; exit = c[end].c; }
    const r = (dir * (exit - entry)) / dist - (RULES.feeRT * entry) / dist;
    out.push({ t: c[i].t, side: sig.side, r, eqPct: r * RULES.stakePct * p.lev * (dist / entry) * 100, bars: j - i, conf: sig.confidence });
    dayTrades++;
    streak = r < 0 ? streak + 1 : 0;
    if (streak >= RULES.maxConsecLosses) locked = true;
    i = j + 1;
  }
  return summarize(out, c.length > 210 ? (c[c.length - 1].t - c[210].t) / 86400000 : 1);
}

export function summarize(list: BtTrade[], days: number): BtResult {
  const wins = list.filter((x) => x.r > 0);
  const gw = wins.reduce((s, x) => s + x.r, 0);
  const gl = Math.abs(list.filter((x) => x.r <= 0).reduce((s, x) => s + x.r, 0));
  let peak = 0, cum = 0, dd = 0;
  for (const x of [...list].sort((a, b) => a.t - b.t)) { cum += x.r; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  const d = Math.max(1, days);
  return {
    trades: list.length, wins: wins.length, winRate: list.length ? wins.length / list.length : 0,
    avgR: list.length ? cum / list.length : 0, netR: cum, profitFactor: gl ? gw / gl : gw ? Infinity : 0,
    maxDdR: dd, perDay: list.length / d, returnPct: list.reduce((s, x) => s + x.eqPct, 0), days: d, list,
  };
}
