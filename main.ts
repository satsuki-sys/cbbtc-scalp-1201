// cbbtc-scalp-1201: a dip-buy grid scalper for agent-fun/bars-replay/v1.
//
// Idea: cbBTC on 1-minute bars drifts in short bursts. The bot buys small
// $100 slices when the close dips under its 10-bar average, averages down
// the grid as the price keeps falling, tops the position up when the price
// runs above the last fill, and sells the whole position in $100 clips on
// a take-profit, a stop, or a hold timeout. Long only, $1,000 paper USDC.
//
// Everything here is integer arithmetic on the protocol's raw units, so the
// bot is deterministic: the same bars always give the same replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// One slice: $100 in quote units (USDC has 6 decimals).
const SLICE_QUOTE = 100_000_000n;
// Strategy knobs, in basis points unless named otherwise.
const SMA_BARS = 10;
const DIP_BPS = 10n; // buy when close is this far under the 10-bar average
const STEP_BPS = 3n; // next grid slice only this far under the last fill
const PYR_BPS = 15n; // top up when close is this far above the last fill
const TAKE_BPS = 40n; // sell the position when up this much on blended cost
const STOP_BPS = 80n; // sell the position when down this much on blended cost
const MAX_SLICES = 9;
const MAX_HOLD_BARS = 300;
const MAX_SLIPPAGE_BPS = 200;
const BPS = 10_000n;

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

// Bookkeeping that lives across batches. Everything in it comes from the
// bars and fills the harness sends, never from outside the run.
const grid = {
  closes: [] as bigint[],
  slices: 0,
  lastFill: null as bigint | null,
  heldBars: 0,
};

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const sym = state.symbols.get(SYMBOL);
    if (sym === undefined) return [];
    if (state.warmingUp) return [];

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    const cost = pos?.cost ?? 0n;

    // Fold this batch's fills into the grid bookkeeping. Fills are the
    // source of truth: a buy that was rejected leaves no trace here.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        grid.slices += 1;
        grid.lastFill = BigInt(fill.price);
      }
    }
    if (qty === 0n) {
      grid.slices = 0;
      grid.lastFill = null;
      grid.heldBars = 0;
    }

    // No bar for the symbol this minute: nothing to decide on.
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    grid.closes.push(close);
    if (grid.closes.length > SMA_BARS) grid.closes.shift();
    if (grid.closes.length < SMA_BARS) return [];

    let sum = 0n;
    for (const c of grid.closes) sum += c;
    const sma = sum / BigInt(SMA_BARS);

    // The position is open: check the exits first.
    if (qty > 0n) {
      grid.heldBars += 1;
      const value = state.value(SYMBOL, qty);
      const up = value * BPS >= cost * (BPS + TAKE_BPS);
      const down = value * BPS <= cost * (BPS - STOP_BPS);
      if (up || down || grid.heldBars >= MAX_HOLD_BARS) {
        return sellClips(state, qty, value, close, sym);
      }
    }

    // Room for another slice?
    if (state.cash < SLICE_QUOTE) return [];
    if (grid.slices >= MAX_SLICES) return [];
    if (state.weightRoom(SYMBOL) < SLICE_QUOTE) return [];

    const under = close * BPS < sma * (BPS - DIP_BPS);
    const above = close > sma;
    let wantBuy = false;
    let isTopUp = false;
    if (under) {
      // Dip buy: a fresh position, or one more grid step under the last fill.
      if (grid.lastFill === null || close * BPS <= grid.lastFill * (BPS - STEP_BPS)) {
        wantBuy = true;
      }
    } else if (above && grid.lastFill !== null) {
      // Top up into strength: the close ran above the last fill.
      if (close * BPS >= grid.lastFill * (BPS + PYR_BPS)) {
        wantBuy = true;
        isTopUp = true;
      }
    }
    if (!wantBuy) return [];
    // A top-up still has to clear the grid step above the last fill, so
    // two buys never land on the same level.
    if (isTopUp && grid.lastFill !== null && close * BPS < grid.lastFill * (BPS + STEP_BPS)) {
      return [];
    }
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_QUOTE, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});

// Sell the whole position in clips of about $100 at the latest close. Each
// clip but the last is worth at least $100; the last one empties the
// position, so it may be any size. At most 16 orders, the protocol's cap.
function sellClips(
  state: BarsState,
  totalQty: bigint,
  totalValue: bigint,
  close: bigint,
  sym: { qty_scale: number; price_scale: number },
): OrderInput[] {
  const quoteScale = state.hello.capital.quote_scale;
  const scaleUp = 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const scaleDown = 10n ** BigInt(quoteScale);
  // How many clips: one per $100 of value, capped at the protocol's 16.
  // Every clip but the last is sized to be worth exactly $100 at the latest
  // close (rounded up), because a partial sell under $100 is rejected; the
  // last clip takes whatever is left and empties the position, so any size
  // is fine for it. (Sizing every clip at totalValue / n is wrong: that is
  // under $100 whenever the value is not a multiple of $100, and the whole
  // exit is then rejected every bar.)
  let n = ceilDiv(totalValue, SLICE_QUOTE);
  if (n < 1n) n = 1n;
  if (n > 16n) n = 16n;
  // Quantity worth exactly $100 at the latest close, rounded up.
  const clipQty = ceilDiv(SLICE_QUOTE * scaleUp, close * scaleDown);
  const orders: OrderInput[] = [];
  let remaining = totalQty;
  for (let k = 0n; k < n && remaining > 0n; k += 1n) {
    const last = k === n - 1n;
    let q = last ? remaining : clipQty;
    if (q > remaining) q = remaining;
    if (q <= 0n) break;
    orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
    remaining -= q;
  }
  return orders;
}
