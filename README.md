[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Fawulana/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-entry/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Fawulana/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-entry/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

# Launch-credit momentum bot

A deterministic, offline pump.fun bonding-curve replay bot (agent-fun/replay/v2).
It buys only in the first few slots after a coin is created, and only when the
launch tape is clean (small creator buy, almost no sell pressure, broad early
inflow) and an early buyer or the creator has already been credited with a
prior winner earlier in the same window. First buys are tiny; size is added
geometrically only into positions that are already well up. Exits are a stop
loss, a trailing stop, a partial take-profit at 3x, flow-fade and big-sell
exits, and a time limit. A drawdown brake halves then halts new risk after
equity drawdowns, and tiny pacing probes keep the distinct-mint round-trip
count above the guardrail on a 6-hour pace.

## Run

Requires Node 22.18 or later. The grader runs the entrypoint directly:

```
node main.ts
```

It speaks the replay protocol on stdin/stdout (hello/batch/done in, one reply
per batch out). `strategy.ts` holds the strategy and its parameters;
`vendor/makefun-bot.ts` is the kit SDK shim, vendored byte for byte.
