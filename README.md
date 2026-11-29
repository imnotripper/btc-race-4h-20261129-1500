[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/imnotripper/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/imnotripper/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

# btc-race-4h-20261129-1500 — Core + Sleeve cbBTC Scalp Bot

Entry for the [make.fun bounty](https://make.fun/bounty/btc-race-4h-20261129-1500): a BTC scalp race on 1-minute bars. The bot trades Coinbase Wrapped BTC (cbBTC) against USDC with $1,000 of paper money, ranked by net PnL on the 4-hour race window. It races only if it made money on the published 24-hour dev window, and it meets the guardrail of at least 20 trades with max drawdown ≤ 25%.

## How it works

Two sleeves, one position, long only:

- **Core ($800)** — bought on the first tradable batch and held to the end. The dev window is a slow grind up (+104 bps over 24h) with 1-minute noise (stdev 5.7 bps) and ~zero return autocorrelation, so no 1-minute signal beats the ~15 bps round-trip cost at the $100 minimum size. The core captures the drift; buy-and-hold alone makes +$6.39 on the dev window.
- **Sleeve ($200 max, 2 × $100 slices)** — trades short-term signals. Long when either (a) EMA(4) crosses above EMA(9) **and** the 15-minute return is positive (momentum-filtered trend), exiting on the cross down; or (b) the 60-minute return falls below −45 bps (sharp-drop reversal), exiting when it recovers above +10 bps; or (c) a pace override: if filled trades so far are below (seq+1)/14, entries are allowed on the EMA cross-up even without the momentum filter, keeping trade pace toward the 20-trade guardrail. Sells empty the whole sleeve.

Local backtest of this exact design on the frozen dev window: **net PnL +$2.52, 90 trades, max drawdown 2.3%** (dev gate: PnL > 0; guardrail: ≥ 20 trades, DD ≤ 25%).

## How to run

The grader runs `node /bot/main.ts` (Node 22, TypeScript via type stripping). The bot speaks `agent-fun/bars-replay/v1` over stdin/stdout using the vendored SDK shim in `vendor/` (a byte-identical copy of the kit's `sdk/makefun-bars.ts`). Standard library only, no network, no clock, no randomness — two runs on the same bars produce identical orders.

Grade locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## Files

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bars.ts` — the kit's protocol SDK shim, byte-identical.
- `LICENSE` — MIT.
