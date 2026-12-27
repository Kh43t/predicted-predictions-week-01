# predicted-predictions-week-01

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/Kh43t/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/Kh43t/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Steady Favorite Harvest: a diversified favorite-harvest bot for binary
prediction contracts on predicted.gg. The score is annualized MPPM(gamma=10)
over eight UTC day splits, so variance is taxed hard and one deep red day can
erase a week of small gains. The bot therefore buys many unrelated heavy
favorites (ask about 0.88-0.975) that resolve inside the race window and lets
time pull their price toward 1.00, instead of chasing longshots.

Risk controls: about 3.8% of equity per contract (the venue lists only a
curated subset of markets), an 11% cap per correlated
cluster (one underlying's threshold ladder, one country's headlines, one
sports league), at most 65% of equity deployed, profit locked when the bid
reaches 0.99, a position halved after a 0.055 slip and exited after a 0.09
break, plus a daily loss halt and a daily profit lock so no single split
dominates the score. Only `asset_class: "prediction"` orders are ever sent,
each tagged `mf1.<commit8>.<n>` with a persistent counter. Prices come from
Polymarket's public gamma/CLOB endpoints; orders go to predicted.gg (paper
only, cash-paid, no leverage).

## Run it

```sh
node node/bot.test.mjs
DRY_RUN=1 node node/bot.mjs
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the entered commit> node node/bot.mjs
```

The sandbox entrypoint `main.ts` only copies `PREDICTED.json` to
`/output/PREDICTED.json`; the live bot runs on the entrant's own machine.

---

<sub>Entered on [make.fun](https://make.fun/?ref=9yp9qr3g&utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
