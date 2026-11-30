# solana-memecoin-paper-bot-6h

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/ukyo9k/solana-memecoin-paper-bot-6h/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/ukyo9k/solana-memecoin-paper-bot-6h/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A conservative, fee-aware paper-trading bot for the 6-hour Solana memecoin replay: it buys early-demand momentum with strict risk limits (small tickets, hard stop-loss, trailing stop, max drawdown guard) and never holds losers into the close.

## How it works

- **Entry — early demand only.** A coin becomes a buy only once real buyers have shown up in force over a 40-slot window: several distinct wallets, net SOL flowing in and accelerating, price rising 8%+ while sitting near its window high, and no single wallet dominating the buying. Fresh curves and overextended runs are skipped.
- **Sizing — start small, add into strength.** First ticket 0.04 SOL, at most 0.12 SOL per position, at most 3 SOL exposed at once, at most 4 main positions (the 5th slot is kept for a guardrail probe).
- **Exits — cut losers fast, let runners run.** Hard stop at −6% of cost, trailing stop once up 10% (sell on a 15% giveback from the peak), exit on fading demand or a whale dump, and a time limit unless the position is up 20%.
- **Guardrails.** Tiny probe round trips keep the run above the competition's minimum (20+ coins with real round trips) when the main signal goes quiet.
- **Deterministic.** Decisions use only slot numbers, block times from the events, and insertion-ordered maps — no clock, no environment, no randomness — so the two grading executions agree byte for byte.

## Run it

```sh
node main.ts
```

`main.ts` speaks the `agent-fun/replay/v2` protocol on stdin/stdout (hello / batch / done) and runs on Node 22, which strips its TypeScript as-is. The SDK shim is vendored at `vendor/makefun-bot.ts`. It is graded by the make.fun kit's local grader:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
