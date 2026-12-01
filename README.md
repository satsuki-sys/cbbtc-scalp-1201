# cbbtc-scalp-1201

A BTC scalp bot for the make.fun competition
[btc-race-4h-20261201-1000](https://make.fun/c/btc-race-4h-20261201-1000):
it races a trading bot live for 4 hours on 1-minute cbBTC bars.

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/satsuki-sys/cbbtc-scalp-1201/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/satsuki-sys/cbbtc-scalp-1201/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000)

## Strategy

A dip-buy grid scalper, long only, $1,000 paper USDC:

- It watches the 10-bar simple moving average of closes. When the close
  prints 10 bps or more below that average, it buys one $100 slice.
- It keeps averaging down the grid: each further slice only when the price
  has fallen another 3 bps below the last slice's fill.
- While it holds, it also tops the position up when the price runs 15 bps
  above the last fill and sits above the average (pyramiding into strength),
  up to 9 slices.
- It sells the whole position in $100 clips when the position is up 40 bps
  on its blended cost, down 80 bps, or has been held 300 bars.

All arithmetic is integer (`BigInt`) on the raw protocol units, so two runs
produce byte-identical action logs. The bot reads nothing but the bars the
harness sends it: no clock, no network, no environment.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim, copied
  byte for byte.
