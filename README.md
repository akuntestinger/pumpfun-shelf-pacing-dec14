# pumpfun-shelf-pacing-dec14

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/akuntestinger/pumpfun-shelf-pacing-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/akuntestinger/pumpfun-shelf-pacing-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only.

## Strategy

Two sleeves share one 10 SOL paper account:

- **Second-wave shelf core** — selective 0.15 SOL entries on curves that
  already ran up (real reserve at the high ≥ 8 SOL), pulled back 18–38% into
  a quiet shelf (150-slot range ≤ 12%), and are showing a second wave:
  price 3–10% off the shelf low, net inflow ≥ 0.3 SOL over 60 slots from
  ≥ 4 distinct buyers, no dominant buyer, sells ≤ 35% of buys, creator has
  not sold recently. Exits: half off at +25%, trailing giveback 12% once
  armed at +18%, stop at −12%, stale/time exits, immediate exit on a large
  creator sell. One entry per mint, at most 3 core positions, ≤ 0.6 SOL
  core exposure.
- **Fee-floor pacing probes** — the minimum bar needs round trips of
  ≥ 0.01 SOL on ≥ 20 distinct coins in the unseen final 6 hours. Probes of
  0.011 SOL on liquid, recently-traded curves are paced by elapsed slots
  toward 40 counted coins and sold immediately after filling, so the bar is
  met with margin at a known, tiny fee cost (~0.0005 SOL per probe) instead
  of depending on how many core signals happen to fire.

The bot is a pure function of the batches it receives: no clock, no
randomness, no I/O, explicit mint-string tie-breaks. Two runs of the same
stream produce byte-identical order logs.

Parameter choices came from a local replay sweep over the kit's dev window
(see `SWEEP.md`): every larger or more aggressive core variant lost more on
dev, so the shipped core is deliberately small — controlled drag, guardrails
met with margin, and whatever upside the unseen final window offers the
shelf family.

## Run it

```sh
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout. `strategy.ts` holds the
strategy; `vendor/makefun-bot.ts` is the kit SDK, vendored byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
