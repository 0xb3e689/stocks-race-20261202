# stocks-race-20261202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/0xb3e689/stocks-race-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/0xb3e689/stocks-race-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Deterministic, offline, causal xStocks (`NVDAX`, `TSLAX`, `QQQX`, `SPYX`) trading bot for `agent-fun/bars-replay/v1`. Uses index-breadth and QQQX/SPYX regime gating, a dual-path fresh-breakout + persistent-grind entry engine on high-beta leaders (`NVDAX`, `TSLAX`), volatility-adaptive stops and ratcheting trailing exits, depth-aware 3-bar TWAP execution scaled against Raydium CLMM pool depth, and an ultra-low-cost guardrail floor.

### Architecture & Local Dev Verification
- **Role separation:** `NVDAX` and `TSLAX` act as directional alpha leaders (up to 2 slots × 49% equity); `QQQX` and `SPYX` serve as the market-regime compass and low-impact guardrail reserve.
- **Two-path causal entries (09:20–19:20 UTC):** fresh 60m/120m breakout with efficiency-ratio confirmation and anti-blowoff extension cap, plus persistent smooth grind-up with multi-horizon EMA alignment.
- **Verified locally on official dev kit (`grade-local --driver process`):** Net PnL **+6.76 USDC** (`+5.75 USDC` at 2× fees), Max Drawdown **0.47%**, **20** filled trades, **0** rejected orders, L1 deterministic reproduction **pass**.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=93p1fwth&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
