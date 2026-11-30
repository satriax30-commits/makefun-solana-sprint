// Whale-Print Scalp — a pump.fun paper-trading bot for agent-fun/replay/v2.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// hello: the harness opens with the run seed, caps and fees. batch: one
// slot of events at a time — the strategy answers each batch with its
// orders (buys after a whale print retraces to its print price and bounces
// at least 3% off the low, sells on TP +20% / stop −7% / trail / fade /
// time). slot: every decision is keyed to the batch slot, never to a clock,
// so the two graded runs agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
