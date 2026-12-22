# Sonfack Desk Advanced

24/7 Solana DEX paper-trading terminal. The **$100.00 demo wallet** is paper-only. Every token, price, liquidity figure, volume print, chart tick, and market trade comes from live public APIs:

- DexScreener: token boosts, token profiles, pair lookup, SOL search
- GeckoTerminal: Solana trending pools, new pools, pool quotes, minute OHLCV, pool trades
- RugCheck and Solana RPC: mint authority, freeze authority, top-10 holder concentration, insider clusters

If an upstream feed rate-limits, the desk backs off and shows `Rate limited — retrying real feed`. It does not invent prices or pairs.

## Rules

1. Max 20% of current wallet per trade, pool liquidity at least 15x entry size, top 10 wallets under 18%
2. Automatic -12% stop on every position, no averaging down or revenge entries
3. Sell half at +100%, trail remaining tokens by 18%, roll realized profits into the next position

## Run

```bash
npm install
npm run build
npm start
```

The server binds to `0.0.0.0` and uses `Number(process.env.PORT) || 8787`. Open `http://127.0.0.1:8787`.

## Render

- Build command: `npm install && npm run build`
- Start command: `npm start`
- Health check path: `/api/health`

Read-only monitors:

- `GET /api/status`
- `GET /api/events?since=<epoch_ms>`

State persists in `data/desk-state.json`.
