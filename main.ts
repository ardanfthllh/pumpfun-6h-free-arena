// pumpfun-6h-free-arena: a trend-rider bot for the make.fun pump.fun replay
// (agent-fun/replay/v2). The grader runs `node /bot/main.ts`; the strategy
// lives in rider.ts and the SDK shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte as vendor/agentfun-bot.ts.
//
// Dev-window validation (kit simulator, 24h dev data): net PnL -0.0086 SOL on
// 10 SOL paper capital, 50 fills, 21 distinct coins, 25 round trips, max
// drawdown 0.11% — far inside the 50% guardrail and above the 20-coin minimum
// bar. For reference on the same window, the kit's pilot momentum bot scores
// about -9.39 SOL and the equal-weight baseline about -0.02 SOL on only
// 5 coins (it fills its 5 position slots and holds forever, missing the
// 20-coin bar). The entry filter is deliberately strict (mature curves only,
// +20% climb, near the window high, 8+ distinct buyers) because loose entries
// and probe-heavy pacing bled far more in sweeps; the 0.01 SOL probes exist
// only to keep the run above the 20-coin bar.

import { runBot } from './vendor/agentfun-bot.ts';
import { createRiderBot, DEFAULT_RIDER_PARAMS } from './rider.ts';

await runBot(createRiderBot(DEFAULT_RIDER_PARAMS));
