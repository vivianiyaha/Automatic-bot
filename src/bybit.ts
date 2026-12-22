/** Browser-side Bybit access: public market data (REST + live WebSocket) and our own /api client. */
import { PRIORITY, SYMBOL_RE, type Candle, type Spec } from "./engine";

// Prices always come from the live exchange. Bybit Demo trading mirrors live prices.
const REST = "https://api.bybit.com";
const WS = "wss://stream.bybit.com/v5/public/linear";

/* ------------------------------------------------------------------ our API */

export class ApiError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}

export async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`/api${path}`, {
      method, credentials: "same-origin",
      headers: { "content-type": "application/json", "x-sb": "1" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch { throw new ApiError(0, "No connection. Check your internet and try again."); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, data.error || `Request failed (${r.status})`);
  return data as T;
}

/* ------------------------------------------------------------------ market data */

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Direct from Bybit first; falls back to our function if the browser cannot reach Bybit directly. */
export async function market(name: string, params: Record<string, string>): Promise<Obj> {
  const qs = new URLSearchParams(params);
  try {
    const r = await fetch(`${REST}/v5/market/${name}?${qs}`);
    const j = await r.json();
    if (j.retCode === 0) return j.result;
    throw new Error(j.retMsg);
  } catch {
    const r = await fetch(`/api/market/${name}?${qs}`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Could not load market data from Bybit");
    return j;
  }
}

/** Run fn over items with at most `n` in flight. */
export async function pool<T>(items: T[], n: number, fn: (x: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  }));
}

export async function fetchKlines(symbol: string, interval: string, total = 300, startAfter?: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let end: number | undefined;
  while (out.length < total) {
    const limit = Math.min(1000, total - out.length);
    const p: Record<string, string> = { category: "linear", symbol, interval, limit: String(limit) };
    if (end) p.end = String(end);
    if (startAfter && !end) p.start = String(startAfter);
    const res = await market("kline", p);
    const list = (res.list || []) as string[][];
    if (!list.length) break;
    const chunk = list.map((k) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })).reverse();
    out.unshift(...chunk);
    end = chunk[0].t - 1;
    if (list.length < limit || startAfter) break;
  }
  return out;
}

export interface Pair { symbol: string; spec: Spec; turnover: number }

/**
 * Every tradable USDT perpetual, ranked by 24h turnover. Thin or wide-spread pairs are dropped because
 * a scalp cannot beat a wide spread. The three priority pairs are included whenever they are listed.
 */
export async function fetchUniverse(topN: number): Promise<Pair[]> {
  const specs = new Map<string, Spec>();
  let cursor = "";
  for (let page = 0; page < 6; page++) {
    const p: Record<string, string> = { category: "linear", limit: "1000" };
    if (cursor) p.cursor = cursor;
    const res = await market("instruments-info", p);
    for (const it of (res.list || []) as Obj[]) {
      const prio = (PRIORITY as readonly string[]).includes(it.symbol);
      if (it.status !== "Trading" || !SYMBOL_RE.test(it.symbol)) continue;
      if (!prio && (it.quoteCoin !== "USDT" || it.contractType !== "LinearPerpetual")) continue;
      specs.set(it.symbol, {
        tick: Number(it.priceFilter.tickSize), qtyStep: Number(it.lotSizeFilter.qtyStep), minQty: Number(it.lotSizeFilter.minOrderQty),
        maxQty: Number(it.lotSizeFilter.maxMktOrderQty || 0), minNotional: Number(it.lotSizeFilter.minNotionalValue || 5),
      });
    }
    cursor = res.nextPageCursor || "";
    if (!cursor) break;
  }
  const tick = await market("tickers", { category: "linear" });
  const all: Pair[] = [];
  for (const x of (tick.list || []) as Obj[]) {
    const spec = specs.get(x.symbol);
    if (!spec) continue;
    const turnover = Number(x.turnover24h), bid = Number(x.bid1Price), ask = Number(x.ask1Price);
    const spread = bid > 0 && ask > 0 ? (ask - bid) / ((ask + bid) / 2) : 1;
    const prio = (PRIORITY as readonly string[]).includes(x.symbol);
    if (!prio && (turnover < 15e6 || spread > 0.0008)) continue;
    if (prio && spread > 0.003) continue;
    all.push({ symbol: x.symbol, spec, turnover });
  }
  all.sort((a, b) => b.turnover - a.turnover);
  const top = all.slice(0, topN);
  for (const p of PRIORITY) {
    const found = all.find((x) => x.symbol === p);
    if (found && !top.includes(found)) top.push(found);
  }
  return top;
}

/* ------------------------------------------------------------------ live feed */

export type FeedStatus = "connecting" | "live" | "down";
interface Handlers {
  kline: (symbol: string, interval: string, c: Candle, confirmed: boolean) => void;
  tick: (symbol: string, price: number) => void;
  status: (s: FeedStatus) => void;
  reconnected: () => void;
}

export class Feed {
  private ws?: WebSocket;
  private closed = false;
  private retry = 0;
  private ping?: number;
  private everOpen = false;
  private lastMsg = Date.now();
  constructor(private topics: string[], private h: Handlers) {}

  connect() {
    this.h.status("connecting");
    const ws = (this.ws = new WebSocket(WS));
    ws.onopen = () => {
      this.retry = 0;
      this.lastMsg = Date.now();
      for (let i = 0; i < this.topics.length; i += 10) ws.send(JSON.stringify({ op: "subscribe", args: this.topics.slice(i, i + 10) }));
      window.clearInterval(this.ping);
      this.ping = window.setInterval(() => {
        if (ws.readyState !== 1) return;
        if (Date.now() - this.lastMsg > 45000) { ws.close(); return; } // silent connection: force a reconnect
        ws.send(JSON.stringify({ op: "ping" }));
      }, 20000);
      this.h.status("live");
      if (this.everOpen) this.h.reconnected(); // candles may have been missed while offline
      this.everOpen = true;
    };
    ws.onmessage = (ev) => {
      this.lastMsg = Date.now();
      let m: Obj;
      try { m = JSON.parse(ev.data); } catch { return; }
      const topic: string | undefined = m.topic;
      if (!topic) return;
      if (topic.startsWith("kline.")) {
        const [, interval, symbol] = topic.split(".");
        for (const k of m.data) this.h.kline(symbol, interval, { t: +k.start, o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: +k.volume }, !!k.confirm);
      } else if (topic.startsWith("tickers.") && m.data?.lastPrice) {
        this.h.tick(m.data.symbol, +m.data.lastPrice);
      }
    };
    ws.onclose = () => {
      window.clearInterval(this.ping);
      if (this.closed) return;
      this.h.status("down");
      window.setTimeout(() => !this.closed && this.connect(), Math.min(15000, 1000 * 2 ** this.retry++));
    };
    ws.onerror = () => ws.close();
  }

  close() {
    this.closed = true;
    window.clearInterval(this.ping);
    this.ws?.close();
  }
}
