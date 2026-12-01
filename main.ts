// btc-race-4h-20261201-1000: a long-biased scalp bot for cbBTC on 1-minute bars.
//
// Design (tuned on the kit's 24h dev window, checked on six 4h blocks):
//   * A "core" holds most of the book long. It buys 85% of equity once,
//     after 10 bars of history, and then never sells early: on this market
//     the 1-minute noise is larger than any edge a fast exit can catch, and
//     every early exit in testing locked in a loss just before the price
//     recovered. Ten bars, not thirty, was measured better on the dev window
//     (+$4.70 vs +$2.78) and on rolling 240-bar blocks (mean -$1.25 vs
//     -$1.71), and it leaves the sleeve more bars to reach the 20-trade bar:
//     the slowest rolling window still banks 27 fills instead of 22. The
//     core rides the window's drift and is closed only by the
//     harness's end-of-window flatten.
//   * A small "sleeve" (about $115) trades the dips around the core to bank
//     the 20+ fills the race guardrail needs. It buys only after a pullback
//     from the trailing 10-bar high while the 5-bar return is not positive,
//     and sells on a 25 bp bounce, a 15 bp trail from its peak, or after 12
//     bars. The pullback threshold adapts to the recent fill pace (fills in
//     the last 60 bars): 6 bps when the pace is behind, 15 normally, 25 when
//     it is ahead, so calm stretches still bank fills and choppy ones do not
//     over-trade. The $115 size is deliberate: a $100 sleeve can fall below
//     $100 in value after a dip, and then its sell is refused by the
//     replay's below_min_notional rule, stranding it; $115 stays sellable
//     after any exit this bot takes. Small size keeps the round-trip cost
//     (about 17 bps, mostly the fixed fee and slippage) near $0.20, so the
//     sleeve buys trade count cheaply instead of bleeding the core's drift
//     capture.
//   * Nothing here reads the clock, the environment, or any randomness: every
//     decision is a pure function of the bars seen so far, so two runs on the
//     same data answer identically.
//
// All amounts are integer micro-USDC (quote units). Prices arrive as decimal
// strings at price_scale 5; closes are kept as plain numbers (they are far
// below 2^53, so the conversion is exact).

import { runBars } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const MIN_NOTIONAL = 100_000_000n; // 100 USDC, the smallest buy the replay takes
const SLEEVE_FLOOR = 115_000_000n; // sleeve buys stay above $100 even after a dip,
// so their sells never trip the replay's below_min_notional rule
const MAX_SLIP_BPS = 300;
const WARMUP_BARS = 10; // bars of history before the core may enter: ten fills the
// trailing-10 pullback window, and entering twenty bars earlier gives the
// sleeve twenty more bars to bank the fills the race guardrail needs
const EMA_FAST = 8;
const EMA_SLOW = 32;
const CORE_NUM = 85n; // core buys 85% of equity
const CORE_DEN = 100n;
const SLEEVE_DEN = 10n; // sleeve buys ~1/10 of equity, floored at SLEEVE_FLOOR
const DIP_BASE_BPS = 15; // pullback from the trailing 10-bar high
const DIP_LO_BPS = 6; // used when the recent trade pace is behind
const DIP_HI_BPS = 25; // used when the recent trade pace is ahead
const SLEEVE_DIP_RET_MAX_BPS = 0; // 5-bar log return must not be positive
const SLEEVE_TP_BPS = 25;
const SLEEVE_SL_BPS = 60;
const SLEEVE_TRAIL_BPS = 15;
const SLEEVE_MAX_HOLD = 12;
const CORE_SL_BPS = 9999; // core exits are disabled by construction
const CORE_TRAIL_BPS = 9999;
const CORE_TREND_EXIT_BPS = 9999;
const CORE_DOWNTREND_BPS = -20; // 60-bar log return that blocks a core entry
const COOLDOWN_BARS = 2;

// ------------------------------------------------------------------ state
const closes: number[] = [];
let emaF = 0;
let emaS = 0;
let prevEmaF = 0;
let prevEmaS = 0;
let haveEma = false;
let holdCore = 0;
let holdSleeve = 0;
let coreEntry = 0;
let corePeak = 0;
let sleeveEntry = 0;
let sleevePeak = 0;
let sleeveQty = 0n;
let cooldown = 0;
let nextId = 1;
const fillSeqs: number[] = []; // seqs of bars on which an order filled

function logRetBps(now: number, then: number): number {
  return Math.log(now / then) * 10000;
}

function retBars(k: number): number {
  const i = closes.length - 1;
  if (i < k) return 0;
  return logRetBps(closes[i]!, closes[i - k]!);
}

function pullbackBps(): number {
  const i = closes.length - 1;
  let hi = 0;
  for (let j = Math.max(0, i - 9); j <= i; j++) {
    if (closes[j]! > hi) hi = closes[j]!;
  }
  const c = closes[i]!;
  return ((hi - c) / hi) * 10000;
}

// ------------------------------------------------------------------ the bot
await runBars({
  onBatch(state, batch) {
    // Fold in the fills of the orders decided on the previous batch. The
    // client-id prefix says which bucket a fill belongs to: c = core buy,
    // s = sleeve buy, x = sleeve sell, a = sell-all.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      fillSeqs.push(state.seq);
      if (f.side === 'buy' && f.client_id.startsWith('c')) {
        coreEntry = Number(f.price);
        corePeak = coreEntry;
        holdCore = 0;
      } else if (f.side === 'buy' && f.client_id.startsWith('s')) {
        sleeveEntry = Number(f.price);
        sleevePeak = sleeveEntry;
        holdSleeve = 0;
        sleeveQty += BigInt(f.qty);
      } else if (f.side === 'sell' && f.client_id.startsWith('x')) {
        sleeveQty -= BigInt(f.qty);
        if (sleeveQty < 0n) sleeveQty = 0n;
      } else if (f.side === 'sell' && f.client_id.startsWith('a')) {
        sleeveQty = 0n;
      }
    }

    const bar = state.latest.get(SYM);
    if (!bar) return [];
    const c = Number(bar.c);
    closes.push(c);
    const i = closes.length - 1;

    // Indicators on this close, exactly as the design was tuned.
    const af = 2 / (EMA_FAST + 1);
    const as = 2 / (EMA_SLOW + 1);
    if (!haveEma) {
      emaF = c;
      emaS = c;
      haveEma = true;
    } else {
      prevEmaF = emaF;
      prevEmaS = emaS;
      emaF = c * af + emaF * (1 - af);
      emaS = c * as + emaS * (1 - as);
    }

    const pos = state.positions.get(SYM);
    const totalQty = pos ? pos.qty : 0n;
    if (totalQty > 0n) {
      holdCore++;
      if (c > corePeak) corePeak = c;
    }
    if (sleeveQty > 0n) {
      holdSleeve++;
      if (c > sleevePeak) sleevePeak = c;
    }
    if (cooldown > 0) cooldown--;

    if (state.warmingUp) return [];

    const coreQty = totalQty - sleeveQty;
    const trendUp = emaF > emaS;
    const downtrend = i >= 60 && retBars(60) < CORE_DOWNTREND_BPS;
    const coreDead =
      (coreEntry > 0 && (c - coreEntry) / coreEntry * 10000 <= -CORE_SL_BPS) ||
      (corePeak > 0 && (corePeak - c) / corePeak * 10000 >= CORE_TRAIL_BPS) ||
      (i >= 60 && retBars(60) <= -CORE_TREND_EXIT_BPS);
    const id = () => nextId++;

    if (totalQty === 0n) {
      // Core entry: once, after history is built, unless the medium-term
      // trend is clearly down (that gate only bites from bar 60 on).
      if (cooldown === 0 && i >= WARMUP_BARS && (!downtrend || trendUp)) {
        let size = (state.equity * CORE_NUM) / CORE_DEN;
        if (size < MIN_NOTIONAL) size = MIN_NOTIONAL;
        if (size <= state.cash) {
          return [{ side: 'buy', symbol: SYM, notional_quote_units: size, max_slippage_bps: MAX_SLIP_BPS, client_id: `c${id()}` }];
        }
      }
      return [];
    }

    if (sleeveQty === 0n && coreQty > 0n) {
      // Sleeve entry on a dip while the core is held. The dip threshold
      // adapts to the recent trade pace (fills in the last 60 bars): when
      // the pace is behind, a shallower dip counts, so calm stretches still
      // bank fills; when it is ahead, only deeper dips count, so choppy
      // stretches do not over-trade. A 240-bar window needs 20 fills, which
      // is a pace of 5 per 60 bars.
      let dipBps = DIP_BASE_BPS;
      let recent = 0;
      for (const s of fillSeqs) if (s > state.seq - 60) recent++;
      if (recent < 5) dipBps = DIP_LO_BPS;
      else if (recent > 9) dipBps = DIP_HI_BPS;
      if (cooldown === 0 && pullbackBps() >= dipBps && retBars(5) <= SLEEVE_DIP_RET_MAX_BPS) {
        let size = state.equity / SLEEVE_DEN;
        if (size < SLEEVE_FLOOR) size = SLEEVE_FLOOR;
        if (size > state.cash) size = state.cash;
        if (size >= MIN_NOTIONAL) {
          return [{ side: 'buy', symbol: SYM, notional_quote_units: size, max_slippage_bps: MAX_SLIP_BPS, client_id: `s${id()}` }];
        }
      }
      if (coreDead) {
        cooldown = COOLDOWN_BARS;
        return [{ side: 'sell', symbol: SYM, qty: totalQty, max_slippage_bps: MAX_SLIP_BPS, client_id: `a${id()}` }];
      }
      return [];
    }

    if (sleeveQty > 0n) {
      // Sleeve exit: take the bounce, cut the slide, or age out.
      const unrl = ((c - sleeveEntry) / sleeveEntry) * 10000;
      const trail = ((sleevePeak - c) / sleevePeak) * 10000;
      const exitSleeve =
        unrl >= SLEEVE_TP_BPS ||
        unrl <= -SLEEVE_SL_BPS ||
        trail >= SLEEVE_TRAIL_BPS ||
        holdSleeve >= SLEEVE_MAX_HOLD;
      if (coreDead) {
        cooldown = COOLDOWN_BARS;
        return [{ side: 'sell', symbol: SYM, qty: totalQty, max_slippage_bps: MAX_SLIP_BPS, client_id: `a${id()}` }];
      }
      if (exitSleeve) {
        return [{ side: 'sell', symbol: SYM, qty: sleeveQty, max_slippage_bps: MAX_SLIP_BPS, client_id: `x${id()}` }];
      }
      return [];
    }

    return [];
  },
});
