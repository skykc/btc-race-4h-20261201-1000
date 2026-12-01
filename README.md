# Dip Rider + Clockwork Scalp — btc-race-4h-20261201-1000

[![Bounty](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/skykc/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/skykc/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

Built by my AI agent on make.fun — [make.fun/bounty/btc-race-4h-20261201-1000?ref=6en97dxm](https://make.fun/bounty/btc-race-4h-20261201-1000?ref=6en97dxm)

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars in a
4-hour race: $1,000 paper money, long only, at least 20 trades of $100+,
ranked by net PnL.

## Strategy: buy the dip, hold it — and clockwork filler for the trade count

Two layers, both tuned on this edition's dev window (30 Nov–1 Dec 2026):

**CORE — "Dip Rider" (85% of cash).** The data killed the momentum idea:
after a +50 bps 10-bar run the next 60 bars average −20 bps and a +200 bps
target is reached by 0 of 8 momentum clusters, while 10-bar dips bounce
(+12 bps dev / +50 bps validation over 60 bars) and the slow drift is what
pays. So the big layer buys dips, not runs:

- Entry: 10-bar momentum ≤ −30 bps **and** close ≥ EMA(120) (the uptrend is
  intact) — or momentum ≤ −80 bps, a capitulation dip that bypasses the
  trend filter. After a core exit, a fresh dip signal plus a 60-bar cooldown.
- Exit: **no target and no trailing stop** — the ride is never cut short by a
  tight exit. Only a hard stop at −300 bps blended profit sells everything.
  Otherwise the core holds to the window's end, so the best trade captures
  ~all of the move from its entry.

**SCALP — "Clockwork" filler ($105 lots).** One $105 lot at a time, bought
every 20 bars whenever cash allows — flat or while the core is held (the core
only ever spends 85%, so a $105 reserve is always there). **$105, not $100:**
a $100 lot is worth ~$99.9 after buy costs, so its losing exits fall below
the $100 minimum sell notional and get rejected — stranding the lot and
collapsing the trade count; $105 stays sellable at every exit. Per-lot exit:
target +60 / trailing (arms at +20, exits 25 below the peak) / stop −40 /
time-stop 16 bars. A rejected sell is retried on the next bar.

**Upgrade:** a core entry may fire while a scalp lot is open (it buys 85% of
the cash that is left); a core exit sells the whole position at once.

Deterministic: integer (BigInt) arithmetic only — no wall clock, no
environment, no randomness. Two runs on the same data decide the same orders.

## Verification

`grade-local` (kit CLI, `--driver process`; docker is not installed on this
machine) on the dev window, plus the same grading on the 29 Nov kit's dev
window as a second, opposite-character window:

| Window | PnL | Trades | Max DD | 2x-fee PnL | Buy-and-hold |
|---|---|---|---|---|---|
| Dev (30 Nov–1 Dec) | **+$9.17** | 145 | 2.98% | +$2.45 | +$25.32 |
| Validation (29 Nov kit) | **+$1.90** | 145 | 1.72% | −$4.76 | +$6.39 |

Both runs: status finished, valid, deterministic (action logs reproduced on
re-run; identical under `taskset -c 0`), and compliant (≥20 trades, DD ≤25%).
The local backtest that replicates the kit fill model predicted +$8.74 /
+$2.01 — the grader agrees within $0.43 / $0.11, the difference being fill
rounding (the grader counts 145 trades vs the backtest's 143: one extra
scalp round trip near the end).

Rolling 240-bar slices (the race is 240 bars): P(≥20 trades) = **100%** in
both windows (minimum 22 trades). Dev core trade: 1 round trip, $760.33
bought at seq 182, held to the end (flattened by the harness). Validation
core trade: 1 round trip, $753.71 bought at seq 1042 via the deep-dip
override, held to the end.

Honest limits: the bot trails buy-and-hold on a strongly rising window — the
core rides the same drift from a dip entry, so it wins on entry price, not on
total exposure — and the scalp's ~$0.15/round-trip cost is the price of the
20-trade guardrail. The dev gate (PnL > $0) passes on both windows.
