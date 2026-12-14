# Dev sweep summary

Local approximate replay simulator (fills 2 slots after decision, 125 bps
curve fee per side, 105k lamports tx fee) validated against the kit's
`grade-local` on the starting parameters: simulator −0.180 SOL / 98 fills /
36 coins vs grade-local −0.163 SOL / 98 fills / 36 coins on the 24h dev
window. Pilot momentum baseline on the same dev window: −9.42 SOL,
guardrails not met.

~50 parameter variants were swept one factor at a time, then combined.
Findings, in order of impact:

- Pyramid adds hurt (−0.180 → −0.127 with adds disabled); re-entry on the
  same mint hurt (−0.145 with one entry per mint).
- Smaller core sizing scaled losses down almost linearly with no loss of
  best-coin upside (0.15 SOL tranches: −0.096).
- Breakout-chasing and graduation-riding variants were far worse
  (−1.65 and −0.54 SOL). Deep-dip and wide-shelf variants were worse.
- No variant reached dev net > 0 with ex-best > 0, consistent with earlier
  sprints. Per the fallback rule, the shipped setting is the small,
  guardrail-safe core rather than an overfit dev champion.
- Probe filters matter more than core filters for the final window: strict
  probes (real ≥ 20 SOL, age ≥ 1000 slots, quiet ≤ 8%) counted only 3–6
  coins per cold-start 6h slice of dev — a guardrail failure. Loose probes
  (real ≥ 1.5 SOL, age ≥ 60 slots, quiet ≤ 60%, paced 16 + 5/hour to a cap
  of 40) counted 35–40 coins per slice at ~0.02 SOL total drag.
- Mints first seen through a trade (no CreateEvent in window) must count
  their age from first sight, or cold-start windows starve both sleeves.

Shipped parameters are `DEFAULT_PARAMS` in `strategy.ts`. Simulator result
for the shipped setting on dev 24h: net −0.070 SOL, 50 counted coins,
105 fills, max drawdown 0.9%. Cold-start 6h slices: net −0.016…−0.040 SOL,
35–40 counted coins each.
