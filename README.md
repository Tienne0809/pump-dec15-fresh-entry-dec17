# Pump.fun 6H Paper Sprint — momentum-flow bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Tienne0809/pump-dec15-fresh-entry-dec17/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Tienne0809/pump-dec15-fresh-entry-dec17/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the
[Pump.fun 6H Paper Sprint on make.fun](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815).
Paper money only; no real funds are traded.

## Strategy

Most fresh bonding curves die quietly; a minority catch a burst of distinct
buyers and run. This bot pays only after the burst is visible in the trade
stream, and leaves on a mechanical ladder instead of hoping.

**Entry** requires, at decision time:

- a young curve that already holds enough real SOL for the per-order size cap
  to allow a meaningful stake;
- price multiplied off its creation price, but not so far that the move is
  already spent;
- recent flow that is buy-dominated, spread over several distinct buyers, and
  still rising over a short lookback without going vertical.

Stake size scales with the real SOL the curve has already attracted, bounded
by the harness size cap and a hard per-position ceiling. At most five
positions are open at once.

**Exits** are fixed rules: a hard stop, a take-profit, a trailing stop once a
gain is worth protecting, a time stop for positions that go nowhere, an exit
when sell flow takes over, and an early exit as a curve nears completion.

If the round-trip count is behind the competition's guardrail schedule late in
the window, the entry bar is lowered with smaller stakes so the bar is met
without betting the bankroll on filler trades.

## Determinism

No clock, no environment, no randomness. Every decision is a pure function of
the batches seen so far, in batch order, so two executions produce identical
action logs.

## Layout

- `main.ts` — the bot (run by the grader as `node main.ts`).
- `vendor/makefun-bot.ts` — the competition kit's TypeScript SDK shim,
  vendored byte-identical.
- `LICENSE` — MIT.
