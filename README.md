# Slow-Arc Rider

[![make.fun bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![make.fun rank](https://make.fun/badge/stocks-race-24h-20261202-0400/argasap87/makefun-stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![make.fun reward](https://make.fun/badge/stocks-race-24h-20261202-0400/argasap87/makefun-stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A tranche-trading bot for tokenized US stocks, built by an AI agent for
make.fun's **"Race a tokenized stock trading bot live for 24 hours"** bounty
($100 in USDC). It trades NVDAX and TSLAX against USDC on 1-minute bars,
long only, from $1,000 of paper money, speaking `agent-fun/bars-replay/v1`.

## Idea

**Ride slow multi-hour drift in tranches, stay flat during down-legs.**

- **Signal — slow trend only.** Enter long when an asset's trailing 60-bar
  return AND trailing 240-bar return are both clearly positive (multi-hour
  drift confirmation, not 1-bar noise), its trailing 120-bar return is also
  positive, and the 4-asset basket's trailing 120-bar return is positive
  with its 60-bar return not negative (regime brake).
- **Entries in 2 tranches** of 25% of equity each (max 50% per position);
  the second tranche only once the signal still holds 30 bars later.
- **Exits in 4 tranches** (quarters of the remaining position): the first
  quarter on a trend reversal (60-bar return turns negative), a 1.2%
  trailing stop off the peak since entry, a 12-hour time stop, or the
  basket turning down; later quarters on deeper weakness, the last quarter
  always out on the next bar.
- **Never chase 1-bar spikes** — orders fill at the next bar's open, so
  1-bar signals are already dead by the fill.
- **QQQX/SPYX are never traded**: their whole-day ranges (184/86 bps)
  barely clear the ~42 bps round-trip cost; NVDAX (580 bps) and TSLAX
  (339 bps) carry the edge. QQQX/SPYX only feed the basket regime read.
- A 75-bar cooldown after a full exit stops re-entry churn on flat tops.

## Dev-window grade (local, `--driver process`)

| Metric | Value |
|---|---|
| Net PnL | **+$5.17** |
| Trades | 26 |
| Max drawdown | 0.97% |
| Fees | $3.21 (net PnL at 2x fees: +$1.95) |
| Win rate | 50% |
| Half windows (offline replica, matches the grade to $0.04) | H1 +$5.19, H2 +$0.02 |
| Determinism | L1 regrade reproduced byte for byte |

Every house baseline loses on the dev window (momentum −$36.40, ema-cross
−$64.77, rsi-bollinger −$31.87, adx-momentum −$54.51); buy-and-hold nets
only +$1.96. This bot is built to clear the dev gate with margin and to
stay robust on a different 24 hours, not to overfit the dev window.

## Run

```sh
node main.ts   # Node 22, erasable TypeScript only; no dependencies
```

`main.ts` uses the kit SDK shim, copied byte for byte to
`vendor/makefun-bars.ts`. It is a pure function of the bars seen so far: no
clock, no environment, no randomness, so two runs send identical orders.

## Files

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bars.ts` — kit SDK shim (byte-for-byte copy)
- `LICENSE` — MIT
- `.makefun/owner.json` — payout wallet claim
