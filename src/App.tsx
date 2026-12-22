import { Component, useCallback, useEffect, useMemo, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { Bot, runBacktests, type BtRow, type Config, type Mode, type Trade } from "./bot";
import { ApiError, api, market } from "./bybit";
import { RULES, TIMEFRAMES, ema, label, summarize, type TfId } from "./engine";

const bot = new Bot();

interface Me { email: string; hasKeys: boolean; env: "demo" | "live"; keyHint: string | null }
type View = "bot" | "trades" | "test" | "settings";
interface Check { name: string; ok: boolean; detail: string }
interface LastBt { at: number; trades: number; netR: number; pf: number; avgR: number }

/* ------------------------------------------------------------------ helpers */

const ls = {
  get<T>(k: string, d: T): T { try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : d; } catch { return d; } },
  set(k: string, v: unknown) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const fmtPx = (n: number) => (n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4) : n.toPrecision(4));
const money = (n: number, sign = false) => `${n < 0 ? "-" : sign ? "+" : ""}$${Math.abs(n).toFixed(2)}`;
const pct = (n: number) => `${n >= 0 ? "+" : "-"}${Math.abs(n).toFixed(2)}%`;
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
const tone = (n: number) => (n > 0 ? "up" : n < 0 ? "down" : "");
const tfLabel = (id: string) => TIMEFRAMES.find((t) => t.id === id)?.label ?? id;

function useInstall() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [evt, setEvt] = useState<any>(null);
  const standalone = () => matchMedia("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
  const [installed, setInstalled] = useState(standalone);
  useEffect(() => {
    const before = (e: Event) => { e.preventDefault(); setEvt(e); };
    const done = () => { setInstalled(true); setEvt(null); };
    window.addEventListener("beforeinstallprompt", before);
    window.addEventListener("appinstalled", done);
    return () => { window.removeEventListener("beforeinstallprompt", before); window.removeEventListener("appinstalled", done); };
  }, []);
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const install = async () => { if (!evt) return false; await evt.prompt(); await evt.userChoice; setEvt(null); return true; };
  return { installed, ios, install };
}

function Modal({ children, alert, onClose }: { children: ReactNode; alert?: boolean; onClose: () => void }) {
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === "Escape" && onClose(); window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k); }, [onClose]);
  return (
    <div className="scrim" onClick={onClose}>
      <div className={`modal${alert ? " alert" : ""}`} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>{children}</div>
    </div>
  );
}

function Rail({ total, filled, label: l, value, cls, mark }: { total: number; filled: number; label: string; value: string; cls?: string; mark?: number }) {
  return (
    <div className={`rail ${cls ?? ""}`}>
      <div className="head"><span>{l}</span><span>{value}</span></div>
      <div className="bar" aria-hidden="true">{Array.from({ length: total }, (_, i) => <i key={i} className={`${i < filled ? "on" : ""} ${mark === i + 1 ? "mark" : ""}`} />)}</div>
    </div>
  );
}

function Logo() {
  return (
    <svg viewBox="0 0 512 512" aria-hidden="true"><rect width="512" height="512" rx="112" fill="#130d25" /><path d="M96 350 L184 250 L252 300 L340 170 L416 120" fill="none" stroke="#ff2e9a" strokeWidth="38" strokeLinecap="round" strokeLinejoin="round" /><circle cx="416" cy="120" r="30" fill="#22f0ff" /></svg>
  );
}

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="auth"><div className="card" style={{ display: "grid", gap: 12, maxWidth: 420 }}>
        <h2>Something broke</h2>
        <p className="muted">The app hit an unexpected error. Open positions keep their stop loss and take profit on the exchange. Reload to continue.</p>
        <button className="btn primary" onClick={() => location.reload()}>Reload</button>
      </div></div>
    );
  }
}

/* ------------------------------------------------------------------ auth */

function AuthScreen({ onDone }: { onDone: () => void }) {
  const [signup, setSignup] = useState(false);
  const [email, setEmail] = useState(""), [pw, setPw] = useState(""), [invite, setInvite] = useState("");
  const [needInvite, setNeedInvite] = useState(false);
  const [err, setErr] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => { api<{ inviteRequired: boolean }>("/auth/config").then((c) => setNeedInvite(c.inviteRequired)).catch(() => {}); }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(""); setBusy(true);
    try { await api(signup ? "/auth/register" : "/auth/login", "POST", { email, password: pw, invite }); onDone(); }
    catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="auth">
      <form className="card" onSubmit={submit}>
        <div className="brand"><Logo /> Scalper</div>
        <h1>{signup ? "Create your account" : "Sign in"}</h1>
        <label className="field"><span>Email</span><input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label className="field"><span>Password{signup ? " (8+ characters)" : ""}</span>
          <input type="password" autoComplete={signup ? "new-password" : "current-password"} required minLength={signup ? 8 : 1} value={pw} onChange={(e) => setPw(e.target.value)} /></label>
        {signup && needInvite && <label className="field"><span>Invite code</span><input type="text" autoComplete="off" required value={invite} onChange={(e) => setInvite(e.target.value)} /></label>}
        {err && <p className="err" role="alert">{err}</p>}
        <button className="btn primary" disabled={busy}>{busy ? "Please wait…" : signup ? "Create account" : "Sign in"}</button>
        <button type="button" className="btn ghost" onClick={() => { setSignup(!signup); setErr(""); }}>{signup ? "I already have an account" : "Create an account"}</button>
        <p className="muted small">Automated trading can lose money. Start with paper trading, then a Bybit Demo account, before using real funds.</p>
      </form>
    </div>
  );
}

/* ------------------------------------------------------------------ chart */

function Chart({ sym, tf }: { sym: string; tf: TfId }) {
  useSyncExternalStore(bot.subscribe, bot.getSnapshot);
  const snap = bot.getSnapshot();
  const all = bot.chart(sym, tf);
  const narrow = window.innerWidth < 600;
  const keep = narrow ? 40 : 70;
  const c = all.slice(-keep);
  if (c.length < 10) return <p className="empty">The chart appears once the bot has loaded market data.</p>;
  const e20 = ema(all.map((x) => x.c), 20).slice(-keep), e50 = ema(all.map((x) => x.c), 50).slice(-keep);
  const trades = (snap.state?.open ?? []).filter((t) => t.symbol === sym);
  const lines = trades.flatMap((t) => [{ v: t.entry, col: "#22f0ff", n: "entry" }, { v: t.sl, col: "#ff2e9a", n: "stop" }, { v: t.tp, col: "#3dffb0", n: "target" }]);
  const vals = [...c.flatMap((x) => [x.h, x.l]), ...lines.map((l) => l.v)];
  const hi = Math.max(...vals), lo = Math.min(...vals), pad = (hi - lo) * 0.06 || 1;
  const W = narrow ? 520 : 800, H = narrow ? 340 : 300, R = 70, step = (W - R) / c.length;
  const y = (v: number) => H - ((v - (lo - pad)) / (hi - lo + 2 * pad)) * (H - 10) - 5;
  const path = (a: number[]) => a.map((v, i) => `${i ? "L" : "M"}${(i * step + step / 2).toFixed(1)} ${y(v).toFixed(1)}`).join("");
  const ticks = [0, 1, 2, 3].map((k) => lo + ((hi - lo) * k) / 3);
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${label(sym)} candlestick chart`}>
      {ticks.map((v) => <g key={v}><line x1="0" x2={W - R} y1={y(v)} y2={y(v)} stroke="#2c2050" strokeDasharray="3 5" /><text x={W - R + 6} y={y(v) + 4}>{fmtPx(v)}</text></g>)}
      {c.map((x, i) => {
        const up = x.c >= x.o, col = up ? "#3dffb0" : "#ff2e9a", cx = i * step + step / 2;
        return <g key={x.t}><line x1={cx} x2={cx} y1={y(x.h)} y2={y(x.l)} stroke={col} /><rect x={cx - step * 0.32} width={step * 0.64} y={Math.min(y(x.o), y(x.c))} height={Math.max(1.5, Math.abs(y(x.o) - y(x.c)))} fill={col} /></g>;
      })}
      <path d={path(e20)} fill="none" stroke="#ffb938" strokeWidth="1.5" />
      <path d={path(e50)} fill="none" stroke="#22f0ff" strokeWidth="1.5" />
      {lines.map((l, i) => <g key={i}><line x1="0" x2={W - R} y1={y(l.v)} y2={y(l.v)} stroke={l.col} strokeWidth="1.4" strokeDasharray="6 4" /><text x={W - R + 6} y={y(l.v) + 4} style={{ fill: l.col }}>{l.n}</text></g>)}
    </svg>
  );
}

/* ------------------------------------------------------------------ account strip */

function Stat({ label: l, value, sub, cls }: { label: string; value: string; sub?: string; cls?: string }) {
  return <div className="stat"><span className="muted small">{l}</span><b className={cls}>{value}</b>{sub && <span className={`small ${cls ?? "muted"}`}>{sub}</span>}</div>;
}

function AccountStrip({ cfg }: { cfg: Config }) {
  const snap = useSyncExternalStore(bot.subscribe, bot.getSnapshot);
  const st = snap.state, eq = snap.equity;
  const unreal = (st?.open ?? []).reduce((s, t) => { const px = snap.prices[t.symbol]; return px ? s + (t.side === "Buy" ? 1 : -1) * (px - t.entry) * t.qty : s; }, 0);
  const startOfDay = eq != null && st ? eq - st.pnlToday : null;
  const dayPct = startOfDay && startOfDay > 0 && st ? (st.pnlToday / startOfDay) * 100 : 0;
  const total = st?.totalPnl ?? 0;
  const allPct = cfg.mode === "paper" && cfg.paperStart > 0 ? (total / cfg.paperStart) * 100 : null;
  const wr = st && st.closedCount ? Math.round((st.wins / st.closedCount) * 100) : null;
  return (
    <section className="stats" aria-label="Account">
      <Stat label={cfg.mode === "paper" ? "Paper balance" : cfg.env === "demo" ? "Demo balance" : "Live balance"} value={eq != null ? money(eq) : "–"} sub={eq == null ? (cfg.mode === "bybit" && !cfg.hasKeys ? "Add API keys in Settings" : "Loading…") : unreal ? `${money(unreal, true)} open` : undefined} cls={eq != null && unreal ? tone(unreal) : undefined} />
      <Stat label="Today's profit / loss" value={money(st?.pnlToday ?? 0, true)} sub={pct(dayPct)} cls={tone(st?.pnlToday ?? 0)} />
      <Stat label="All-time profit / loss" value={money(total, true)} sub={allPct != null ? pct(allPct) : st ? `${st.closedCount} trades` : undefined} cls={tone(total)} />
      <Stat label="Win rate" value={wr != null ? `${wr}%` : "–"} sub={st ? `${st.wins} of ${st.closedCount} won` : undefined} />
    </section>
  );
}

/* ------------------------------------------------------------------ bot view */

function BotView({ cfg, setCfg, go }: { cfg: Config; setCfg: (c: Config) => void; go: (v: View) => void }) {
  const snap = useSyncExternalStore(bot.subscribe, bot.getSnapshot);
  const [confirmLive, setConfirmLive] = useState(false), [ack, setAck] = useState(false);
  const [chartSym, setChartSym] = useState("BTCUSDT");
  const [chartTf, setChartTf] = useState<TfId>(cfg.tfs[0] ?? "5");
  const st = snap.state;
  const busy = snap.status === "starting";
  const running = snap.status === "running";
  const live = cfg.mode === "bybit" && cfg.env === "live";
  const locked = !!st?.locked;
  const lastBt = ls.get<LastBt | null>("lastBt", null);
  const equity = snap.equity;
  const base = equity == null ? null : cfg.compound ? equity : Math.min(equity, cfg.fixedBase);

  useEffect(() => { void bot.peek(cfg); }, [cfg.mode, cfg.hasKeys]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!cfg.tfs.includes(chartTf)) setChartTf(cfg.tfs[0] ?? "5"); }, [cfg.tfs, chartTf]);
  useEffect(() => { bot.setStake(cfg.compound, cfg.fixedBase); }, [cfg.compound, cfg.fixedBase]);
  useEffect(() => {
    const id = window.setInterval(() => { const s = bot.getSnapshot().status; if (s === "idle" || s === "error" || s === "locked") void bot.peek(cfg); }, 30000);
    return () => window.clearInterval(id);
  }, [cfg]);
  useEffect(() => { if (snap.pairs.length && !snap.pairs.includes(chartSym)) setChartSym(snap.pairs[0]); }, [snap.pairs, chartSym]);

  const press = () => {
    if (running) return bot.stop();
    if (cfg.mode === "bybit" && !cfg.hasKeys) return go("settings");
    if (live && !locked) { setAck(false); return setConfirmLive(true); }
    void bot.start(cfg);
  };
  const toggleTf = (id: TfId) => {
    const next = cfg.tfs.includes(id) ? cfg.tfs.filter((t) => t !== id) : [...cfg.tfs, id];
    if (next.length) setCfg({ ...cfg, tfs: next });
  };
  const allOn = cfg.tfs.length === TIMEFRAMES.length;
  const off = running || busy;

  const rows = useMemo(() => snap.pairs.map((sym) => {
    const best = Math.max(0, ...cfg.tfs.map((tf) => snap.conf[`${sym}:${tf}`] ?? 0));
    const r = snap.reads[`${sym}:${cfg.tfs[0]}`];
    return { sym, best, r, px: snap.prices[sym] };
  }).sort((a, b) => b.best - a.best), [snap.pairs, snap.conf, snap.reads, snap.prices, cfg.tfs]);

  return (
    <div className="stack">
      <AccountStrip cfg={cfg} />
      <div className="grid two">
        <div className="stack">
          <section className="card">
            <div className="row between">
              <h2>Bot</h2>
              <span className={`badge ${cfg.mode === "paper" ? "paper" : cfg.env === "live" ? "live" : "test"}`}>{cfg.mode === "paper" ? "Paper" : cfg.env === "live" ? "Live funds" : "Bybit Demo"}</span>
            </div>
            <div className="power">
              <button className={running ? "on" : snap.status === "locked" || locked ? "paused" : ""} onClick={press} disabled={busy} aria-label={running ? "Stop the bot" : "Start the bot"}>
                <span>{busy ? "Analysing" : running ? "Stop" : snap.status === "locked" || locked ? "Paused" : "Start"}
                  <small>{busy ? "reading the market" : running ? (snap.feed === "live" ? "scanning live" : "reconnecting…") : snap.status === "locked" || locked ? "until tomorrow" : "analyse & trade"}</small></span>
              </button>
            </div>
            {busy && snap.progress && <div className="progress" role="progressbar" aria-valuenow={snap.progress.done} aria-valuemax={snap.progress.total}><i style={{ width: `${(snap.progress.done / Math.max(1, snap.progress.total)) * 100}%` }} /><span className="small muted">Loading market data {snap.progress.done} of {snap.progress.total}</span></div>}
            {snap.error && <p className="err" role="alert">{snap.error}</p>}
            <div className="stack" style={{ marginTop: 14 }}>
              <div className="field"><span>Trading with</span>
                <div className="seg" role="group" aria-label="Mode">
                  {(["paper", "bybit"] as Mode[]).map((m) => <button key={m} aria-pressed={cfg.mode === m} disabled={off} onClick={() => setCfg({ ...cfg, mode: m })}>{m === "paper" ? "Paper money" : "Bybit account"}</button>)}
                </div>
              </div>
              <div className="field"><span>Pairs to scan (by 24h volume)</span>
                <div className="seg" role="group" aria-label="Pairs">
                  {[10, 20, 40].map((n) => <button key={n} aria-pressed={cfg.universe === n} disabled={off} onClick={() => setCfg({ ...cfg, universe: n })}>Top {n}</button>)}
                </div>
                <span className="small">BTC, ETH and gold are always included when listed. Any pair needs {RULES.minConfidence}% confidence to trade.</span>
              </div>
              <div className="field"><span>Timeframes to scan</span>
                <div className="seg" role="group" aria-label="Timeframes">
                  {TIMEFRAMES.map((t) => <button key={t.id} aria-pressed={cfg.tfs.includes(t.id)} disabled={off} onClick={() => toggleTf(t.id)}>{t.label}</button>)}
                  <button aria-pressed={allOn} disabled={off} onClick={() => setCfg({ ...cfg, tfs: TIMEFRAMES.map((t) => t.id) })}>All</button>
                </div>
                <span className="small">1m setups are rare because fees are large next to a 1m move. 5m and 15m usually give more trades.</span>
              </div>
              <div className="field"><span>Leverage</span>
                <div className="seg" role="group" aria-label="Leverage">
                  {[1, 2, 3].map((l) => <button key={l} aria-pressed={cfg.leverage === l} disabled={off} onClick={() => setCfg({ ...cfg, leverage: l })}>{l}x</button>)}
                </div>
              </div>
            </div>
          </section>

          <section className="card">
            <h2>Stake and compounding</h2>
            <div className="stack">
              <div className="field"><span>Compounding</span>
                <div className="seg" role="group" aria-label="Compounding">
                  <button aria-pressed={cfg.compound} onClick={() => setCfg({ ...cfg, compound: true })}>On</button>
                  <button aria-pressed={!cfg.compound} onClick={() => setCfg({ ...cfg, compound: false, fixedBase: equity != null ? Math.floor(equity) : cfg.fixedBase })}>Off</button>
                </div>
                <span className="small">{cfg.compound ? "Every trade stakes 5% of your current balance, so profits are reinvested and losses shrink the next stake." : "Every trade stakes 5% of the fixed base below, so profits are not reinvested. It never stakes more than 5% of your actual balance."}</span>
              </div>
              {!cfg.compound && (
                <label className="field"><span>Fixed stake base (USD)</span>
                  <input type="number" min={RULES.minDeposit} step={50} value={cfg.fixedBase} onChange={(e) => setCfg({ ...cfg, fixedBase: Math.max(RULES.minDeposit, Number(e.target.value) || RULES.minDeposit) })} /></label>
              )}
              <div className="row between small"><span className="muted">Stake base</span><b>{base != null ? money(base) : "–"}</b></div>
              <div className="row between small"><span className="muted">Margin per trade (5%)</span><b>{base != null ? `${money(base * RULES.stakePct)}, position ${money(base * RULES.stakePct * cfg.leverage)}` : "–"}</b></div>
            </div>
          </section>

          <section className="card">
            <h2>Guard rails</h2>
            <div className="stack">
              <Rail cls="loss" total={RULES.maxConsecLosses} filled={st?.consecLosses ?? 0} label="Losses in a row" value={`${st?.consecLosses ?? 0} of ${RULES.maxConsecLosses}`} />
              <Rail total={RULES.maxDaily} filled={st?.tradesToday ?? 0} mark={RULES.targetDaily} label="Trades today (aim 4+, max 10)" value={`${st?.tradesToday ?? 0} of ${RULES.maxDaily}`} />
              <Rail total={RULES.maxOpen} filled={st?.open.length ?? 0} label="Open positions" value={`${st?.open.length ?? 0} of ${RULES.maxOpen}`} />
            </div>
          </section>
        </div>

        <div className="stack">
          <section className="card">
            <div className="row between"><h2>Scanner</h2><span className="muted small">{snap.pairs.length ? `${snap.pairs.length} pairs, need ${RULES.minConfidence}%` : ""}</span></div>
            {!rows.length ? <p className="empty">Press Start. The bot ranks every pair by confidence and only trades at {RULES.minConfidence}% or higher.</p> : (
              <div className="table scanner">
                <div className="tr th" style={{ ["--cols" as string]: 4 }}><span>Pair</span><span>Price</span><span>Trend</span><span>Confidence</span></div>
                {rows.map(({ sym, best, r, px }) => (
                  <div className="tr" style={{ ["--cols" as string]: 4 }} key={sym}>
                    <b>{label(sym)}</b>
                    <span>{px ? fmtPx(px) : "–"}</span>
                    <span className={r?.trend === "Bullish" ? "up" : r?.trend === "Bearish" ? "down" : "muted"}>{r ? `${r.trend === "Bullish" ? "▲" : r.trend === "Bearish" ? "▼" : "◆"} ${r.trend}` : "–"}</span>
                    <span className={best >= RULES.minConfidence ? "up" : "muted"}>{best ? `${best}%${best >= RULES.minConfidence ? " ready" : ""}` : "no setup"}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="card">
            <div className="row between">
              <h2>Chart</h2>
              <div className="row">
                <select aria-label="Chart pair" value={chartSym} onChange={(e) => setChartSym(e.target.value)} disabled={!snap.pairs.length}>
                  {(snap.pairs.length ? snap.pairs : ["BTCUSDT"]).map((s) => <option key={s} value={s}>{label(s)}</option>)}
                </select>
                <div className="seg" role="group" aria-label="Chart timeframe">{cfg.tfs.map((t) => <button key={t} aria-pressed={chartTf === t} onClick={() => setChartTf(t)}>{tfLabel(t)}</button>)}</div>
              </div>
            </div>
            <Chart sym={chartSym} tf={chartTf} />
            <p className="small muted" style={{ marginTop: 8 }}>Amber line: EMA20. Cyan line: EMA50.</p>
          </section>

          <section className="card">
            <h2>Open positions</h2>
            {!st?.open.length ? <p className="empty">No open positions. The bot holds up to {RULES.maxOpen} at once, one per pair.</p> : (
              <div className="stack">
                {st.open.map((t) => {
                  const px = snap.prices[t.symbol], dir = t.side === "Buy" ? 1 : -1;
                  const pnl = px ? dir * (px - t.entry) * t.qty : 0;
                  const pos = px ? Math.min(1, Math.max(0, (px - Math.min(t.sl, t.tp)) / Math.abs(t.tp - t.sl))) : 0.5;
                  return (
                    <div className="pos" key={t.id}>
                      <div className="row between">
                        <b>{label(t.symbol)} <span className={t.side === "Buy" ? "up" : "down"}>{t.side === "Buy" ? "Long" : "Short"}</span> <span className="muted small">{t.tf}{t.conf ? `, ${t.conf}%` : ""}</span></b>
                        <b className={tone(pnl)}>{money(pnl, true)}</b>
                      </div>
                      <div className="meter" aria-hidden="true"><b style={{ left: `calc(${(t.side === "Buy" ? pos : 1 - pos) * 100}% - 1px)` }} /></div>
                      <div className="row between small muted"><span>Stop {fmtPx(t.sl)}</span><span>In {fmtPx(t.entry)}</span><span>Target {fmtPx(t.tp)}</span></div>
                      {(running || snap.status === "locked") && <button className="btn danger" onClick={() => void bot.closeNow(t.id)}>Close now</button>}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="card">
            <h2>Activity</h2>
            {!snap.log.length ? <p className="empty">Nothing yet.</p> : (
              <ul className="log">{snap.log.map((l, i) => <li key={`${l.t}${i}`}><time>{clock(l.t)}</time><span className={l.kind}>{l.text}</span></li>)}</ul>
            )}
          </section>
        </div>
      </div>

      {snap.lockNotice && (
        <Modal alert onClose={bot.dismissLockNotice}>
          <h2>Trading is paused for today</h2>
          <p>The bot hit {RULES.maxConsecLosses} losses in a row, so it stopped to protect your balance. It cannot start again until {st?.lockedUntil ? new Date(st.lockedUntil).toLocaleString([], { weekday: "long", hour: "2-digit", minute: "2-digit" }) : "tomorrow"} (00:00 UTC). Trades resume the next day.</p>
          <button className="btn primary" onClick={bot.dismissLockNotice}>Understood</button>
        </Modal>
      )}
      {confirmLive && (
        <Modal onClose={() => setConfirmLive(false)}>
          <h2>Trade with real money?</h2>
          <p>The bot will place real orders on your live Bybit account: {RULES.stakePct * 100}% of {cfg.compound ? "your balance" : "your fixed base"} per trade at up to {cfg.leverage}x. Each trade has a stop loss on Bybit, but losses are possible.</p>
          <p className={lastBt && lastBt.netR <= 0 ? "err" : "muted"}>
            {lastBt ? `Your last backtest (${new Date(lastBt.at).toLocaleDateString()}): ${lastBt.trades} trades, net ${lastBt.netR.toFixed(1)}R, profit factor ${Number.isFinite(lastBt.pf) ? lastBt.pf.toFixed(2) : "n/a"}.${lastBt.netR <= 0 ? " It lost money. Stay on paper or Demo." : ""}` : "You have not run a backtest yet. Run one on the Backtest tab first."}
          </p>
          <label className="row"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> <span>I understand I can lose money.</span></label>
          <div className="row"><button className="btn primary" disabled={!ack} onClick={() => { setConfirmLive(false); void bot.start(cfg); }}>Start live trading</button><button className="btn" onClick={() => setConfirmLive(false)}>Cancel</button></div>
        </Modal>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ trades */

function TradesView({ cfg }: { cfg: Config }) {
  const snap = useSyncExternalStore(bot.subscribe, bot.getSnapshot);
  const [rows, setRows] = useState<Trade[] | null>(null);
  const [err, setErr] = useState("");
  const key = `${snap.state?.tradesToday}-${snap.state?.open.length}-${snap.state?.totalPnl}`;
  useEffect(() => { api<Trade[]>(`/trades?mode=${cfg.mode}`).then(setRows).catch((e: Error) => setErr(e.message)); }, [cfg.mode, key]);
  const closed = (rows ?? []).filter((r) => r.status === "closed");
  const wins = closed.filter((r) => (r.pnl ?? 0) > 0).length;
  const net = closed.reduce((s, r) => s + (r.pnl ?? 0), 0);
  const curve = useMemo(() => { let c = 0; return [...closed].reverse().map((r) => (c += r.pnl ?? 0)); }, [closed.length, net]); // eslint-disable-line react-hooks/exhaustive-deps
  const spark = (() => {
    if (curve.length < 2) return null;
    const lo = Math.min(0, ...curve), hi = Math.max(0, ...curve), W = 600, H = 90;
    const x = (i: number) => (i / (curve.length - 1)) * W, y = (v: number) => H - 6 - ((v - lo) / (hi - lo || 1)) * (H - 12);
    return <svg className="spark" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Profit and loss over time"><line x1="0" x2={W} y1={y(0)} y2={y(0)} stroke="#2c2050" strokeDasharray="4 4" /><path d={curve.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join("")} fill="none" stroke={net >= 0 ? "#3dffb0" : "#ff2e9a"} strokeWidth="2.5" /></svg>;
  })();
  return (
    <section className="card">
      <h2>Trade history</h2>
      {err && <p className="err">{err}</p>}
      <div className="row between" style={{ margin: "10px 0" }}>
        <span>{closed.length} closed</span><span>Win rate {closed.length ? Math.round((wins / closed.length) * 100) : 0}%</span><b className={tone(net)}>{money(net, true)}</b>
      </div>
      {spark}
      {!rows?.length ? <p className="empty">No trades yet.</p> : (
        <div className="table" style={{ marginTop: 10 }}>
          <div className="tr th" style={{ ["--cols" as string]: 7 }}><span>Opened</span><span>Pair</span><span>Side</span><span>Confidence</span><span>Entry</span><span>Exit</span><span>Result</span></div>
          {rows.map((r) => (
            <div className="tr" style={{ ["--cols" as string]: 7 }} key={r.id}>
              <span className="muted">{new Date(r.openedAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}</span>
              <span>{label(r.symbol)} {r.tf}</span>
              <span className={r.side === "Buy" ? "up" : "down"}>{r.side === "Buy" ? "Long" : "Short"}</span>
              <span className="muted">{r.conf ? `${r.conf}%` : "–"}</span>
              <span>{fmtPx(r.entry)}</span>
              <span className="muted">{r.status === "open" ? "open" : r.reason}</span>
              <b className={tone(r.pnl ?? 0)}>{r.pnl == null ? "–" : money(r.pnl, true)}</b>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ backtest */

function TestView({ cfg }: { cfg: Config }) {
  const [rows, setRows] = useState<BtRow[]>([]);
  const [busy, setBusy] = useState(false), [err, setErr] = useState(""), [msg, setMsg] = useState("");
  const run = async () => {
    setBusy(true); setErr(""); setRows([]);
    const acc: BtRow[] = [];
    try {
      await runBacktests({ tfs: cfg.tfs, universe: cfg.universe, lev: cfg.leverage, onProgress: setMsg, onRow: (r) => { acc.push(r); setRows([...acc]); } });
      const all = acc.flatMap((r) => r.res.list);
      const s = summarize(all, 1);
      ls.set("lastBt", { at: Date.now(), trades: s.trades, netR: s.netR, pf: s.profitFactor, avgR: s.avgR } satisfies LastBt);
      setMsg("");
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const all = rows.flatMap((r) => r.res.list);
  const days = Math.max(1, ...rows.map((r) => r.res.days));
  const tot = summarize(all, days);
  const buckets = [[75, 80], [80, 85], [85, 90], [90, 101]].map(([lo, hi]) => {
    const x = all.filter((t) => t.conf >= lo && t.conf < hi);
    return { name: hi > 100 ? "90%+" : `${lo}-${hi - 1}%`, n: x.length, win: x.length ? x.filter((t) => t.r > 0).length / x.length : 0, avg: x.length ? x.reduce((s, t) => s + t.r, 0) / x.length : 0 };
  });
  return (
    <div className="stack">
      <section className="card">
        <h2>Test the strategy on real Bybit history</h2>
        <p className="muted small" style={{ margin: "8px 0 12px" }}>Replays about 3,000 candles per pair (the busiest {Math.min(cfg.universe, 12)} pairs) on {cfg.tfs.map(tfLabel).join(", ")} with the exact live rules: {RULES.minConfidence}% confidence gate, fees, stop, target, break-even and the 4-loss lock. Entries happen on the next candle's open. Past results do not promise future results.</p>
        <button className="btn primary" onClick={() => void run()} disabled={busy}>{busy ? "Running…" : "Run backtest"}</button>
        {msg && <p className="muted small" style={{ marginTop: 8 }}>{msg}</p>}
        {err && <p className="err" style={{ marginTop: 8 }}>{err}</p>}
      </section>

      {rows.length > 0 && (
        <>
          <section className="card">
            <h2>Result</h2>
            <div className="stats" style={{ marginTop: 12 }}>
              <Stat label="Trades" value={String(tot.trades)} sub={`${tot.perDay.toFixed(1)} a day across the pairs tested`} />
              <Stat label="Win rate" value={`${(tot.winRate * 100).toFixed(0)}%`} />
              <Stat label="Net result" value={`${tot.netR.toFixed(1)}R`} sub={`${tot.avgR.toFixed(2)}R per trade`} cls={tone(tot.netR)} />
              <Stat label="Profit factor" value={Number.isFinite(tot.profitFactor) ? tot.profitFactor.toFixed(2) : "n/a"} sub={`worst dip ${tot.maxDdR.toFixed(1)}R`} cls={tot.profitFactor > 1 ? "up" : tot.trades ? "down" : undefined} />
            </div>
            <p className={tot.netR > 0 ? "ok" : "err"} style={{ marginTop: 12 }}>
              {!tot.trades ? "No trades met the 75% gate on this history. Try more timeframes or Top 40." : tot.netR > 0 ? "Positive on this sample. That is encouraging, not a guarantee: confirm on Demo before using real money." : "This setup lost money on recent data. Do not trade it live. Stay on paper or Demo."}
            </p>
            <p className="small muted" style={{ marginTop: 6 }}>R is one stop-loss distance, after fees. Total return on a {RULES.stakePct * 100}% stake at {cfg.leverage}x: {pct(tot.returnPct)} (not compounded).</p>
          </section>

          <section className="card">
            <h2>Does higher confidence win more?</h2>
            <div className="table" style={{ marginTop: 10 }}>
              <div className="tr th" style={{ ["--cols" as string]: 4 }}><span>Confidence</span><span>Trades</span><span>Win rate</span><span>Avg per trade</span></div>
              {buckets.map((b) => <div className="tr" style={{ ["--cols" as string]: 4 }} key={b.name}><b>{b.name}</b><span>{b.n}</span><span>{b.n ? `${(b.win * 100).toFixed(0)}%` : "–"}</span><span className={tone(b.avg)}>{b.n ? `${b.avg.toFixed(2)}R` : "–"}</span></div>)}
            </div>
            <p className="small muted" style={{ marginTop: 8 }}>Confidence is a weighted checklist score, not a promised win rate. If higher tiers do not win more here, treat the number as a filter, not a probability.</p>
          </section>

          <section className="card">
            <h2>By pair</h2>
            <div className="table" style={{ marginTop: 10 }}>
              <div className="tr th" style={{ ["--cols" as string]: 6 }}><span>Pair</span><span>Trades</span><span>Win rate</span><span>Avg R</span><span>Profit factor</span><span>Return</span></div>
              {[...rows].sort((a, b) => b.res.netR - a.res.netR).map((r) => (
                <div className="tr" style={{ ["--cols" as string]: 6 }} key={r.symbol + r.tf}>
                  <b>{label(r.symbol)} {r.tf}</b><span>{r.res.trades}</span><span>{(r.res.winRate * 100).toFixed(0)}%</span>
                  <span className={tone(r.res.avgR)}>{r.res.avgR.toFixed(2)}R</span><span>{Number.isFinite(r.res.profitFactor) ? r.res.profitFactor.toFixed(2) : "–"}</span><b className={tone(r.res.returnPct)}>{pct(r.res.returnPct)}</b>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ settings */

function SettingsView({ me, cfg, setCfg, refresh, signOut }: { me: Me; cfg: Config; setCfg: (c: Config) => void; refresh: () => void; signOut: () => void }) {
  const [key, setKey] = useState(""), [sec, setSec] = useState(""), [env, setEnv] = useState<"demo" | "live">(me.env);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null), [busy, setBusy] = useState(false);
  const [checks, setChecks] = useState<Check[] | null>(null), [testing, setTesting] = useState(false);
  const [paper, setPaper] = useState(String(cfg.paperStart));
  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try {
      const r = await api<{ equity: number }>("/keys", "PUT", { apiKey: key, apiSecret: sec, env });
      setMsg({ ok: true, text: `Connected to ${env === "live" ? "live" : "Demo"}. Balance ${money(r.equity)}.` }); setKey(""); setSec(""); refresh();
    } catch (x) { setMsg({ ok: false, text: (x as Error).message }); } finally { setBusy(false); }
  };
  const addFunds = async () => {
    setMsg(null);
    try { const r = await api<{ equity: number }>("/demo/funds", "POST", { amount: 10000 }); setMsg({ ok: true, text: `Demo funds added. Balance ${money(r.equity)}.` }); }
    catch (x) { setMsg({ ok: false, text: (x as Error).message }); }
  };
  const test = async () => {
    setTesting(true); setChecks(null);
    const out: Check[] = [];
    try {
      const h = await api<{ ok: boolean; database: boolean; databaseConfigured: boolean; secretSet: boolean }>("/health");
      out.push({ name: "Server and database", ok: h.ok, detail: h.ok ? "Connected" : !h.secretSet ? "APP_SECRET is missing or shorter than 32 characters in Netlify." : !h.databaseConfigured ? "DATABASE_URL is missing in Netlify." : "The database connection failed. Check DATABASE_URL." });
    } catch (e) { out.push({ name: "Server and database", ok: false, detail: (e as Error).message }); }
    try { await market("tickers", { category: "linear", symbol: "BTCUSDT" }); out.push({ name: "Live prices in your browser", ok: true, detail: "OK" }); }
    catch (e) { out.push({ name: "Live prices in your browser", ok: false, detail: `${(e as Error).message}. Check your connection or VPN.` }); }
    if (me.hasKeys) {
      try { out.push(...(await api<Check[]>("/diagnose", "POST"))); } catch (e) { out.push({ name: "Bybit connection", ok: false, detail: (e as Error).message }); }
    } else out.push({ name: "Bybit keys", ok: false, detail: "No API keys saved yet. Paper trading works without them." });
    setChecks(out); setTesting(false);
  };
  return (
    <div className="grid even">
      <div className="stack">
        <section className="card">
          <h2>Bybit connection</h2>
          <form className="stack" onSubmit={save} style={{ marginTop: 12 }}>
            <p className="muted small">{me.hasKeys ? `Connected to ${me.env === "live" ? "live" : "Demo"} with key ${me.keyHint}. Enter new keys to replace them.` : "No keys saved yet. Paper trading works without them."}</p>
            <div className="seg" role="group" aria-label="Environment">
              <button type="button" aria-pressed={env === "demo"} onClick={() => setEnv("demo")}>Demo (practice funds)</button>
              <button type="button" aria-pressed={env === "live"} onClick={() => setEnv("live")}>Live (real funds)</button>
            </div>
            <label className="field"><span>API key</span><input type="text" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} required /></label>
            <label className="field"><span>API secret</span><input type="password" autoComplete="off" value={sec} onChange={(e) => setSec(e.target.value)} required /></label>
            {msg && <p className={msg.ok ? "ok" : "err"} role="status">{msg.text}</p>}
            <div className="row"><button className="btn primary" disabled={busy}>{busy ? "Checking…" : "Save and test"}</button>
              {me.hasKeys && me.env === "demo" && <button type="button" className="btn" onClick={() => void addFunds()}>Add demo funds</button>}
              {me.hasKeys && <button type="button" className="btn danger" onClick={async () => { await api("/keys", "DELETE"); refresh(); }}>Remove keys</button>}</div>
            <ol className="small muted" style={{ paddingLeft: 18, margin: 0, display: "grid", gap: 4 }}>
              <li>Demo: log in to bybit.com, switch to Demo Trading, open API Management there and create a key. Demo keys only work with Demo.</li>
              <li>Live: create the key in your normal account. Give it Contract Orders and Positions permission only, with no withdrawals and no IP restriction.</li>
              <li>Your secret is encrypted before it is stored and is never sent back to the browser.</li>
            </ol>
          </form>
        </section>
        <section className="card">
          <div className="row between"><h2>Connection test</h2><button className="btn" onClick={() => void test()} disabled={testing}>{testing ? "Testing…" : "Run test"}</button></div>
          {checks ? (
            <ul className="checks">{checks.map((c) => <li key={c.name}><b className={c.ok ? "up" : "down"}>{c.ok ? "OK" : "Problem"}</b><span><b>{c.name}</b><br /><span className="muted small">{c.detail}</span></span></li>)}</ul>
          ) : <p className="muted small" style={{ marginTop: 8 }}>Checks the server, the database, live prices and your Bybit keys, and tells you which link is broken.</p>}
        </section>
      </div>
      <div className="stack">
        <section className="card">
          <h2>Paper trading</h2>
          <label className="field"><span>Starting paper balance (minimum ${RULES.minDeposit})</span>
            <input type="number" min={RULES.minDeposit} step={50} value={paper} onChange={(e) => { setPaper(e.target.value); const n = Number(e.target.value); if (n >= RULES.minDeposit) setCfg({ ...cfg, paperStart: n }); }} /></label>
          <button className="btn danger" style={{ marginTop: 10 }} onClick={async () => { if (confirm("Delete all paper trades and start fresh?")) { await api("/paper", "DELETE"); void bot.peek(cfg); } }}>Reset paper history</button>
        </section>
        <section className="card">
          <h2>Account</h2>
          <p className="muted small" style={{ marginBottom: 10 }}>Signed in as {me.email}</p>
          <button className="btn" onClick={signOut}>Sign out</button>
        </section>
        <section className="card">
          <h2>How the bot trades</h2>
          <ul className="small muted" style={{ margin: "10px 0 0", paddingLeft: 18, display: "grid", gap: 4 }}>
            <li>Scans the busiest USDT perpetual pairs and takes only setups with {RULES.minConfidence}% confidence or more, best first.</li>
            <li>Confidence is a checklist score: trend, structure, two higher timeframes, trend strength, volume, momentum, trigger candle and BTC direction. It is not a promised win rate.</li>
            <li>Stake {RULES.stakePct * 100}% of balance as margin per trade, up to {RULES.maxLeverage}x leverage. Minimum balance ${RULES.minDeposit}. Compounding on reinvests profits.</li>
            <li>Stop loss sits past the recent swing (1 to 2.5 ATR). Target is {RULES.rr}x the stop. The stop moves to break-even at {RULES.beAtR}R. Trades older than {RULES.timeStopBars} candles are closed.</li>
            <li>Max {RULES.maxDaily} trades a day, {RULES.maxOpen} open at once. It aims for {RULES.targetDaily}+ but never lowers the {RULES.minConfidence}% bar to get there.</li>
            <li>{RULES.maxConsecLosses} losses in a row stops trading until 00:00 UTC the next day.</li>
          </ul>
        </section>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ app */

export default function App() {
  return <ErrorBoundary><Shell /></ErrorBoundary>;
}

function Shell() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [view, setView] = useState<View>("bot");
  const [base, setBase] = useState(() => ({
    mode: ls.get<Mode>("mode", "paper"), tfs: ls.get<TfId[]>("tfs", ["5", "15"]), leverage: ls.get("lev", 3), universe: ls.get("universe", 20),
    compound: ls.get("compound", true), fixedBase: ls.get("fixedBase", 1000), paperStart: ls.get("paperStart", 1000),
  }));
  const [installHelp, setInstallHelp] = useState(false);
  const inst = useInstall();

  const load = useCallback(async () => {
    try { setMe(await api<Me>("/me")); } catch (e) { setMe(e instanceof ApiError && e.status === 401 ? null : null); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const cfg: Config = useMemo(() => ({ ...base, env: me?.env ?? "demo", hasKeys: !!me?.hasKeys }), [base, me?.env, me?.hasKeys]);
  const setCfg = (c: Config) => {
    const { env: _e, hasKeys: _h, ...b } = c; // eslint-disable-line @typescript-eslint/no-unused-vars
    setBase(b);
    ls.set("mode", b.mode); ls.set("tfs", b.tfs); ls.set("lev", b.leverage); ls.set("universe", b.universe);
    ls.set("compound", b.compound); ls.set("fixedBase", b.fixedBase); ls.set("paperStart", b.paperStart);
  };
  const signOut = async () => { bot.stop(); await api("/auth/logout", "POST").catch(() => {}); setMe(null); };

  if (me === undefined) return <div className="auth"><p className="muted">Loading…</p></div>;
  if (me === null) return <AuthScreen onDone={() => void load()} />;

  const tabs: [View, string][] = [["bot", "Bot"], ["trades", "Trades"], ["test", "Backtest"], ["settings", "Settings"]];
  return (
    <div className="app">
      <header className="top">
        <div className="brand"><Logo /> Scalper</div>
        {!inst.installed && <button className="btn" onClick={async () => { if (!(await inst.install())) setInstallHelp(true); }}>Install app</button>}
      </header>
      <nav className="nav" aria-label="Sections">
        {tabs.map(([v, l]) => <button key={v} aria-current={view === v ? "page" : undefined} onClick={() => setView(v)}>{l}</button>)}
      </nav>
      <main>
        {view === "bot" && <BotView cfg={cfg} setCfg={setCfg} go={setView} />}
        {view === "trades" && <TradesView cfg={cfg} />}
        {view === "test" && <TestView cfg={cfg} />}
        {view === "settings" && <SettingsView me={me} cfg={cfg} setCfg={setCfg} refresh={() => void load()} signOut={() => void signOut()} />}
      </main>
      {installHelp && (
        <Modal onClose={() => setInstallHelp(false)}>
          <h2>Install Scalper on this device</h2>
          {inst.ios ? (
            <ol><li>Tap the Share button in Safari.</li><li>Choose Add to Home Screen.</li><li>Tap Add.</li></ol>
          ) : (
            <ol><li>Open your browser menu (the three dots or the address bar icon).</li><li>Choose Install app, or Add to Home screen.</li><li>If you don't see it, open this page in Chrome, Edge or Safari.</li></ol>
          )}
          <button className="btn primary" onClick={() => setInstallHelp(false)}>Got it</button>
        </Modal>
      )}
    </div>
  );
}
