// Whale-Print Scalp — a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Concept: follow ONE big buyer, not the crowd average — but do NOT chase
// his print. Most pump.fun coins die quietly, but a single large buy print
// (one wallet spending >= 0.3 SOL in one trade) is a loud, checkable event:
// somebody just paid real money for size. The first version of this bot
// bought right after the print while the price was still near it — and lost
// badly on the dev window (-1.24 SOL, 27% win rate): a print is usually the
// top of the pump, and the price bleeds straight after it. So this version
// waits for the pullback instead: it buys only AFTER the price has retraced
// back to the print price, held there (never more than 3% below it), and
// bounced at least 3% off the retrace low, with the tape still agreeing
// (mostly buys). The print price becomes the support level to test, not the
// price to chase.
//
// That is what makes it different from the sibling "VWAP Rebound" bot (which
// buys 20% BELOW VWAP after a bounce off the low) and from the kit's
// momentum pilot (which pyramids into strength on window net inflow,
// acceleration and distinct-buyer counts, and runs guardrail probe trades).
// This bot takes ONE small fixed stake per coin, never pyramids, never
// probes, and exits fast: a small take-profit, a tight stop, a trailing
// give-back, or a short time limit — whichever comes first. The edge, if any,
// is the print as a tested support level plus tight exits; the breadth (many
// coins, small stakes) is what keeps one bad coin from deciding the run.
//
// Everything here is a pure function of the batches the harness sends: no
// clock, no randomness, no I/O, integer (bigint) math only, so the two
// graded executions produce byte-identical action logs. The hello message
// carries the run seed and caps; each batch carries the slot, the events and
// the fills; the orders decided on one batch fill two slots later.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type BuyInput,
  type Curve,
  type Pubkey,
  type SellInput,
} from './vendor/makefun-bot.ts';

// --------------------------------------------------------------------------- tuning
export interface StrategyParams {
  /** A single buy trade of at least this (lamports) counts as a whale print. */
  printMinLamports: bigint;
  /** A print only counts while it is at most this many slots old. */
  printFreshSlots: number;
  /** Entry needs the price at most this far above the print price (bps): the retrace. */
  maxRiseFromPrintBps: number;
  /** Entry needs the price never to have fallen more than this far below the print price (bps): support held. */
  supportBelowBps: number;
  /** Entry needs the price at least this far above the low since the print (bps): the bounce. */
  bounceFromLowBps: number;
  /** Entry needs at least this many trades since the print. */
  minTradesSincePrint: number;
  /** Of the last this many trades, at least this many must be buys. */
  flowTrades: number;
  minFlowBuys: number;
  /** Entry needs at least this much SOL traded in the lookback window. */
  minVolumeLamports: bigint;
  /** Entry needs at least this many trades in the lookback window. */
  minWindowTrades: number;
  /** Lookback window for volume / trade counts, in slots. */
  windowSlots: number;
  /** Slots since CreateEvent before an entry is allowed (fresh curves dump). */
  minAgeSlots: number;
  /** Entry needs real SOL in the curve between these bounds. */
  minRqSolLamports: bigint;
  maxRqSolLamports: bigint;
  /** The single buy of a position (lamports). */
  stakeLamports: bigint;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Stop loss: sell when the liquidation value falls to this share of cost (percent). */
  stopLossPct: bigint;
  /** Take profit: sell when the liquidation value reaches this share of cost (percent). */
  takeProfitPct: bigint;
  /** Trailing exit arms once the value reaches this share of cost (percent). */
  trailArmPct: bigint;
  /** ... and fires when the value falls back to this share of the peak (percent). */
  trailGivebackPct: bigint;
  /** Exit a position held longer than this (slots). */
  maxHoldSlots: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Buys tolerate this much adverse price move between decision and fill (bps). */
  buySlippageBps: number;
  /** Sells tolerate this much adverse price move between decision and fill (bps). */
  sellSlippageBps: number;
  /** Most new entries decided on one batch. */
  maxEntriesPerBatch: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  printMinLamports: 300_000_000n, // one buy of >= 0.3 SOL (0.2 SOL prints refresh the reference too often and kill the signal)
  printFreshSlots: 90,
  maxRiseFromPrintBps: 300, // price at most 3% above the print price: retraced to it
  supportBelowBps: 300, // never more than 3% below the print price since the print
  bounceFromLowBps: 300, // price at least 3% above the low since the print: a real bounce
  minTradesSincePrint: 6,
  flowTrades: 4,
  minFlowBuys: 3,
  minVolumeLamports: LAMPORTS_PER_SOL, // 1 SOL in the window: skip thin coins
  minWindowTrades: 8,
  windowSlots: 300,
  minAgeSlots: 20,
  minRqSolLamports: LAMPORTS_PER_SOL / 2n,
  maxRqSolLamports: 40n * LAMPORTS_PER_SOL,
  stakeLamports: (LAMPORTS_PER_SOL * 15n) / 100n, // 0.15 SOL per coin: amortises the fixed tx fee
  maxEntries: 2,
  stopLossPct: 93n, // -7%
  takeProfitPct: 120n, // +20%: let the bounce run, the stop pays for it
  trailArmPct: 112n,
  trailGivebackPct: 96n,
  maxHoldSlots: 600,
  cooldownSlots: 200,
  buySlippageBps: 500,
  sellSlippageBps: 5000,
  maxEntriesPerBatch: 3,
};

// --------------------------------------------------------------------------- price math
// A price is a (virtual quote, virtual token) reserve pair. Every comparison
// is integer cross-multiplication — no floats ever enter a price decision.

interface Price {
  vq: bigint;
  vt: bigint;
}

function curvePrice(curve: Curve): Price {
  return { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
}

/** True when price `a` is at least `bps` above price `b`. */
function isAboveByBps(a: Price, b: Price, bps: number): boolean {
  return a.vq * b.vt * 10_000n >= b.vq * a.vt * BigInt(10_000 + bps);
}

/** True when price `a` is at most `bps` above price `b` (a <= b * (10000+bps)/10000). */
function isAtMostAboveByBps(a: Price, b: Price, bps: number): boolean {
  return a.vq * b.vt * 10_000n <= b.vq * a.vt * BigInt(10_000 + bps);
}

/** True when price `a` is at least `b` minus `bps` (a >= b * (10000-bps)/10000). */
function isAtLeastDownToByBps(a: Price, b: Price, bps: number): boolean {
  return a.vq * b.vt * 10_000n >= b.vq * a.vt * BigInt(10_000 - bps);
}

/** The lower of two prices. */
function lowerPrice(a: Price, b: Price): Price {
  return a.vq * b.vt <= b.vq * a.vt ? a : b;
}

/**
 * What selling `tokens` would pay, curve fees deducted, against the reserves
 * the harness marks for the mint. Same shape as the standard liquidation
 * value (125 bps of curve fees: 95 protocol + 30 creator), computed in
 * integers.
 */
const FEE_BPS = 125n;
const BPS = 10_000n;

function liquidationValue(curve: Curve, tokens: bigint): bigint {
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  const rq = curve.real_quote_reserves;
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

// --------------------------------------------------------------------------- tape
/** One recorded trade on a curve. */
interface TapeTrade {
  slot: number;
  buy: boolean;
  /** SOL side of the trade, in lamports (always positive). */
  sol: bigint;
  /** Post-trade price. */
  price: Price;
}

interface CoinBook {
  createdSlot: number;
  /** Trades seen on this curve, oldest first (pruned to the signal window). */
  tape: TapeTrade[];
  /** The latest whale print on this curve, if any. */
  printSlot: number;
  printPrice: Price;
  /** Lowest price seen since the print (the retrace low). */
  lowSincePrint: Price;
  /** Entries (first buys) taken on this curve so far. */
  entries: number;
  /** Slot of the last exit from this curve (-1 if never exited). */
  lastExitSlot: number;
  /** Slot the current position's buy was decided on (-1 when flat). */
  buySlot: number;
  /** Highest liquidation value the current position has reached, in lamports. */
  peakValue: bigint;
  /** A sell for the current position is decided and not yet resolved. */
  exiting: boolean;
}

// --------------------------------------------------------------------------- the bot
export function createStrategy(p: StrategyParams = DEFAULT_PARAMS): Bot {
  // Fresh book per strategy instance, so one process can grade many parameter sets.
  const book = new Map<Pubkey, CoinBook>();

  function noteCreate(mint: Pubkey, slot: number): void {
    if (book.has(mint)) return;
    book.set(mint, {
      createdSlot: slot,
      tape: [],
      printSlot: -1,
      printPrice: { vq: 0n, vt: 1n },
      lowSincePrint: { vq: 0n, vt: 1n },
      entries: 0,
      lastExitSlot: -1,
      buySlot: -1,
      peakValue: 0n,
      exiting: false,
    });
  }

  /**
   * The whale-print pullback signal, evaluated on the trades inside the
   * lookback window. Returns true only when a fresh large buy print exists,
   * the price has retraced back to the print price (at most 3% above it),
   * never fell more than 3% below it (the print price held as support),
   * and has bounced at least 1.5% off the retrace low — with enough trades
   * since the print and the tape right after it still mostly buys.
   */
  function signal(entry: CoinBook, nowSlot: number, nowPrice: Price): boolean {
    if (entry.printSlot < 0) return false;
    if (nowSlot - entry.printSlot > p.printFreshSlots) return false;
    // Retraced to the print price: no chasing a price that already ran.
    if (!isAtMostAboveByBps(nowPrice, entry.printPrice, p.maxRiseFromPrintBps)) return false;
    // Support held: the low since the print never broke far below it.
    if (!isAtLeastDownToByBps(entry.lowSincePrint, entry.printPrice, p.supportBelowBps)) return false;
    // ... and the price has bounced off that low.
    if (!isAboveByBps(nowPrice, entry.lowSincePrint, p.bounceFromLowBps)) return false;

    const from = nowSlot - p.windowSlots;
    const win = entry.tape.filter((t) => t.slot > from);
    if (win.length < p.minWindowTrades) return false;
    let volume = 0n;
    for (const t of win) volume += t.sol;
    if (volume < p.minVolumeLamports) return false;

    // Trades since the print: enough tape, and the recent flow still buys.
    const since = win.filter((t) => t.slot >= entry.printSlot);
    if (since.length < p.minTradesSincePrint) return false;
    const tail = win.slice(-p.flowTrades);
    let buys = 0;
    for (const t of tail) if (t.buy) buys++;
    if (buys < p.minFlowBuys) return false;
    return true;
  }

  /** Prune a coin's tape to the signal window. */
  function prune(entry: CoinBook, nowSlot: number): void {
    const from = nowSlot - p.windowSlots;
    while (entry.tape.length > 0 && entry.tape[0]!.slot <= from) entry.tape.shift();
  }

  function entryOrders(state: BotState, batch: Batch): BuyInput[] {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: BuyInput[] = [];
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    let entriesThisBatch = 0;

    // Coins touched by this batch, in event order.
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.event === 'TradeEvent' && !touched.includes(e.mint)) touched.push(e.mint);
    }

    for (const mint of touched) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (entriesThisBatch >= p.maxEntriesPerBatch) break;
      const entry = book.get(mint);
      if (entry === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (state.positions.has(mint)) continue; // one position per coin; no adds
      if (entry.entries >= p.maxEntries) continue;
      if (entry.lastExitSlot >= 0 && state.slot - entry.lastExitSlot < p.cooldownSlots) continue;
      if (state.slot - entry.createdSlot < p.minAgeSlots) continue;
      if (curve.real_quote_reserves < p.minRqSolLamports || curve.real_quote_reserves > p.maxRqSolLamports) continue;
      if (!signal(entry, state.slot, curvePrice(curve))) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < p.stakeLamports ? cap : p.stakeLamports;
      if (amount < LAMPORTS_PER_SOL / 100n || free < amount + tx) continue;
      entry.entries++;
      entry.buySlot = state.slot;
      entry.peakValue = 0n;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      free -= amount + tx;
      slots -= 1;
      entriesThisBatch++;
    }
    return orders;
  }

  function exitOrders(state: BotState): SellInput[] {
    const orders: SellInput[] = [];
    // Sorted mint order: deterministic no matter how the account lists positions.
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue; // the harness closes completes itself
      const entry = book.get(mint);
      if (entry === undefined || entry.exiting) continue;
      const holding = state.positions.get(mint)!;
      const value = liquidationValue(curve, holding.token_amount);
      const cost = holding.cost_lamports;
      if (cost === 0n || value === 0n) continue;

      const sellAll = (): void => {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: p.sellSlippageBps });
        entry.exiting = true;
        entry.lastExitSlot = state.slot;
        entry.buySlot = -1;
      };

      if (value > entry.peakValue) entry.peakValue = value;

      // Take profit: bank the winner at the hard target.
      if (value * 100n >= cost * p.takeProfitPct) {
        sellAll();
        continue;
      }
      // Stop loss: cut the loser before it eats the stake.
      if (value * 100n <= cost * p.stopLossPct) {
        sellAll();
        continue;
      }
      // Trailing exit: once the position peaks past the arm level, sell when it
      // gives back to the give-back share of that peak.
      if (entry.peakValue * 100n >= cost * p.trailArmPct) {
        if (value * 100n <= entry.peakValue * p.trailGivebackPct) {
          sellAll();
          continue;
        }
      }
      // Fade exit: the last five trades are all sells and the trade is not
      // in profit — the buyers who printed the signal have left.
      const tail = entry.tape.slice(-5);
      if (tail.length >= 5 && value * 100n < cost * 105n) {
        let allSell = true;
        for (const t of tail) if (t.buy) allSell = false;
        if (allSell) {
          sellAll();
          continue;
        }
      }
      // Time limit: a scalp that has sat past its hold window is closed.
      if (entry.buySlot >= 0 && state.slot - entry.buySlot > p.maxHoldSlots) {
        sellAll();
        continue;
      }
    }
    return orders;
  }

  return {
    onBatch(state, batch) {
      // A sell decided on an earlier batch resolves after the latency: while it
      // is pending the position stays in the account, so never sell it twice.
      // Clear the flag once the position is gone (filled) or no sell is pending
      // any more (rejected/failed: the exit may be retried).
      for (const [mint, entry] of book) {
        if (!entry.exiting) continue;
        if (!state.positions.has(mint)) {
          entry.exiting = false;
          continue;
        }
        let sellPending = false;
        for (const pend of state.pending.values()) {
          if (pend.order.mint === mint && pend.order.side === 'sell') {
            sellPending = true;
            break;
          }
        }
        if (!sellPending) entry.exiting = false;
      }
      // Fold this batch's events into the books first. A buy trade of at
      // least printMinLamports records (or refreshes) the whale print.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          noteCreate(e.mint, e.slot);
        } else if (e.event === 'TradeEvent') {
          const entry = book.get(e.mint);
          if (entry !== undefined) {
            const price = { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves) };
            entry.tape.push({ slot: e.slot, buy: e.is_buy, sol: BigInt(e.sol_amount), price });
            if (e.is_buy && BigInt(e.sol_amount) >= p.printMinLamports) {
              entry.printSlot = e.slot;
              entry.printPrice = price;
              entry.lowSincePrint = price;
            } else if (entry.printSlot >= 0) {
              entry.lowSincePrint = lowerPrice(entry.lowSincePrint, price);
            }
            prune(entry, state.slot);
          }
        }
      }
      // Exits first: a sell frees a position slot (and cash, once it fills)
      // that an entry decided on the same batch can then use.
      const exits = exitOrders(state);
      const entries = entryOrders(state, batch);
      const orders: (BuyInput | SellInput)[] = [...exits, ...entries];
      const cap = state.hello.caps.max_orders_per_batch;
      return orders.slice(0, cap);
    },
  };
}
