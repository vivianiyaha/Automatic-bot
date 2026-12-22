/**
 * Single Netlify Function (served at /api/*): auth, encrypted Bybit key storage, order guard rails,
 * diagnostics and a signed Bybit proxy. All trading rules are enforced HERE as well as in the browser,
 * so a second tab or a tampered client cannot bypass the loss lock, daily cap or position limits.
 */
import { neon } from "@neondatabase/serverless";
import * as crypto from "node:crypto";
import { RULES, SYMBOL_RE } from "../../src/engine";

/* ----------------------------------------------------------------- plumbing */

class HttpError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

let _sql: ReturnType<typeof neon> | null = null;
const dbUrl = () => process.env.DATABASE_URL || process.env.NETLIFY_DATABASE_URL;
const db = () => {
  if (_sql) return _sql;
  const url = dbUrl();
  if (!url) throw new HttpError(500, "Server is missing DATABASE_URL (your Neon connection string).");
  return (_sql = neon(url));
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const q = (strings: TemplateStringsArray, ...vals: unknown[]) => (db() as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<Row[]>)(strings, ...vals);

let schemaReady: Promise<void> | null = null;
function ensureSchema() {
  schemaReady ??= (async () => {
    await q`CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw_hash TEXT NOT NULL,
      fails INT NOT NULL DEFAULT 0, locked_until TIMESTAMPTZ,
      key_enc TEXT, secret_enc TEXT, env TEXT NOT NULL DEFAULT 'demo',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
    await q`CREATE TABLE IF NOT EXISTS trades (
      id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mode TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL, tf TEXT, qty NUMERIC NOT NULL,
      entry NUMERIC NOT NULL, sl NUMERIC NOT NULL, tp NUMERIC NOT NULL, risk_usd NUMERIC NOT NULL, score INT,
      status TEXT NOT NULL DEFAULT 'open', opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      closed_at TIMESTAMPTZ, pnl NUMERIC, reason TEXT)`;
    // migrations from earlier versions: testnet -> demo, confidence column, one open position per symbol
    await q`ALTER TABLE trades ADD COLUMN IF NOT EXISTS conf INT`;
    await q`ALTER TABLE users ALTER COLUMN env SET DEFAULT 'demo'`;
    await q`UPDATE users SET env='demo' WHERE env='testnet'`;
    await q`UPDATE trades SET mode='demo' WHERE mode='testnet'`;
    await q`CREATE INDEX IF NOT EXISTS trades_user_mode ON trades (user_id, mode, status)`;
    try { await q`CREATE UNIQUE INDEX IF NOT EXISTS trades_one_open ON trades (user_id, mode, symbol) WHERE status='open'`; }
    catch (e) { console.error("could not create trades_one_open index (duplicate open rows?)", (e as Error).message); }
  })().catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

/* ----------------------------------------------------------------- crypto */

const secret = () => {
  const s = process.env.APP_SECRET;
  if (!s || s.length < 32) throw new HttpError(500, "Server is missing APP_SECRET (needs 32+ characters).");
  return s;
};
const subkey = (label: string) => Buffer.from(crypto.hkdfSync("sha256", secret(), "scalper-pwa", label, 32));
const scrypt = (pw: string, salt: Buffer) => new Promise<Buffer>((res, rej) => crypto.scrypt(pw, salt, 64, (e, k) => (e ? rej(e) : res(k))));

async function hashPw(pw: string) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString("base64")}:${(await scrypt(pw, salt)).toString("base64")}`;
}
async function checkPw(pw: string, stored: string) {
  const [s, k] = stored.split(":");
  const d = await scrypt(pw, Buffer.from(s, "base64"));
  const kb = Buffer.from(k, "base64");
  return d.length === kb.length && crypto.timingSafeEqual(d, kb);
}
let dummyHash: Promise<string> | null = null; // keeps unknown-email logins as slow as real ones
const safeEq = (a: string, b: string) => {
  const x = crypto.createHash("sha256").update(a).digest(), y = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(x, y);
};
const b64u = (v: string | Buffer) => Buffer.from(v).toString("base64url");
function signToken(uid: number) {
  const head = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64u(JSON.stringify({ uid, exp: Math.floor(Date.now() / 1000) + 7 * 86400 }));
  return `${head}.${body}.${crypto.createHmac("sha256", subkey("jwt")).update(`${head}.${body}`).digest("base64url")}`;
}
function verifyToken(tok: string): number | null {
  const p = tok.split(".");
  if (p.length !== 3) return null;
  const want = crypto.createHmac("sha256", subkey("jwt")).update(`${p[0]}.${p[1]}`).digest();
  const got = Buffer.from(p[2], "base64url");
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const body = JSON.parse(Buffer.from(p[1], "base64url").toString());
    return body.exp > Date.now() / 1000 ? Number(body.uid) : null;
  } catch { return null; }
}
function encrypt(text: string) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", subkey("enc"), iv);
  const ct = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}
function decrypt(s: string) {
  const b = Buffer.from(s, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", subkey("enc"), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
}

/* ----------------------------------------------------------------- Bybit */

type Env = "demo" | "live";
interface Creds { key: string; secret: string; env: Env }
const liveBase = () => process.env.BYBIT_BASE_URL || "https://api.bybit.com";
const baseUrl = (env: Env) => (env === "live" ? liveBase() : process.env.BYBIT_DEMO_URL || "https://api-demo.bybit.com");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Plain-language explanations for the Bybit errors people actually hit. The raw code is always appended. */
const BYBIT_HELP: Record<number, string> = {
  10002: "The server clock is out of sync with Bybit. Try again.",
  10003: "Bybit rejected the API key. Demo keys must be created while in Demo Trading mode on bybit.com and used with Demo; live keys go with Live.",
  10004: "Bybit rejected the signature. Copy the API secret again without spaces.",
  10005: "This API key has no permission for that. Enable Contract: Orders and Positions on the key.",
  10006: "Bybit is rate limiting requests. The bot will retry shortly.",
  10010: "This API key is limited to specific IP addresses. Netlify has no fixed IP, so create the key without an IP restriction.",
  10024: "Bybit does not allow trading from this server's region.",
  10027: "Bybit does not allow trading from this server's region.",
  110007: "Not enough balance for this order.",
  110017: "Nothing to close on this symbol.",
  110043: "Leverage unchanged.",
  110072: "Duplicate order id.",
};

async function bybit(c: Creds, method: "GET" | "POST", path: string, params: Record<string, unknown> = {}): Promise<Row> {
  const ts = Date.now().toString(), rw = "5000";
  let url = baseUrl(c.env) + path;
  let body: string | undefined, payload: string;
  if (method === "GET") {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
    payload = qs;
    if (qs) url += `?${qs}`;
  } else { body = payload = JSON.stringify(params); }
  const sign = crypto.createHmac("sha256", c.secret).update(ts + c.key + rw + payload).digest("hex");
  let r: Response;
  try {
    r = await fetch(url, {
      method, body, signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json", "X-BAPI-API-KEY": c.key, "X-BAPI-TIMESTAMP": ts, "X-BAPI-RECV-WINDOW": rw, "X-BAPI-SIGN": sign },
    });
  } catch { throw new HttpError(504, "Could not reach Bybit from the server (timeout). Try again in a moment."); }
  const text = await r.text();
  let j: Row;
  try { j = JSON.parse(text); } catch {
    throw new HttpError(502, `Bybit did not answer with JSON (HTTP ${r.status}). A 403 usually means Bybit blocks this server's region: change the Netlify Functions region or set BYBIT_BASE_URL / BYBIT_DEMO_URL.`);
  }
  if (j.retCode !== 0) throw new HttpError(502, `${BYBIT_HELP[j.retCode as number] ?? "Bybit returned an error."} [${j.retCode}: ${j.retMsg}]`);
  return j.result ?? {};
}

/** Public market data. Prices always come from the live exchange (demo trading mirrors live prices). */
async function publicGet(path: string, params: Record<string, string>, base = liveBase()) {
  let r: Response;
  try { r = await fetch(`${base}${path}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(8000) }); }
  catch { throw new HttpError(504, "Could not reach Bybit market data from the server."); }
  const j = await r.json().catch(() => null);
  if (!j || j.retCode !== 0) throw new HttpError(502, `Bybit market data error: ${j?.retMsg ?? `HTTP ${r.status}`}`);
  return j.result as Row;
}
async function lastPrice(c: Creds, symbol: string): Promise<number | null> {
  for (const base of [liveBase(), baseUrl(c.env)]) {
    try {
      const p = Number((await publicGet("/v5/market/tickers", { category: "linear", symbol }, base)).list?.[0]?.lastPrice);
      if (p > 0) return p;
    } catch { /* try the next host */ }
  }
  return null;
}

async function wallet(c: Creds) {
  try {
    const r = await bybit(c, "GET", "/v5/account/wallet-balance", { accountType: "UNIFIED" });
    const a = r.list?.[0];
    return { equity: Number(a?.totalEquity || 0), available: Number(a?.totalAvailableBalance || 0) };
  } catch (e) {
    if (/\[100(03|04|05|10)\b/.test((e as Error).message)) throw e; // key / signature / permission / IP problems: do not mask them
  }
  // classic (non-unified) account
  const r = await bybit(c, "GET", "/v5/account/wallet-balance", { accountType: "CONTRACT", coin: "USDT" });
  const coin = r.list?.[0]?.coin?.[0];
  return { equity: Number(coin?.equity || 0), available: Number(coin?.availableToWithdraw || 0) };
}

async function position(c: Creds, symbol: string) {
  const r = await bybit(c, "GET", "/v5/position/list", { category: "linear", symbol });
  const p = (r.list || []).find((x: Row) => Number(x.size) > 0);
  return p ? { size: Number(p.size), side: String(p.side), avgPrice: Number(p.avgPrice) } : null;
}

/* ----------------------------------------------------------------- state */

const T = (r: Row) => ({
  id: Number(r.id), mode: r.mode as string, symbol: r.symbol as string, side: r.side as "Buy" | "Sell", tf: r.tf as string,
  qty: Number(r.qty), entry: Number(r.entry), sl: Number(r.sl), tp: Number(r.tp), riskUsd: Number(r.risk_usd),
  conf: r.conf == null ? null : Number(r.conf), status: r.status as string,
  openedAt: new Date(r.opened_at).toISOString(), closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
  pnl: r.pnl == null ? null : Number(r.pnl), reason: (r.reason as string) ?? null,
});
type Trade = ReturnType<typeof T>;

const utcDayStart = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate())); };

async function dayState(uid: number, mode: string) {
  const start = utcDayStart();
  const iso = start.toISOString();
  const [{ n }] = await q`SELECT count(*)::int AS n FROM trades WHERE user_id=${uid} AND mode=${mode} AND opened_at >= ${iso}::timestamptz`;
  const closed = await q`SELECT pnl FROM trades WHERE user_id=${uid} AND mode=${mode} AND status='closed' AND closed_at >= ${iso}::timestamptz ORDER BY closed_at DESC, id DESC`;
  let consec = 0;
  for (const r of closed) { if (Number(r.pnl) < 0) consec++; else break; }
  const open = (await q`SELECT * FROM trades WHERE user_id=${uid} AND mode=${mode} AND status='open' ORDER BY id`).map(T);
  const [tot] = await q`SELECT coalesce(sum(pnl),0)::float AS total, count(*)::int AS n, (count(*) FILTER (WHERE pnl > 0))::int AS w FROM trades WHERE user_id=${uid} AND mode=${mode} AND status='closed'`;
  const locked = consec >= RULES.maxConsecLosses;
  return {
    mode, tradesToday: Number(n), consecLosses: consec, locked,
    lockedUntil: locked ? new Date(start.getTime() + 86400000).toISOString() : null, open,
    pnlToday: closed.reduce((s, r) => s + Number(r.pnl), 0),
    totalPnl: Number(tot.total), closedCount: Number(tot.n), wins: Number(tot.w),
  };
}

/* ----------------------------------------------------------------- users */

interface User { id: number; email: string; key_enc: string | null; secret_enc: string | null; env: Env }
const creds = (u: User): Creds => {
  if (!u.key_enc || !u.secret_enc) throw new HttpError(400, "Add your Bybit API key first (Settings).");
  return { key: decrypt(u.key_enc), secret: decrypt(u.secret_enc), env: u.env };
};
const modeKey = (u: User, mode: unknown) => (mode === "paper" ? "paper" : u.env);

function cookie(req: Request, tok: string, maxAge: number) {
  return `sb=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${req.url.startsWith("https") ? "; Secure" : ""}`;
}
async function currentUser(req: Request): Promise<User> {
  const m = /(?:^|;\s*)sb=([^;]+)/.exec(req.headers.get("cookie") || "");
  const uid = m ? verifyToken(m[1]) : null;
  if (!uid) throw new HttpError(401, "Please sign in");
  const [u] = await q`SELECT id,email,key_enc,secret_enc,env FROM users WHERE id=${uid}`;
  if (!u) throw new HttpError(401, "Please sign in");
  return u as User;
}

/* ----------------------------------------------------------------- trade logic */

/** Realised PnL from the executions of a round trip (used when closed-pnl is not available, e.g. on Demo). */
async function pnlFromExecutions(c: Creds, t: Trade, since: number): Promise<number | null> {
  try {
    const r = await bybit(c, "GET", "/v5/execution/list", { category: "linear", symbol: t.symbol, startTime: since, limit: 100 });
    let buy = 0, sell = 0, bq = 0, sq = 0, fees = 0;
    for (const x of (r.list || []).filter((e: Row) => e.execType === "Trade" && Number(e.execTime) >= since)) {
      const qty = Number(x.execQty), v = qty * Number(x.execPrice);
      if (x.side === "Buy") { buy += v; bq += qty; } else { sell += v; sq += qty; }
      fees += Number(x.execFee);
    }
    if (bq < t.qty * 0.99 || sq < t.qty * 0.99) return null; // both legs not booked yet
    return sell - buy - fees;
  } catch { return null; }
}

async function settle(c: Creds, t: Trade, reason: string) {
  const since = new Date(t.openedAt).getTime() - 10000;
  let pnl: number | null = null;
  try {
    const r = await bybit(c, "GET", "/v5/position/closed-pnl", { category: "linear", symbol: t.symbol, startTime: since, limit: 50 });
    const rows = (r.list || []).filter((x: Row) => Number(x.createdTime) >= since);
    if (rows.length) pnl = rows.reduce((s: number, x: Row) => s + Number(x.closedPnl), 0);
  } catch { /* fall back to executions */ }
  if (pnl === null) pnl = await pnlFromExecutions(c, t, since);
  if (pnl === null) {
    if (Date.now() - new Date(t.openedAt).getTime() < 60 * 60000) return false; // exchange has not booked it yet; the next sync retries
    pnl = 0; reason = "unverified"; // flat for an hour with no record: free the slot rather than block trading
  }
  await q`UPDATE trades SET status='closed', closed_at=now(), pnl=${pnl}, reason=${reason} WHERE id=${t.id}`;
  return true;
}

async function openTrade(u: User, b: Row) {
  const mode = modeKey(u, b.mode);
  const symbol = String(b.symbol || "");
  const side = b.side === "Sell" ? "Sell" : b.side === "Buy" ? "Buy" : null;
  if (!SYMBOL_RE.test(symbol) || !side) throw new HttpError(400, "Only USDT perpetual pairs can be traded");
  const qty = Number(b.qty), entry = Number(b.entry), sl = Number(b.sl), tp = Number(b.tp);
  const lev = Math.min(RULES.maxLeverage, Math.max(1, Math.floor(Number(b.leverage) || 1)));
  if (![qty, entry, sl, tp].every((x) => Number.isFinite(x) && x > 0)) throw new HttpError(400, "Invalid order values");
  if (side === "Buy" ? !(sl < entry && entry < tp) : !(tp < entry && entry < sl)) throw new HttpError(400, "Stop loss / take profit are on the wrong side of entry");
  const slPct = Math.abs(entry - sl) / entry;
  if (slPct < 0.001 || slPct > 0.1) throw new HttpError(400, "Stop distance is outside the allowed range");
  const conf = b.conf == null ? null : Math.round(Number(b.conf));
  if (conf != null && conf < RULES.minConfidence) throw new HttpError(400, `Confidence ${conf}% is below the ${RULES.minConfidence}% minimum`);

  const guard = async () => {
    const st = await dayState(u.id, mode);
    if (st.locked) throw new HttpError(423, `${RULES.maxConsecLosses} losses in a row. Trading is paused until ${st.lockedUntil}.`);
    if (st.tradesToday >= RULES.maxDaily) throw new HttpError(429, `Daily limit of ${RULES.maxDaily} trades reached`);
    if (st.open.some((o) => o.symbol === symbol)) throw new HttpError(409, `${symbol} already has an open position`);
    if (st.open.length >= RULES.maxOpen) throw new HttpError(409, `Already ${RULES.maxOpen} positions open`);
  };
  await guard();

  const c = mode === "paper" ? null : creds(u);
  const equity = c ? (await wallet(c)).equity : Number(b.equity);
  if (!(equity >= RULES.minDeposit)) throw new HttpError(400, `Minimum balance is $${RULES.minDeposit}`);
  let ref = entry;
  if (c) {
    const p = await lastPrice(c, symbol);
    if (p) {
      if (Math.abs(p - entry) / entry > 0.02) throw new HttpError(409, "Price moved too far from the signal. Skipped.");
      ref = p;
    }
  }
  if (qty * ref > equity * RULES.stakePct * lev * 1.05) throw new HttpError(400, "Order is larger than the 5% stake rule");

  // 1) reserve the slot atomically (count limits live inside the INSERT; the unique index stops same-symbol races)
  const iso = utcDayStart().toISOString();
  const risk = qty * Math.abs(entry - sl);
  let reserved: Row[];
  try {
    reserved = await q`INSERT INTO trades (user_id,mode,symbol,side,tf,qty,entry,sl,tp,risk_usd,conf)
      SELECT ${u.id}::int, ${mode}::text, ${symbol}::text, ${side}::text, ${String(b.tf ?? "")}::text, ${qty}::numeric, ${entry}::numeric, ${sl}::numeric, ${tp}::numeric, ${risk}::numeric, ${conf}::int
      WHERE (SELECT count(*) FROM trades WHERE user_id=${u.id}::int AND mode=${mode}::text AND status='open') < ${RULES.maxOpen}::int
        AND (SELECT count(*) FROM trades WHERE user_id=${u.id}::int AND mode=${mode}::text AND opened_at >= ${iso}::timestamptz) < ${RULES.maxDaily}::int
      RETURNING *`;
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw new HttpError(409, `${symbol} already has an open position`);
    throw e;
  }
  if (!reserved.length) { await guard(); throw new HttpError(409, "Trade limits reached"); }
  const row = reserved[0];

  // 2) place it on the exchange; if that fails, release the slot
  let fill = entry;
  if (c) {
    try {
      try { await bybit(c, "POST", "/v5/position/set-leverage", { category: "linear", symbol, buyLeverage: String(lev), sellLeverage: String(lev) }); }
      catch (e) { if (!/110043/.test((e as Error).message)) throw e; }
      await bybit(c, "POST", "/v5/order/create", {
        category: "linear", symbol, side, orderType: "Market", qty: String(qty), positionIdx: 0,
        takeProfit: String(tp), stopLoss: String(sl), tpslMode: "Full", tpTriggerBy: "LastPrice", slTriggerBy: "LastPrice",
        orderLinkId: `sb${row.id}-${Date.now().toString(36)}`,
      });
    } catch (e) {
      await q`DELETE FROM trades WHERE id=${row.id}`;
      throw e;
    }
    await sleep(700);
    const pos = await position(c, symbol).catch(() => null);
    if (pos && pos.avgPrice > 0) fill = pos.avgPrice;
  }
  const [done] = await q`UPDATE trades SET entry=${fill}, risk_usd=${qty * Math.abs(fill - sl)} WHERE id=${row.id} RETURNING *`;
  return T(done);
}

async function ownTrade(u: User, id: unknown) {
  const [r] = await q`SELECT * FROM trades WHERE id=${Number(id)} AND user_id=${u.id}`;
  if (!r) throw new HttpError(404, "Trade not found");
  return T(r);
}

async function closeTrade(u: User, b: Row) {
  const t = await ownTrade(u, b.id);
  if (t.status !== "open") return t;
  const reason = String(b.reason || "manual").slice(0, 20);
  if (t.mode === "paper") {
    const exit = Number(b.price);
    if (!(exit > 0)) throw new HttpError(400, "Missing exit price");
    const dir = t.side === "Buy" ? 1 : -1;
    const pnl = dir * (exit - t.entry) * t.qty - (t.entry + exit) * t.qty * 0.00055; // taker fee both sides
    await q`UPDATE trades SET status='closed', closed_at=now(), pnl=${pnl}, reason=${reason} WHERE id=${t.id}`;
  } else {
    const c = creds(u);
    const pos = await position(c, t.symbol);
    if (pos) {
      await bybit(c, "POST", "/v5/order/create", {
        category: "linear", symbol: t.symbol, side: pos.side === "Buy" ? "Sell" : "Buy", orderType: "Market", qty: String(pos.size), reduceOnly: true, positionIdx: 0,
      });
      await sleep(1200);
    }
    await settle(c, t, reason);
  }
  return ownTrade(u, t.id);
}

async function syncTrades(u: User, mode: string) {
  if (mode !== "paper") {
    const st = await dayState(u.id, mode);
    if (st.open.length) {
      const c = creds(u);
      for (const t of st.open) {
        const pos = await position(c, t.symbol).catch(() => undefined);
        if (pos === null) await settle(c, t, "exchange");
      }
    }
  }
  return dayState(u.id, mode);
}

/** Step-by-step connection check, so a broken setup says exactly which link is broken. */
async function diagnose(u: User) {
  const steps: { name: string; ok: boolean; detail: string }[] = [];
  const run = async (name: string, fn: () => Promise<string>) => {
    try { steps.push({ name, ok: true, detail: await fn() }); } catch (e) { steps.push({ name, ok: false, detail: (e as Error).message }); }
  };
  if (!u.key_enc) return [{ name: "Bybit keys", ok: false, detail: "No API keys saved yet. Add them below." }];
  const c = creds(u);
  await run(`Bybit ${c.env === "demo" ? "Demo" : "live"} account`, async () => `Balance $${(await wallet(c)).equity.toFixed(2)}`);
  await run("Positions access", async () => { await position(c, "BTCUSDT"); return "OK"; });
  await run("Market prices from the server", async () => { const p = await lastPrice(c, "BTCUSDT"); if (!p) throw new Error("Could not read BTCUSDT price"); return `BTCUSDT ${p}`; });
  await run("Key permissions", async () => {
    const r = await bybit(c, "GET", "/v5/user/query-api");
    if (Number(r.readOnly) === 1) throw new Error("This key is read-only. Create a key with Contract: Orders and Positions permission.");
    const perms = JSON.stringify(r.permissions?.ContractTrade ?? []);
    if (r.permissions && !/Order/.test(perms)) throw new Error("This key cannot place contract orders. Enable Contract: Orders and Positions.");
    const ips = String(r.ips ?? "");
    if (ips && ips !== "*") throw new Error("This key is restricted to certain IPs. Netlify has no fixed IP; create the key without a restriction.");
    return "Trading allowed";
  });
  return steps;
}

/* ----------------------------------------------------------------- routes */

const emailOk = (e: string) => /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/.test(e);

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/(?:\.netlify\/functions\/)?api/, "") || "/";
  const method = req.method;

  if (method === "GET" && path === "/health") {
    let dbOk = false;
    try { await ensureSchema(); dbOk = true; } catch { /* reported below */ }
    const s = process.env.APP_SECRET;
    return json({ ok: dbOk && !!s && s.length >= 32, database: dbOk, databaseConfigured: !!dbUrl(), secretSet: !!s && s.length >= 32, region: process.env.AWS_REGION ?? null });
  }
  if (method !== "GET" && req.headers.get("x-sb") !== "1") throw new HttpError(403, "Bad request origin");
  let body: Row = {};
  if (method !== "GET") {
    const raw = await req.text();
    if (raw.length > 20000) throw new HttpError(413, "Request too large");
    try { body = raw ? JSON.parse(raw) : {}; } catch { throw new HttpError(400, "Invalid JSON"); }
  }
  await ensureSchema();

  // public market data passthrough (fallback if the browser cannot reach Bybit directly)
  if (method === "GET" && path.startsWith("/market/")) {
    const name = path.slice(8).replace(/[^a-z-]/gi, "");
    if (!["kline", "tickers", "instruments-info"].includes(name)) throw new HttpError(404, "Not found");
    const params = Object.fromEntries(url.searchParams);
    delete params.env;
    return json(await publicGet(`/v5/market/${name}`, params));
  }

  // ---- auth
  if (method === "GET" && path === "/auth/config") return json({ inviteRequired: !!process.env.INVITE_CODE });
  if (method === "POST" && path === "/auth/register") {
    const invite = process.env.INVITE_CODE;
    if (invite && !safeEq(String(body.invite || ""), invite)) throw new HttpError(403, "Invalid invite code");
    const email = String(body.email || "").trim().toLowerCase(), pw = String(body.password || "");
    if (!emailOk(email)) throw new HttpError(400, "Enter a valid email address");
    if (pw.length < 8 || pw.length > 200) throw new HttpError(400, "Password must be at least 8 characters");
    const exists = await q`SELECT 1 FROM users WHERE email=${email}`;
    if (exists.length) throw new HttpError(409, "That email already has an account. Sign in instead.");
    const [u] = await q`INSERT INTO users (email,pw_hash) VALUES (${email},${await hashPw(pw)}) RETURNING id`;
    return json({ ok: true }, 200, { "set-cookie": cookie(req, signToken(u.id), 7 * 86400) });
  }
  if (method === "POST" && path === "/auth/login") {
    const email = String(body.email || "").trim().toLowerCase(), pw = String(body.password || "");
    const [u] = await q`SELECT id,pw_hash,fails,locked_until FROM users WHERE email=${email}`;
    if (u?.locked_until && new Date(u.locked_until) > new Date()) throw new HttpError(429, "Too many failed attempts. Try again in 15 minutes.");
    if (!u) { dummyHash ??= hashPw("dummy"); await checkPw(pw, await dummyHash); throw new HttpError(401, "Incorrect email or password"); }
    if (!(await checkPw(pw, u.pw_hash))) {
      const fails = Number(u.fails) + 1;
      if (fails >= 8) await q`UPDATE users SET fails=0, locked_until=now() + interval '15 minutes' WHERE id=${u.id}`;
      else await q`UPDATE users SET fails=${fails} WHERE id=${u.id}`;
      throw new HttpError(401, "Incorrect email or password");
    }
    await q`UPDATE users SET fails=0, locked_until=NULL WHERE id=${u.id}`;
    return json({ ok: true }, 200, { "set-cookie": cookie(req, signToken(u.id), 7 * 86400) });
  }
  if (method === "POST" && path === "/auth/logout") return json({ ok: true }, 200, { "set-cookie": cookie(req, "", 0) });

  // ---- everything below needs a session
  const u = await currentUser(req);

  if (method === "GET" && path === "/me") {
    return json({ email: u.email, hasKeys: !!u.key_enc, env: u.env, keyHint: u.key_enc ? `…${decrypt(u.key_enc).slice(-4)}` : null });
  }
  if (method === "PUT" && path === "/keys") {
    const key = String(body.apiKey || "").trim(), sec = String(body.apiSecret || "").trim();
    const env: Env = body.env === "live" ? "live" : "demo";
    if (key.length < 8 || sec.length < 16) throw new HttpError(400, "Enter both the API key and the API secret");
    const w = await wallet({ key, secret: sec, env }); // proves the keys work before saving
    await q`UPDATE users SET key_enc=${encrypt(key)}, secret_enc=${encrypt(sec)}, env=${env} WHERE id=${u.id}`;
    return json({ ok: true, env, equity: w.equity });
  }
  if (method === "DELETE" && path === "/keys") {
    await q`UPDATE users SET key_enc=NULL, secret_enc=NULL WHERE id=${u.id}`;
    return json({ ok: true });
  }
  if (method === "GET" && path === "/account") return json(await wallet(creds(u)));
  if (method === "POST" && path === "/diagnose") return json(await diagnose(u));
  if (method === "POST" && path === "/demo/funds") {
    const c = creds(u);
    if (c.env !== "demo") throw new HttpError(400, "Demo funds are only available on a Demo account");
    const amount = Math.min(100000, Math.max(100, Math.floor(Number(body.amount) || 10000)));
    await bybit(c, "POST", "/v5/account/demo-apply-money", { adjustType: 0, utaDemoApplyMoney: [{ coin: "USDT", amountStr: String(amount) }] });
    return json({ ok: true, equity: (await wallet(c)).equity });
  }

  if (method === "GET" && path === "/state") return json(await dayState(u.id, modeKey(u, url.searchParams.get("mode"))));
  if (method === "GET" && path === "/trades") {
    const mode = modeKey(u, url.searchParams.get("mode"));
    const rows = await q`SELECT * FROM trades WHERE user_id=${u.id} AND mode=${mode} ORDER BY id DESC LIMIT 200`;
    return json(rows.map(T));
  }
  if (method === "POST" && path === "/trade/open") return json(await openTrade(u, body));
  if (method === "POST" && path === "/trade/close") return json(await closeTrade(u, body));
  if (method === "POST" && path === "/trade/sync") return json(await syncTrades(u, modeKey(u, body.mode)));
  if (method === "POST" && path === "/trade/amend") {
    const t = await ownTrade(u, body.id);
    const sl = Number(body.sl);
    if (t.status !== "open" || !(sl > 0)) throw new HttpError(400, "Cannot amend this trade");
    if (t.mode !== "paper") {
      await bybit(creds(u), "POST", "/v5/position/trading-stop", { category: "linear", symbol: t.symbol, stopLoss: String(sl), slTriggerBy: "LastPrice", tpslMode: "Full", positionIdx: 0 });
    }
    await q`UPDATE trades SET sl=${sl} WHERE id=${t.id}`;
    return json(await ownTrade(u, t.id));
  }
  if (method === "DELETE" && path === "/paper") {
    await q`DELETE FROM trades WHERE user_id=${u.id} AND mode='paper'`;
    return json({ ok: true });
  }
  throw new HttpError(404, "Not found");
}

export default async (req: Request): Promise<Response> => {
  try {
    return await route(req);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error("unhandled", (e as Error).stack || e);
    return json({ error: "Something went wrong on the server. Please try again." }, 500);
  }
};

export const config = { path: "/api/*" };
