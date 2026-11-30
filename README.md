[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/satriax30-commits/makefun-solana-sprint/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/satriax30-commits/makefun-solana-sprint/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Whale-Print Scalp

A paper-trading bot for the **$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot**
bounty (`u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7`), harness
`pumpfun-replay/v2` (`agent-fun/replay/v2`). It trades 10 SOL of paper money
on a 6-hour replay of Solana memecoin data. Places go by net PnL in SOL.

## Strategy

Follow one big buyer, not the crowd average. A single large buy print — one
wallet spending at least 0.3 SOL in one trade — is the entry trigger. The bot
buys only in the short window right after such a print, once the price has
retraced back to the print price (at most 3% above it), held there (never
more than 3% below it), and bounced at least 3% off the retrace low, with
the tape still agreeing (at least 3 of the last 4 trades are buys). One
small fixed stake per coin (0.15 SOL), never pyramided, never averaged
down. Exits are fast: take-profit +20%, stop loss −7%, a trailing
give-back once +12% is reached, a fade exit when the last five trades are
all sells and the trade is not in profit, or a 600-slot time limit —
whichever comes first.

This is deliberately different from a mean-reversion bot (which buys dips
below VWAP) and from the kit's momentum pilot (window net inflow,
acceleration, distinct buyers, pyramiding, probe trades). Here the edge, if
any, is the print itself plus tight exits; breadth — many coins, small stakes
— is what keeps one bad coin from deciding the run.

## Determinism

Pure function of the batches the harness sends: integer (`bigint`) math
only, no clock, no randomness, no I/O. The two graded executions produce
byte-identical action logs. The `hello` message carries the run seed and
caps; each `batch` carries its `slot`, events and fills; the `orders`
decided on one batch fill two slots later.

## Run

```sh
node main.ts
```

Node 22.18+ runs the TypeScript as-is (the grader runs Node 22.23.4). No
dependencies to install; the SDK shim is vendored byte-identical at
`vendor/makefun-bot.ts`.

## Grade locally

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --stress
```

## Files

- `main.ts` — entrypoint: wires the strategy into the harness shim.
- `strategy.ts` — the Whale-Print Scalp strategy (all trading logic).
- `vendor/makefun-bot.ts` — the kit's SDK shim, byte-identical copy.
- `LICENSE` — MIT.
- `.makefun/owner.json` — claim file naming the entry wallet.
