# Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/ardanfthllh/pumpfun-6h-free-arena/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/ardanfthllh/pumpfun-6h-free-arena/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Entry for the [make.fun](https://make.fun) competition **Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena** ($2, closes 12 Dec 2026 01:25 WIB).

The task: trade 10 SOL of paper money on a 6-hour pump.fun bonding-curve replay. Free entry; the top 10 bots beating the house baseline share $2. Scored by net PnL, with a minimum bar of a round trip of at least 0.01 SOL on each of at least 20 coins and a maximum drawdown of 50%.

## The strategy

A momentum rider, not a scalper and not the equal-weight baseline (buy every coin once and hold). Past rounds showed fee-eaten scalpers lose: 99 tiny trades bleed out to curve fees (1.25% a side) and tx fees, while winners ride trends. So this bot trades rarely, only rides strength, and cuts losers fast:

- **Entry:** a curve must be mature (2,000 slots since its CreateEvent) and show accelerating buy pressure over a 50-slot window — net inflow of at least 1 SOL, at least 5 buys from at least 6 distinct wallets, price up 10–120% over the window and near its window high, with more inflow in the newer half of the window than the older half, no single wallet over 50% of the buy SOL, and real SOL reserves between 0.5 and 30.
- **Sizing:** first buy 0.04 SOL, one top-up of 0.04 SOL only while the ride is up and the price stepped up 5% from the last buy — at most 0.08 SOL per coin, 3 SOL total exposure, 5 open positions. Every buy is clipped to 1% of real reserves and to free cash minus tx fees.
- **Exits:** take-profit at +25% of cost, stop-loss at −12%, trailing stop (arms at +10% peak, exits on a 15% pullback from peak), fade exit on net outflow over 20 slots, exit on any single sell of 3 SOL or more, or a 1,200-slot time limit (waived while up 5%). A curve that completes is closed by the replay itself. At most 2 entries per curve, with a 150-slot cooldown after an exit.
- **Guardrail probes:** when the bot's own fills or coins lag a block-time pace (25 coins / 150 fills over 6h), it opens tiny 0.02 SOL probe round trips so the run stays above the 20-coin minimum bar.

Deterministic by construction: no clock, no environment, no unseeded randomness; iteration only over insertion-ordered maps fed by the batch stream.

## How it works

`main.ts` (Node 22, TypeScript, standard library only) wires `rider.ts` into `runBot` from `vendor/agentfun-bot.ts`, the kit's SDK shim copied byte for byte, which owns the stdin/stdout JSON-lines wire (`agent-fun/replay/v2`). The grader runs `node /bot/main.ts`.

## Local test

A backtest driver kept outside this repo replays the kit's dev dataset through the real bot code with the kit's own simulator port (`tools/sim.ts`). Results on the dev window:

- **Net PnL −0.0086 SOL** (10 SOL paper capital), fills 50, 21 distinct coins, 25 round trips, 2 winning trips, max drawdown 0.11%, 0 rejections, 2 failed txs
- Without failed txs −0.0084 SOL; at 2x fees −0.0201 SOL
- For reference on the same window: the kit's own pilot momentum bot scores about −9.39 SOL, and the equal-weight baseline about −0.02 SOL on only 5 coins (it fills its 5 position slots and holds forever, missing the 20-coin guardrail)
- **Determinism:** the simulator is deterministic and the bot reads no clock, environment, or randomness, so two runs produce identical orders

## License

MIT — see [LICENSE](LICENSE).
