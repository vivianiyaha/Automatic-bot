/**
 * Bot runner (runs in the browser while the app is open).
 * Positions carry their stop-loss and take-profit ON BYBIT, so they stay protected if the app closes.
 * What needs the app open: scanning for new setups, moving stops to break-even and the time stop.
 */
import {
  RULES, TIMEFRAMES, backtest, evaluate, label, readMarket, roundTo, stake, tfById, trendOf,
  type BtResult, type Candle, type MarketRead, type Signal, type Spec, type TfId,
} from "./engine";
import { ApiError, Feed, api, fetchKlines, fetchUniverse, pool, type FeedStatus } from "./bybit";

export type Mode = "paper" | "bybit";
export interface Config {
  mode: Mode; env: "demo" | "live"; tfs: TfId[]; leverage: number; universe: number;
  compound: boolean; fixedBase: number; paperStart: number; hasKeys: boolean;
}
export interface Trade {
  id: number; mode: string; symbol: string; side: "Buy" | "Sell"; tf: string; qty: number; entry: number; sl: number; tp: number;
  riskUsd: number; conf: number | null; status: string; openedAt: string; closedAt: string | null; pnl: number | null; reason: string | null;
}
export interface DayState {
  mode: string; tradesToday: number; consecLosses: number; locked: boolean; lockedUntil: string | null; open: Trade[];
  pnlToday: number; totalPnl: number; closedCount: number; wins: number;
}
export interface LogLine { t: number; kind: "info" | "open" | "win" | "loss" | "warn"; text: string }
export interface Snapshot {
  status: "idle" | "starting" | "running" | "locked" | "error";
  feed: FeedStatus | "off";
  log: LogLine[];
  prices: Record<string, number>;
  reads: Record<string, MarketRead | null>;
  conf: Record<string, number>; // last confidence per "SYMBOL:tf" (0 = no valid trigger)
  pairs: string[];
  specs: Record<string, Spec>;
  state: DayState | null;
  equity: number | null;
  progress: { done: number; total: number } | null;
  lockNotice: boolean;
  error: string | null;
  version: number;
}

const EMPTY: Snapshot = {
  status: "idle", feed: "off", log: [], prices: {}, reads: {}, conf: {}, pairs: [], specs: {}, state: null, equity: null,
  progress: null, lockNotice: false, error: null, version: 0,
};
const fmt = (n: number) => (n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4) : n.toPrecision(4));
const money = (n: number) => `${n < 0 ? "-" : "+"}$${Math.abs(n).toFixed(2)}`;
const today = () => new Date().toISOString().slice(0, 10);

export class Bot {
  private snap: Snapshot = EMPTY;
  private listeners = new Set<() => void>();
  private cfg!: Config;
  private active: string[] = [];
  private closed = new Map<string, Candle[]>();
  private forming = new Map<string, Candle>();
  private prices: Record<string, number> = {};
  private feed?: Feed;
  private timers: number[] = [];
  private pending = new Set<TfId>();
  private evalTimer?: number;
  private busy = false;
  private scanning = false;
  private amending = new Set<number>();
  private lastSync = 0;
  private stateDay = "";
  private warned = new Map<string, number>();
  private equityAt = 0;
  private wake?: WakeLockSentinel;
  private onVisible?: () => void;
  private intervals: string[] = [];

  /* ---------- store plumbing */
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => this.listeners.delete(fn); };
  getSnapshot = () => this.snap;
  private set(p: Partial<Snapshot>) { this.snap = { ...this.snap, ...p, version: this.snap.version + 1 }; this.listeners.forEach((l) => l()); }
  private log(kind: LogLine["kind"], text: string) { this.set({ log: [{ t: Date.now(), kind, text }, ...this.snap.log].slice(0, 100) }); }
  private warnOnce(key: string, text: string, everyMs = 600000) {
    if (Date.now() - (this.warned.get(key) ?? 0) < everyMs) return;
    this.warned.set(key, Date.now());
    this.log("warn", text);
  }
  /** candles for the chart: closed ones plus the one forming now */
  chart(sym: string, tf: string): Candle[] {
    const c = this.closed.get(`${sym}:${tf}`) ?? [];
    const f = this.forming.get(`${sym}:${tf}`);
    return f && (!c.length || f.t > c[c.length - 1].t) ? [...c, f] : c;
  }
  dismissLockNotice = () => this.set({ lockNotice: false });
  /** compounding can be switched while the bot runs; everything else is locked in at Start */
  setStake(compound: boolean, fixedBase: number) { if (this.cfg) this.cfg = { ...this.cfg, compound, fixedBase }; }

  /** read the day's balance and guard-rail state without starting the bot */
  async peek(cfg: Config) {
    if (this.snap.status === "starting" || this.snap.status === "running") return;
    this.cfg = cfg;
    try {
      const state = cfg.mode === "bybit" && cfg.hasKeys ? await api<DayState>("/trade/sync", "POST", { mode: cfg.mode }) : await api<DayState>(`/state?mode=${cfg.mode}`);
      this.set({ state });
      await this.refreshEquity(true);
    } catch { /* signed out, offline, or no keys yet */ }
  }

  async closeNow(id: number) {
    const t = this.snap.state?.open.find((x) => x.id === id);
    if (!t) return;
    try {
      await api("/trade/close", "POST", { id, reason: "manual", price: this.prices[t.symbol] });
      await this.refreshState(this.cfg.mode === "bybit");
    } catch (e) { this.log("warn", `${label(t.symbol)}: ${(e as Error).message}`); }
  }

  /* ---------- start / stop */
  async start(cfg: Config) {
    if (this.snap.status === "starting" || this.snap.status === "running") return;
    this.teardown();
    this.cfg = cfg;
    this.closed.clear(); this.forming.clear(); this.prices = {}; this.warned.clear(); this.pending.clear();
    this.set({ ...EMPTY, status: "starting", log: [], version: this.snap.version });
    try {
      const state = await this.loadState();
      if (state.locked) { this.set({ status: "locked", lockNotice: true }); this.log("warn", `Trading is paused until ${this.untilText(state)}.`); return; }

      const equity = await this.refreshEquity(true);
      if (equity < RULES.minDeposit) throw new Error(`The minimum balance is $${RULES.minDeposit}. Your balance is $${equity.toFixed(2)}.`);
      if (!cfg.tfs.length) throw new Error("Pick at least one timeframe.");

      this.log("info", "Analysing the market…");
      const pairs = await fetchUniverse(cfg.universe);
      if (!pairs.length) throw new Error("Bybit returned no tradable pairs. Try again in a moment.");
      this.log("info", `Scanning ${pairs.length} pairs by 24h volume: ${pairs.slice(0, 8).map((p) => label(p.symbol)).join(", ")}${pairs.length > 8 ? "…" : ""}`);

      this.intervals = [...new Set(cfg.tfs.flatMap((t) => [t, tfById(t).htf, tfById(t).htf2]))];
      const specs: Record<string, Spec> = {};
      const ok = new Set<string>();
      const jobs = pairs.flatMap((p) => this.intervals.map((iv) => ({ sym: p.symbol, iv })));
      let done = 0;
      this.set({ progress: { done: 0, total: jobs.length } });
      const failed = new Set<string>();
      await pool(jobs, 6, async ({ sym, iv }) => {
        if (failed.has(sym)) { done++; return; }
        try {
          const arr = await fetchKlines(sym, iv, 320);
          if (arr.length && arr[arr.length - 1].t + Number(iv) * 60000 > Date.now()) arr.pop(); // drop the candle still forming
          if (arr.length < 80) throw new Error("not enough history");
          this.closed.set(`${sym}:${iv}`, arr);
          ok.add(sym);
        } catch { failed.add(sym); }
        if (++done % 10 === 0 || done === jobs.length) this.set({ progress: { done, total: jobs.length } });
      });
      for (const p of pairs) if (!failed.has(p.symbol) && ok.has(p.symbol)) { specs[p.symbol] = p.spec; this.active.push(p.symbol); }
      if (failed.size) this.log("info", `${failed.size} pair${failed.size > 1 ? "s" : ""} skipped (no recent history).`);
      if (!this.active.length) throw new Error("Could not load market data from Bybit. Check your connection and try again.");
      this.set({ specs, pairs: [...this.active], progress: null });
      this.updateReads();

      if (cfg.mode === "paper") await this.resolvePaper();
      await this.refreshState();

      const topics = this.active.flatMap((s) => [`tickers.${s}`, ...this.intervals.map((i) => `kline.${i}.${s}`)]);
      this.feed = new Feed(topics, {
        kline: (s, i, c, confirmed) => this.onKline(s, i, c, confirmed),
        tick: (s, p) => { this.prices[s] = p; },
        status: (feed) => this.set({ feed }),
        reconnected: () => void this.reload(),
      });
      this.feed.connect();
      this.timers.push(window.setInterval(() => void this.manage(), 2000));
      this.timers.push(window.setInterval(() => this.set({ prices: { ...this.prices } }), 700));
      void this.keepAwake();
      this.set({ status: "running" });
      this.log("info", `Watching ${this.active.length} pairs on ${cfg.tfs.map((t) => tfById(t).label).join(", ")}. A trade needs ${RULES.minConfidence}% confidence or more.`);
    } catch (e) {
      this.teardown();
      this.set({ status: "error", error: (e as Error).message, progress: null });
    }
  }

  stop() {
    const open = this.snap.state?.open.length ?? 0;
    this.teardown();
    this.set({ status: "idle", feed: "off" });
    if (open) this.log("info", `Bot stopped. ${open} open position${open > 1 ? "s keep" : " keeps"} their stop loss and take profit${this.cfg.mode === "paper" ? " (paper)" : " on Bybit"}.`);
  }

  private teardown() {
    this.feed?.close(); this.feed = undefined;
    this.timers.forEach((t) => window.clearInterval(t)); this.timers = [];
    window.clearTimeout(this.evalTimer);
    if (this.onVisible) { document.removeEventListener("visibilitychange", this.onVisible); this.onVisible = undefined; }
    void this.wake?.release().catch(() => {}); this.wake = undefined;
    this.active = [];
  }

  private async keepAwake() {
    const get = async () => { try { this.wake = await navigator.wakeLock?.request("screen"); } catch { /* unsupported or denied */ } };
    await get();
    this.onVisible = () => { if (document.visibilityState === "visible" && this.snap.status === "running") void get(); };
    document.addEventListener("visibilitychange", this.onVisible);
  }

  /* ---------- market data */
  private async reload() {
    const jobs = this.active.flatMap((sym) => this.intervals.map((iv) => ({ sym, iv })));
    await pool(jobs, 6, async ({ sym, iv }) => {
      try {
        const arr = await fetchKlines(sym, iv, 320);
        if (arr.length && arr[arr.length - 1].t + Number(iv) * 60000 > Date.now()) arr.pop();
        if (arr.length > 80) this.closed.set(`${sym}:${iv}`, arr);
      } catch { /* the next candle close repairs it */ }
    });
  }

  private onKline(sym: string, interval: string, c: Candle, confirmed: boolean) {
    const key = `${sym}:${interval}`;
    if (!confirmed) { this.forming.set(key, c); return; }
    const arr = this.closed.get(key) ?? [];
    if (arr.length && arr[arr.length - 1].t === c.t) arr[arr.length - 1] = c;
    else if (!arr.length || c.t > arr[arr.length - 1].t) arr.push(c);
    if (arr.length > 400) arr.shift();
    this.closed.set(key, arr);
    this.forming.delete(key);
    if (this.cfg.tfs.includes(interval as TfId)) {
      this.pending.add(interval as TfId);
      window.clearTimeout(this.evalTimer);
      this.evalTimer = window.setTimeout(() => void this.scan(), 1500); // let every pair's candle arrive, then rank them together
    }
  }

  private updateReads() {
    const reads: Record<string, MarketRead | null> = {};
    for (const sym of this.active) for (const tf of this.cfg.tfs) {
      reads[`${sym}:${tf}`] = readMarket(this.closed.get(`${sym}:${tf}`) ?? [], this.closed.get(`${sym}:${tfById(tf).htf}`) ?? []);
    }
    this.set({ reads });
  }

  /* ---------- signal scan + entry */
  private async scan() {
    if (this.scanning) { this.evalTimer = window.setTimeout(() => void this.scan(), 1000); return; }
    this.scanning = true;
    try {
      const st = this.snap.state;
      this.updateReads();
      if (this.snap.status !== "running" || !st || st.locked) { this.pending.clear(); return; }
      const found: { sym: string; tf: TfId; sig: Signal }[] = [];
      const conf = { ...this.snap.conf };
      for (const tf of this.pending) {
        const def = tfById(tf);
        const btc = this.closed.get(`BTCUSDT:${def.htf}`);
        const btcTrend = btc && btc.length > 60 ? trendOf(btc.slice(-120)) : null;
        for (const sym of this.active) {
          const c = this.closed.get(`${sym}:${tf}`), h1 = this.closed.get(`${sym}:${def.htf}`), h2 = this.closed.get(`${sym}:${def.htf2}`);
          if (!c || !h1 || !h2) continue;
          const sig = evaluate(c, h1, h2, sym === "BTCUSDT" ? "self" : btcTrend);
          conf[`${sym}:${tf}`] = sig ? sig.confidence : 0;
          if (sig && sig.confidence >= RULES.minConfidence) found.push({ sym, tf, sig });
        }
      }
      this.pending.clear();
      this.set({ conf });
      // best first: highest confidence, then the setup where fees cost least
      found.sort((a, b) => b.sig.confidence - a.sig.confidence || a.sig.feeR - b.sig.feeR);
      for (const f of found) await this.enter(f.sym, f.tf, f.sig);
    } catch (e) {
      this.warnOnce("scan", `Scan problem: ${(e as Error).message}`, 60000);
    } finally { this.scanning = false; }
  }

  private async enter(sym: string, tf: TfId, sig: Signal) {
    const st = this.snap.state!;
    const name = label(sym);
    if (st.locked || st.tradesToday >= RULES.maxDaily || st.open.length >= RULES.maxOpen || st.open.some((o) => o.symbol === sym)) return;
    const price = this.prices[sym];
    const spec = this.snap.specs[sym];
    if (!price || !spec) return;
    if (Math.abs(price - sig.price) > 0.5 * sig.atr) { this.log("info", `${name} ${tfById(tf).label}: setup skipped, price already moved away from the signal.`); return; }
    const dir = sig.side === "Buy" ? 1 : -1;
    const sl = roundTo(price - dir * sig.slDist, spec.tick);
    const tp = roundTo(price + dir * sig.rr * sig.slDist, spec.tick);
    let equity: number;
    try { equity = await this.refreshEquity(); } catch (e) { this.log("warn", (e as Error).message); return; }
    // compounding on: stake from the current balance. Off: stake from a fixed base (never more than the balance).
    const base = this.cfg.compound ? equity : Math.min(equity, this.cfg.fixedBase);
    const size = stake(base, price, this.cfg.leverage, spec);
    if (!size.ok) {
      this.warnOnce(`size:${sym}`, `${name}: a 5% stake at ${this.cfg.leverage}x is below Bybit's minimum order. It would need a stake base of about $${Math.ceil(size.minBase)}.`);
      return;
    }
    try {
      const t = await api<Trade>("/trade/open", "POST", {
        mode: this.cfg.mode, symbol: sym, side: sig.side, qty: size.qty, entry: price, sl, tp, tf: tfById(tf).label,
        conf: sig.confidence, leverage: this.cfg.leverage, equity,
      });
      await this.refreshState();
      this.log("open", `${sig.side === "Buy" ? "Bought" : "Sold"} ${name} ${tfById(tf).label} at ${fmt(t.entry)}. Confidence ${sig.confidence}%. Stop ${fmt(sl)}, target ${fmt(tp)}. ${sig.reasons[0]}.`);
    } catch (e) {
      await this.refreshState().catch(() => {});
      this.log("warn", `${name}: ${(e as Error).message}`);
    }
  }

  /* ---------- balance + state */
  private async refreshEquity(force = false): Promise<number> {
    if (!force && Date.now() - this.equityAt < 15000 && this.snap.equity != null) return this.snap.equity;
    let eq: number;
    if (this.cfg.mode === "paper") {
      const st = await api<DayState>("/state?mode=paper");
      eq = this.cfg.paperStart + st.totalPnl;
    } else {
      if (!this.cfg.hasKeys) throw new Error("Add your Bybit API keys in Settings first.");
      eq = (await api<{ equity: number }>("/account")).equity;
    }
    this.equityAt = Date.now();
    this.set({ equity: eq });
    return eq;
  }

  private untilText(st: DayState) {
    return st.lockedUntil ? new Date(st.lockedUntil).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "tomorrow";
  }

  private async loadState() {
    const state = this.cfg.mode === "bybit"
      ? await api<DayState>("/trade/sync", "POST", { mode: this.cfg.mode })
      : await api<DayState>(`/state?mode=${this.cfg.mode}`);
    this.stateDay = today();
    this.set({ state });
    return state;
  }

  private async refreshState(sync = false) {
    const prev = new Set((this.snap.state?.open ?? []).map((t) => t.id));
    const state = sync ? await api<DayState>("/trade/sync", "POST", { mode: this.cfg.mode }) : await api<DayState>(`/state?mode=${this.cfg.mode}`);
    this.stateDay = today();
    this.set({ state });
    const gone = [...prev].filter((id) => !state.open.some((t) => t.id === id));
    if (gone.length) {
      const rows = await api<Trade[]>(`/trades?mode=${this.cfg.mode}`).catch(() => [] as Trade[]);
      for (const id of gone) {
        const t = rows.find((r) => r.id === id);
        if (t?.pnl != null) this.log(t.pnl >= 0 ? "win" : "loss", `${label(t.symbol)} ${t.tf} closed ${money(t.pnl)} (${t.reason ?? "exit"}).`);
      }
      this.equityAt = 0;
      void this.refreshEquity(true).catch(() => {});
    }
    if (state.locked && this.snap.status === "running") {
      this.set({ status: "locked", lockNotice: true });
      this.log("warn", `${RULES.maxConsecLosses} losses in a row. No new trades until ${this.untilText(state)}.`);
    }
    if (state.locked && !state.open.length) this.teardown();
  }

  /* ---------- manage open positions */
  private async manage() {
    if (this.busy) return;
    this.busy = true;
    try {
      let st = this.snap.state;
      if (!st) return;
      if (today() !== this.stateDay) { await this.refreshState(); st = this.snap.state!; }
      let changed = false;
      for (const t of st.open) {
        const price = this.prices[t.symbol];
        if (!price) continue;
        const dir = t.side === "Buy" ? 1 : -1;
        if (this.cfg.mode === "paper" && (dir * (price - t.sl) <= 0 || dir * (price - t.tp) >= 0)) {
          await api("/trade/close", "POST", { id: t.id, reason: dir * (price - t.tp) >= 0 ? "tp" : "sl", price });
          changed = true; continue;
        }
        const tf = TIMEFRAMES.find((x) => x.label === t.tf) ?? tfById("5");
        if (Date.now() - new Date(t.openedAt).getTime() >= tf.min * 60000 * RULES.timeStopBars) {
          await api("/trade/close", "POST", { id: t.id, reason: "time", price });
          changed = true; continue;
        }
        const alreadyBE = dir * (t.sl - t.entry) >= 0;
        const initDist = Math.abs(t.entry - t.sl);
        const spec = this.snap.specs[t.symbol];
        if (!alreadyBE && spec && dir * (price - t.entry) >= RULES.beAtR * initDist && !this.amending.has(t.id)) {
          this.amending.add(t.id);
          try {
            await api("/trade/amend", "POST", { id: t.id, sl: roundTo(t.entry + dir * RULES.beBufferPct * t.entry, spec.tick) });
            this.log("info", `${label(t.symbol)}: stop moved to break-even.`);
            changed = true;
          } catch (e) { this.warnOnce(`be:${t.id}`, `${label(t.symbol)}: could not move stop (${(e as Error).message})`, 60000); }
          finally { this.amending.delete(t.id); }
        }
      }
      if (changed || (this.cfg.mode === "bybit" && st.open.length && Date.now() - this.lastSync > 8000)) {
        this.lastSync = Date.now();
        await this.refreshState(this.cfg.mode === "bybit");
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) { this.teardown(); this.set({ status: "error", error: "Your session expired. Sign in again." }); }
    } finally { this.busy = false; }
  }

  /** paper trades left open while the app was closed: replay 1-minute candles to see what happened */
  private async resolvePaper() {
    const open = (await api<DayState>("/state?mode=paper")).open;
    for (const t of open) {
      const candles = await fetchKlines(t.symbol, "1", 1000, new Date(t.openedAt).getTime()).catch(() => [] as Candle[]);
      const dir = t.side === "Buy" ? 1 : -1;
      for (const c of candles) {
        const hitSl = dir > 0 ? c.l <= t.sl : c.h >= t.sl;
        const hitTp = dir > 0 ? c.h >= t.tp : c.l <= t.tp;
        if (hitSl || hitTp) { await api("/trade/close", "POST", { id: t.id, reason: hitSl ? "sl" : "tp", price: hitSl ? t.sl : t.tp }); break; }
      }
    }
  }
}

/* ---------------------------------------------------------------- backtest runner */

export interface BtRow { symbol: string; tf: string; res: BtResult }

/** Replays the exact live rules (75% gate included) on recent Bybit history for the busiest pairs. */
export async function runBacktests(o: { tfs: TfId[]; universe: number; lev: number; onProgress: (msg: string) => void; onRow: (r: BtRow) => void }) {
  const pairs = (await fetchUniverse(Math.min(o.universe, 12))).map((p) => p.symbol);
  if (!pairs.includes("BTCUSDT")) pairs.push("BTCUSDT");
  const CANDLES = 3000;
  for (const tf of o.tfs) {
    const def = tfById(tf);
    const n1 = Math.ceil((CANDLES * def.min) / def.htfMin) + 80, n2 = Math.ceil((CANDLES * def.min) / def.htf2Min) + 80;
    o.onProgress(`Loading ${def.label} history for ${pairs.length} pairs…`);
    const btcH1 = await fetchKlines("BTCUSDT", def.htf, n1);
    let done = 0;
    await pool(pairs, 3, async (sym) => {
      try {
        const [c, h1, h2] = await Promise.all([fetchKlines(sym, tf, CANDLES), fetchKlines(sym, def.htf, n1), fetchKlines(sym, def.htf2, n2)]);
        if (c.length < 400) return;
        const res = await backtest(c, h1, h2, sym === "BTCUSDT" ? null : btcH1, { tfMin: def.min, h1Min: def.htfMin, h2Min: def.htf2Min, lev: o.lev, self: sym === "BTCUSDT" });
        o.onRow({ symbol: sym, tf: def.label, res });
      } catch { /* pair unavailable: skip */ }
      o.onProgress(`${def.label}: tested ${++done} of ${pairs.length} pairs`);
    });
  }
}
