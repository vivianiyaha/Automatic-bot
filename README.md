# Scalper Bot (PWA)

React + TypeScript PWA that scans the busiest Bybit USDT perpetual pairs (BTC, ETH, gold and any other liquid pair) and trades automatically. Netlify hosts the app and one serverless function; Neon (Postgres) stores accounts and trades. Ported from the original Streamlit ICT/SMC signal bot.

## Deploy (about 10 minutes)

1. **Neon**: create a project at neon.tech and copy the connection string (or add the Neon extension to your Netlify site, which sets `NETLIFY_DATABASE_URL`).
2. Push this folder to GitHub, then in Netlify: *Add new site > Import from Git*. Build settings are in `netlify.toml`.
3. In *Site settings > Environment variables* add `DATABASE_URL`, `APP_SECRET` (32+ random characters) and, recommended, `INVITE_CODE`. See `.env.example`.
4. Deploy. Tables are created and migrated automatically on the first request (old `testnet` data becomes `demo`).
5. Open the site, create an account, go to **Settings > Run test**. Every line should say OK. Then tap **Install app**.

Local dev: `npm i`, copy `.env.example` to `.env`, run `npx netlify dev`.

## Bybit Demo (replaces testnet)

Bybit Demo Trading uses your normal bybit.com login with practice funds and live prices. In bybit.com switch to **Demo Trading**, open API Management there, create a key, paste it in Settings with **Demo** selected, then press **Add demo funds**. Demo keys do not work on Live, and live keys do not work on Demo. Create keys with Contract Orders and Positions permission only, no withdrawals, no IP restriction (Netlify has no fixed IP).

## Using it

1. **Paper money** first (no keys). 2. **Backtest** tab: check net result and whether higher confidence really wins more. 3. **Bybit Demo**. 4. Live only if all of that holds up.

## Rules (enforced in the browser and again on the server)

| Rule | Value |
|---|---|
| Pairs | Top 10 / 20 / 40 USDT perpetuals by 24h volume, thin or wide-spread pairs dropped. BTC, ETH, XAUUSDT always included when listed |
| Confidence | A trade needs 75% or more. Server refuses lower |
| Minimum balance | $100 |
| Stake | 5% of balance as margin. Compounding On: current balance. Off: fixed base you set (never more than the real balance) |
| Leverage | 1x to 3x (server clamps to 3) |
| Stop / target | Stop past the recent swing (1 to 2.5 ATR). Target 1.8 x stop. Break-even at +1R. Closed after 15 candles |
| Trades | Max 10 a day, 3 open at once, one per pair. Aims for 4+, never lowers the 75% bar to get there |
| Loss guard | 4 losses in a row stops trading until 00:00 UTC; Start shows a warning |
| Timeframes | 1m, 3m, 5m, 15m, one or several |

Confidence is a weighted checklist (trend, structure, two higher timeframes, ADX trend strength, volume, momentum, trigger candle, BTC direction). It is **not** a statistical win probability. The Backtest tab shows the real win rate at each confidence tier on your data.

## Things you should know

- **Profit is not guaranteed.** The strategy was tested for mechanics and look-ahead on synthetic data only; it was not validated on real Bybit history. Use the Backtest tab. If it shows a loss, do not go live.
- **Fees:** round trip is about 0.11% of position size, so setups where fees exceed 0.25R are skipped. 1m trades are rare.
- **$100 balance:** the 5% x 3x stake is $15 notional, which is too small for BTC and some pairs. The bot skips pairs it cannot size and says what base is needed; cheaper pairs usually work.
- **The app must stay open** to scan, move stops to break-even and apply the time stop. Every order is placed with its stop loss and take profit on Bybit.
- **Region:** Bybit blocks some countries, including the US (Netlify's default function region). On a 403, change the Functions region in Netlify settings or set `BYBIT_BASE_URL` / `BYBIT_DEMO_URL`.
- Day = UTC day. A loss is any closed trade with net PnL below zero. Works with Unified accounts (and classic USDT contract accounts), one-way position mode.
