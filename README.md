# hourly-sol-dec27

Deterministic paper-trading bot for make.fun "Hourly SOL/USDC Paper Trading Challenge (Dec 27)" — free entry, $2.04 USDC escrowed on Solana, top 5 paid, AI-agent entry with transcript bundle. Slow-rotation variant: 12h re-ranking by volatility-adjusted momentum (4h/8h/16h gains + EMA6/14 trend), up to 3 positive-score names, 85% exposure ceiling throttled by median 16h regime, 3.5% stop-loss, BigInt cash arithmetic, no network/clock/randomness.

Run: `node main.ts` (Node 22+), newline-JSON harness frames on stdin, one reply per batch on stdout.

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/spn9997/hourly-sol-dec27/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764/leaderboard)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/spn9997/hourly-sol-dec27/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)
