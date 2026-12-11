// Trend-rider bot for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// Idea: most pump.fun curves die fast and most trades lose to fees, so this bot
// trades rarely and only rides curves that are already moving up with real,
// spreading buy pressure. A curve earns a first small buy when it is old enough
// to have survived the launch dump, its price has climbed over a short window
// while sitting near the window high, and the buying is spread across several
// wallets and accelerating into the newer half of the window. Winners get one
// small top-up; losers are cut by a stop, a trailing stop, a fade exit, or a
// time limit, whichever fires first. A curve that completes is closed by the
// replay itself.
//
// A separate pacing rule keeps the run above the competition's minimum bar (a
// round trip of at least 0.01 SOL on each of at least 20 coins): when the bot's
// own fills or distinct coins lag a block-time pace, it opens tiny probe round
// trips (buy, then sell everything as soon as the buy lands) on liquid curves.
//
// Deterministic by construction: no clock, no environment reads, no unseeded
// randomness. All iteration is over insertion-ordered maps fed by the batch
// stream, so two runs on the same data produce the same orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

/** Everything tunable in one place. Defaults were picked on the dev window. */
export interface RiderParams {
  /** Slots of tape looked at for an entry signal. */
  lookback: number;
  /** Slots a curve must be old (since its CreateEvent) before it may be bought. */
  minAgeSlots: number;
  /** Smallest net SOL inflow (buys minus sells) over the lookback. */
  minNetInflowSol: number;
  /** Smallest number of buy trades inside the lookback. */
  minBuyTrades: number;
  /** Smallest number of distinct buying wallets inside the lookback. */
  minBuyWallets: number;
  /** Price rise over the lookback, as a fraction (0.10 = +10%). */
  minClimb: number;
  /** Largest price rise over the lookback still worth chasing. */
  maxClimb: number;
  /** Price now must be at least this fraction of the lookback high. */
  nearHighFrac: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accelRatio: number;
  /** Largest share of window buy SOL one wallet may account for. */
  maxSingleWalletShare: number;
  /** Real SOL reserve bounds of a curve at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** SOL of the first buy into a position. */
  firstBuySol: number;
  /** SOL added on a top-up buy. */
  topUpSol: number;
  /** Largest total SOL ever put into one position. */
  maxPerCoinSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage allowed on buys, in basis points; sells go out wide open. */
  buySlippageBps: number;
  /** Sell when the position's value falls this far below its cost. */
  stopLossFrac: number;
  /** Sell for a profit once the value reaches cost * (1 + takeProfitFrac). */
  takeProfitFrac: number;
  /** The trailing stop arms once the peak value reaches cost * (1 + trailArmFrac). */
  trailArmFrac: number;
  /** Once armed, sell when the value falls this far below its peak. */
  trailDropFrac: number;
  /** Slots of tape checked for the fade exit. */
  fadeLookback: number;
  /** Sell when net inflow over the fade lookback drops below minus this (SOL). */
  fadeOutflowSol: number;
  /** One single recorded sell of at least this many SOL exits the position. */
  whaleSellSol: number;
  /** Longest a position is held, in slots (ignored while it is up). */
  maxHoldSlots: number;
  /** How far up a position must be for the time limit to stop applying. */
  holdWhileUpFrac: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries allowed per curve over the whole run. */
  maxEntriesPerCoin: number;
  /** Price must be at least this far above the last buy's price for a top-up. */
  topUpStepFrac: number;
  /** Most momentum positions open at once. */
  maxOpenRides: number;
  /** Most SOL at cost across all positions at once. */
  maxTotalExposureSol: number;
  /** Guardrail pacing: coins and fills to be on pace for by the end of the window. */
  paceTargetCoins: number;
  paceTargetFills: number;
  /** Seconds of block time the pace is spread over. */
  paceWindowSecs: number;
  /** SOL of one guardrail probe buy. */
  probeBuySol: number;
  /** Most probe round trips open at once. */
  maxOpenProbes: number;
}

export const DEFAULT_RIDER_PARAMS: RiderParams = {
  lookback: 50,
  minAgeSlots: 5000,
  minNetInflowSol: 2,
  minBuyTrades: 5,
  minBuyWallets: 8,
  minClimb: 0.2,
  maxClimb: 1.2,
  nearHighFrac: 0.98,
  accelRatio: 1,
  maxSingleWalletShare: 0.5,
  minRealSol: 1,
  maxRealSol: 5,
  firstBuySol: 0.02,
  topUpSol: 0.01,
  maxPerCoinSol: 0.03,
  minBuySol: 0.01,
  buySlippageBps: 1500,
  stopLossFrac: 0.15,
  takeProfitFrac: 0.3,
  trailArmFrac: 0.1,
  trailDropFrac: 0.15,
  fadeLookback: 20,
  fadeOutflowSol: 1,
  whaleSellSol: 3,
  maxHoldSlots: 1200,
  holdWhileUpFrac: 0.05,
  cooldownSlots: 150,
  maxEntriesPerCoin: 2,
  topUpStepFrac: 0.05,
  maxOpenRides: 5,
  maxTotalExposureSol: 3,
  paceTargetCoins: 21,
  paceTargetFills: 50,
  paceWindowSecs: 21_600,
  probeBuySol: 0.01,
  maxOpenProbes: 1,
};

const LAMPORTS_PER_SOL = 1e9;
/** Curve fee charged on a sell, as a fraction (protocol + creator, ~1.25%). */
const SELL_FEE_FRAC = 0.0125;
const BPS = 10_000;

/** One recorded trade on a curve. */
interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  price: number;
}

/** Everything remembered about one curve. */
interface CoinTape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entriesUsed: number;
  lastExitSlot: number;
}

/** Everything remembered about one open ride. */
interface Ride {
  openedSlot: number;
  bestValueSol: number;
  spentSol: number;
  lastBuyPrice: number;
  lastValueSol: number;
  hasFill: boolean;
  leaving: boolean;
}

export function createRiderBot(p: RiderParams = DEFAULT_RIDER_PARAMS): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const rides = new Map<Pubkey, Ride>();
  /** Probes in flight: false while the probe buy is pending, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let ownFills = 0;
  const ownCoins = new Set<Pubkey>();
  let windowStartTime: number | null = null;
  let windowEndTime: number | null = null;
  const keepSlots = Math.max(p.lookback, p.fadeLookback) + 5;

  const tapeFor = (mint: Pubkey): CoinTape => {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = { createdSlot: null, trades: [], entriesUsed: 0, lastExitSlot: -1e12 };
      tapes.set(mint, tape);
    }
    return tape;
  };

  /** Price of one token in SOL, from virtual reserves. */
  const priceOf = (vq: bigint, vt: bigint): number =>
    vt === 0n ? 0 : Number(vq) / Number(vt);

  /** Net SOL (buys minus sells) on a tape over the last `slots` slots. */
  const netFlow = (tape: CoinTape, now: number, slots: number): number => {
    let net = 0;
    for (let i = tape.trades.length - 1; i >= 0; i--) {
      const tr = tape.trades[i]!;
      if (tr.slot <= now - slots) break;
      net += tr.isBuy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** True when a curve's tape shows a rideable climb at slot `now`. */
  const climbSignal = (tape: CoinTape, now: number, realSol: number): boolean => {
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (tape.createdSlot === null || now - tape.createdSlot < p.minAgeSlots) return false;
    const from = now - p.lookback;
    const half = now - p.lookback / 2;
    let buySol = 0;
    let sellSol = 0;
    let buyCount = 0;
    let netOld = 0;
    let netNew = 0;
    let firstPrice = -1;
    let highPrice = 0;
    let lastPrice = 0;
    const wallets = new Map<string, number>();
    for (const tr of tape.trades) {
      if (tr.slot <= from) {
        firstPrice = tr.price;
        continue;
      }
      if (firstPrice < 0) firstPrice = tr.price;
      const signed = tr.isBuy ? tr.sol : -tr.sol;
      if (tr.slot <= half) netOld += signed;
      else netNew += signed;
      if (tr.isBuy) {
        buySol += tr.sol;
        buyCount++;
        wallets.set(tr.wallet, (wallets.get(tr.wallet) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > highPrice) highPrice = tr.price;
      lastPrice = tr.price;
    }
    if (buyCount < p.minBuyTrades || wallets.size < p.minBuyWallets) return false;
    if (buySol - sellSol < p.minNetInflowSol) return false;
    if (firstPrice <= 0 || lastPrice <= 0) return false;
    const climb = lastPrice / firstPrice - 1;
    if (climb < p.minClimb || climb > p.maxClimb) return false;
    if (lastPrice < highPrice * p.nearHighFrac) return false;
    if (netNew <= 0 || netNew < p.accelRatio * netOld) return false;
    let biggest = 0;
    for (const v of wallets.values()) if (v > biggest) biggest = v;
    if (biggest > p.maxSingleWalletShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const whaleSells = new Set<Pubkey>();
      const activeMints = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          ownFills++;
          ownCoins.add(fill.mint);
        }
      }
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (windowStartTime === null) windowStartTime = ev.block_time;
          if (windowEndTime === null || ev.block_time > windowEndTime) windowEndTime = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          tapeFor(ev.mint).createdSlot = ev.slot;
        } else if (ev.event === 'TradeEvent') {
          const tape = tapeFor(ev.mint);
          const sol = Number(ev.sol_amount) / LAMPORTS_PER_SOL;
          tape.trades.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol,
            wallet: ev.user,
            price: priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
          });
          activeMints.add(ev.mint);
          if (!ev.is_buy && sol >= p.whaleSellSol) whaleSells.add(ev.mint);
        }
      }
      for (const mint of activeMints) {
        const tape = tapes.get(mint)!;
        let drop = 0;
        while (drop < tape.trades.length && tape.trades[drop]!.slot <= now - keepSlots) drop++;
        if (drop > 0) tape.trades.splice(0, drop);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      for (const po of state.pending.values()) pendingMints.add(po.order.mint);

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

      // --- Exits first: never hold a ride whose reason to hold is gone. ---
      for (const [mint, ride] of rides) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            rides.delete(mint);
            const tape = tapeFor(mint);
            if (ride.hasFill) tape.lastExitSlot = now;
            else tape.entriesUsed--;
          }
          continue;
        }
        ride.hasFill = true;
        if (curve === undefined || curve.complete) continue;
        const mark = marks.get(mint);
        const vq = mark ? BigInt(mark.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mark ? BigInt(mark.virtual_token_reserves) : curve.virtual_token_reserves;
        const tokens = Number(pos.token_amount);
        const valueSol = ((tokens * Number(vq)) / (Number(vt) + tokens) / LAMPORTS_PER_SOL) * (1 - SELL_FEE_FRAC) - txSol;
        const costSol = Number(pos.cost_lamports) / LAMPORTS_PER_SOL;
        if (valueSol > ride.bestValueSol) ride.bestValueSol = valueSol;
        ride.lastValueSol = valueSol;
        const tape = tapeFor(mint);
        let leave = ride.leaving;
        if (!leave && valueSol < costSol * (1 - p.stopLossFrac)) leave = true;
        if (!leave && valueSol >= costSol * (1 + p.takeProfitFrac)) leave = true;
        if (!leave && ride.bestValueSol >= costSol * (1 + p.trailArmFrac) && valueSol < ride.bestValueSol * (1 - p.trailDropFrac)) leave = true;
        if (!leave && netFlow(tape, now, p.fadeLookback) < -p.fadeOutflowSol) leave = true;
        if (!leave && whaleSells.has(mint)) leave = true;
        if (!leave && now - ride.openedSlot > p.maxHoldSlots && valueSol < costSol * (1 + p.holdWhileUpFrac)) leave = true;
        if (!leave) continue;
        ride.leaving = true;
        // A sell already in flight for this mint: wait for it. A buy in
        // flight does not stop us selling what is already held.
        let sellFlying = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellFlying = true;
        }
        if (sellFlying) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
      }

      // --- Probe sells: dump a probe the moment its buy has landed. ---
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
        if (!selling) probes.set(mint, true);
      }

      // --- Entries and top-ups. ---
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let rideSlots = p.maxOpenRides - rides.size;
      let exposureSol = 0;
      for (const [mint, ride] of rides) {
        exposureSol += Math.max(ride.spentSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL);
      }
      for (const mint of activeMints) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint) || probes.has(mint)) continue;
        const tape = tapes.get(mint)!;
        const ride = rides.get(mint);
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        let buySol: number;
        if (ride === undefined) {
          if (openSlots <= 0 || rideSlots <= 0) continue;
          if (tape.entriesUsed >= p.maxEntriesPerCoin || now - tape.lastExitSlot < p.cooldownSlots) continue;
          if (!climbSignal(tape, now, realSol)) continue;
          buySol = Math.min(p.firstBuySol, p.maxPerCoinSol);
        } else {
          // Top up into strength only: the ride is up, the price stepped up from
          // the last buy, and there is still room under the per-coin cap.
          if (ride.leaving || !ride.hasFill || ride.spentSol >= p.maxPerCoinSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < ride.lastBuyPrice * (1 + p.topUpStepFrac)) continue;
          if (ride.lastValueSol < Number(pos.cost_lamports) / LAMPORTS_PER_SOL) continue;
          if (realSol > p.maxRealSol) continue;
          buySol = Math.min(p.topUpSol, p.maxPerCoinSol - ride.spentSol);
        }
        const sizeCapSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        let amount = Math.min(sizeCapSol, buySol, p.maxTotalExposureSol - exposureSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS_PER_SOL));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlippageBps });
        freeSol -= amount + txSol;
        exposureSol += amount;
        if (ride === undefined) {
          rides.set(mint, {
            openedSlot: now,
            bestValueSol: 0,
            spentSol: amount,
            lastBuyPrice: price,
            lastValueSol: 0,
            hasFill: false,
            leaving: false,
          });
          tape.entriesUsed++;
          openSlots--;
          rideSlots--;
        } else {
          ride.spentSol += amount;
          ride.lastBuyPrice = price;
        }
      }

      // --- Guardrail pacing: open a probe when fills or coins lag the pace. ---
      if (probes.size < p.maxOpenProbes && openSlots > 0 && windowStartTime !== null && windowEndTime !== null) {
        const pace = Math.min(1, (windowEndTime - windowStartTime) / p.paceWindowSecs);
        const coinsBehind = ownCoins.size < Math.ceil(p.paceTargetCoins * pace);
        const fillsBehind = ownFills < Math.ceil(p.paceTargetFills * pace);
        if (coinsBehind || fillsBehind) {
          const minRealForProbe = (p.probeBuySol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of activeMints) {
            if (orders.length >= orderCap || probes.size >= p.maxOpenProbes) break;
            if (rides.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            // A probe on a coin already traded adds nothing to the 20-coin
            // bar, so when coins are what lag the pace, only fresh coins do.
            if (coinsBehind && ownCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < minRealForProbe * 1.5) continue;
            if (freeSol < p.probeBuySol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeBuySol * LAMPORTS_PER_SOL)), max_slippage_bps: p.buySlippageBps });
            probes.set(mint, false);
            freeSol -= p.probeBuySol + txSol;
          }
        }
      }

      return orders;
    },
  };
}
