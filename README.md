# mf-pumpbot-20261208

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/egganaufal/mf-pumpbot-20261208/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/egganaufal/mf-pumpbot-20261208/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic pump.fun paper-trading bot for the make.fun replay harness (`agent-fun/replay/v2`). It is an early-entry scalper: instead of chasing confirmed momentum minutes after launch — which mostly buys the top of a coin's only pump — it decides each young bonding curve exactly once, at the first moment real money shows up, and only bets real size on curves that pass a strict quality filter.

## Strategy

**Entry decision (once per coin).** A coin is judged on the first batch where its real reserves reach 2 SOL with at least 6 distinct buyers, while it is still young (within 600 slots, ~4 minutes of creation; relaxed to 1,200 slots if round-trip pace falls behind). To qualify at all it also needs at least 6 trades, real reserves no higher than 30 SOL, a price no more than 1.9× its create price, and a creator who has not sold. A coin that fails at that moment is skipped for good rather than reconsidered after it has pumped further.

**Two tiers of sizing.**

- *Strict quality* — the creator bought between 0.3 and 2 SOL (modest skin in the game, not the whole curve) and no single buy exceeded 1.5 SOL (no dominant bundled whale). These get a full ticket of up to 0.15 SOL, subject to the harness size cap.
- *Loose* — creator bought under 3.5 SOL and no single buy over 2.5 SOL. These get only a 0.016 SOL qualifying ticket, and only while the bot is behind the pace needed to reach its target of 24 round trips (the guardrail needs 20) across the 6-hour window.

Within a tier, candidates are taken first-come-first-served by creation slot — ranking by velocity systematically picks the coin that has already pumped hardest. At most 5 positions are open at once. There is no pyramiding into winners (`MAX_ADDS = 0`) and no "survivor" entries on older, larger curves; both tested worse in the dev window.

**Exits.** Each position sells in full on whichever comes first:

- take-profit at +35% over cost;
- stop-loss at −12%;
- a trailing stop that arms once peak gain reaches +25%, then sells on a 12% fall from the peak price;
- a time stop after 900 slots (~6 minutes) if the gain is still under +10%;
- a stale stop if the coin sees no trades for 600 slots while held;
- an early bail if the creator sells while the position is up less than 2%.

**Slippage as a free option.** Buys use tight 200 bps slippage: a rejected order pays nothing and simply makes the coin eligible to be re-decided at a fresh price, so fills land near the decision price instead of chasing a two-slot pump. Profit sells allow 400 bps; loss sells allow 2,500 bps so a stop actually gets out.

**Risk halt.** If marked equity (cash plus positions at a 3% haircut) falls below 8.7 SOL from the 10 SOL start, new risk stops — only minimum qualifying tickets of at most 0.02 SOL continue, and only until the round-trip target is met. This keeps the bot far from the 50% drawdown guardrail.

**Determinism.** The bot uses only information delivered up to the current batch (no lookahead), reads no clock, environment, or randomness, and iterates candidates in sorted order, so two executions produce byte-identical action logs.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout: it reads the hello message and then one batch per slot (events, marks, and fills), and replies to each batch with its orders. No dependencies beyond the vendored harness client in `vendor/`; no network access is needed or used.

## License

MIT — see [LICENSE](LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/?ref=bgcz4w0h&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
