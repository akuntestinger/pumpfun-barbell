# Pump.fun Paper Sprint — Barbell Probe+Runner

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/akuntestinger/pumpfun-barbell/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/akuntestinger/pumpfun-barbell/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Deterministic paper-trading bot for the make.fun **Pump.fun Paper Sprint:
Sharpest 6h Trader Wins** (free entry, top 8 paid), starting from 10 SOL of
paper money on the house pumpfun-replay template: a two-tier barbell
strategy on the house `pumpfun-replay` template (10 SOL paper, ranked by
raw Net PnL after fees, guardrails: ≥20 coins with a ≥0.01 SOL round trip
and max drawdown ≤50%).

## Why a barbell

Only the top 8 of a field of roughly a thousand entries are paid, ranked
by raw PnL — not risk-adjusted return. A single conservative sniper tier
(small stakes, +10% take-profit, few-slot holds) caps its own upside so
tightly that it cannot reach the paid tail even when it finishes
net-positive. So this bot buys variance deliberately, in two tiers whose
jobs are different. The tier is decided at entry, by reserve size and
buyer flow, and stored per position; each tier exits by its own rules.

### Tier "probe" — guardrail insurance

Cheap rug-filtered launches that exist to bank the 20-coin bar at a
predictable small cost:

- Real reserve 1.2–5 SOL (below the runner floor, so a strong launch is
  never pre-empted by a probe), stake target 0.02 SOL — the
  1%-of-reserve order cap binds to ~0.012–0.02 SOL, always ≥ the 0.01 SOL
  counted minimum.
- At most 5 distinct non-creator buyers before entry (a launch bundled by
  many wallets is a dump in waiting), at least 1 recent buyer, run-up from
  create ≤+20%, creator has not sold.
- Exits: take-profit +15%, stop-loss −5%, max hold 8 slots, exit at once
  if the creator sells. No adds, no order splitting.
- Probing stops once 90 counted round trips are banked (the dev window is
  24h; the final 6h window is expected to see ~25, so the stop is a fee
  brake for long windows, never a bar risk in the final).

### Tier "runner" — the right-tail engine

Only strong launches whose reserve lets the 1%-of-reserve cap admit a
meaningful stake:

- Real reserve 5–60 SOL, stake target 0.35 SOL, age ≤6 slots, 3–12
  distinct buyers with ≥3 recent buyers (real multi-wallet demand, flow
  still alive), price already up +2…+40% but not parabolic, creator's own
  buy 0.05–1.5 SOL (skin in the game, not a dump bag), others' sells
  ≤30% of buys (not distributing yet), creator has not sold.
- **No fixed take-profit** — the tail is never capped. Stop-loss −15%
  cuts failures; a trailing stop (arm at +25%, exit on an 18% fall from
  peak value) lets a winner run; max hold 3000 slots (~10.7 minutes at
  the dev kit's ~4.67 slots/second); exit at once if the creator sells.

### Risk brakes

- At most 2 runners open at once.
- No new runner once realized runner PnL ≤ −1.2 SOL.
- No new runner while drawdown from peak marked equity ≥25% (half the
  50% guardrail cap).
- Never emits an order it cannot afford, sell-leg tx fee included.

Planned worst case is ~1.2–1.5 SOL of runner losses plus a few
hundredths of probe fees — far inside the drawdown cap. One +100% runner
at full stake pays for ~6 full stop-outs. This is a variance purchase for
the top-8 payout shape, not a claim of positive median edge: the most
likely outcome is still a small net loss.

## Dev-window results

`grade-local --driver process` on the kit's 24h dev dataset
(128,058 events), shipped parameters:

| Metric | Result |
|---|---|
| Net PnL | **−0.073 SOL** (90% interval −0.138 … −0.018) |
| Counted coins (≥0.01 SOL round trips) | **90** (bar: 20) |
| Max drawdown | **0.0094** (cap: 0.50) |
| Fills / round trips / win rate | 180 / 90 / 14.4% |
| Runner entries | 16 (stakes ~0.050–0.055 SOL, cap-bound at ~5 SOL reserve) |
| Fees | 0.049 SOL curve + 0.019 SOL tx |
| Determinism | two executions reproduced byte for byte |

Honest notes from tuning: the first parameter set (runner reserve floor
8 SOL, tighter probe filters) fired **zero runners** and only 10 counted
coins on dev — below the bar. Per the pre-set validation gates, exactly
the failing axes were loosened: runner floor 8→5 SOL (16 runner entries
afterwards) and the probe filters back to the breadth the bar needs
(90 counted). Runner stakes on dev are still cap-bound near the 5 SOL
floor (~0.05 SOL, not the 0.35 SOL target, which needs ~35 SOL of
reserve), so the dev tail is thinner than the design target; a final
window with stronger launches is where the runner tier earns its keep,
and a quiet final window degrades gracefully to probe-only.

## Files

- `main.ts` — entrypoint (runs `strategy.ts` on every batch).
- `strategy.ts` — the barbell probe+runner strategy and its parameters.
- `vendor/agentfun-bot.ts` — the kit's protocol shim (vendored SDK).
- `LICENSE` — MIT.

## Determinism

Pure function of the batches fed in: no clock, no randomness, no I/O,
iteration only over insertion-ordered maps. Two runs produce
byte-identical action logs (checked by `grade-local`, which executes the
bot twice).
