[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/terasoa/token-launch-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/terasoa/token-launch-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Lantern Radar

Lantern Radar ranks the protocols that record no token yet by what a launch
would be worth, and answers the question the ranking alone cannot: does
farming it at a $1,000 ticket actually pay? It reads a sealed DefiLlama
snapshot (758 protocols, fetched 14 Nov 2026), scores all 198 launch
candidates — the 40 on the watchlist plus 158 more, above and below the
$50M floor — and hands in a static dashboard: a sortable, filterable board
with a P10–P90 band and a rank range per row, netted farm verdicts, a detail
view for every protocol with its value breakdown and farm plan, a weekly
rota that spends a budget on the best net per hands-on hour, early finds, a
set-aside list, a calibration tab, and a model lab that publishes the contest
between four estimators.

This is an entry for the [make.fun](https://make.fun/c/token-radar-01)
token-radar-01 bounty ($1,325, 10 paid places).

## Run

Node 22 or later, nothing to install — `main.ts` uses the standard library
only, and the dashboard is plain static files with no network requests.

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
# then serve out/ and open out/dashboard/
python3 -m http.server --directory out 8080
```

Run it twice and the outputs are byte-identical: the program is
deterministic, and the sealed snapshot never moves.

## The model (lantern-1)

Implied value is the model's claim, not a promise, and it never predicts
whether or when a token is issued:

```text
implied = curve(TVL) x category x growth x season x breadth
```

The curve is not asserted — it is chosen. Four estimators are fitted on the
traded protocols that pass the board's own exclusion rule (92 comps, 3
outliers trimmed at 2.5 MAD-sigmas) and judged by leave-one-out median
miss: a flat median multiple, a log-log OLS curve, the trimmed OLS curve,
and a Theil–Sen median slope. The winner is the lowest leave-one-out miss,
ties broken by the time-split miss (fit pre-2024, tested on newer tokens).
The page publishes the whole contest, so the choice can be checked.

- **curve** — `10^(a + b x log10(TVL))` with the winner's fitted `a` and `b`;
  a slope under 1 compresses big TVL, which is what the traded tokens show.
- **category** — the shrunk median residual of the curve in that category,
  clamped to x0.5–x2; 1 when a category has no traded comp.
- **growth** — `1 + 0.5 x clamp(change_7d, -50, 100) / 100`, with a fall
  penalised 1.5x.
- **season** — `0.7 + 0.3 x min(age_days, 1095) / 1095`; an unknown listing
  date scores 0.85. Older without a token reads as more due, never as a
  promise.
- **breadth** — `1 + 0.02 x min(chains - 1, 5)`.

Uncertainty is the comps' own miss: the P10–P90 band comes from the
leave-one-out residuals, and a row's rank range is its P10–P90 rank over 60
seeded bootstrap refits of the curve.

## The farm verdict

Every farm is netted at a $1,000 ticket and a 10% airdrop share to
depositors, pro-rata on TVL: `slice = 10% x implied x $1,000 / TVL`, minus
chain gas (9 transactions), protocol fees, 4% forgone yield over the hold,
and $5 of friction for bridging, approvals and failed transactions. On this
snapshot the verdicts come out ROBUST 49, FARM 46, THIN 99, SKIP 4.

- **ROBUST** — net above $0 even if the launch comes in at half the implied value.
- **FARM** — net above $0 at the implied value.
- **THIN** — net above $0 only at the top of the P10–P90 band.
- **SKIP** — net below $0 even there.

The giants fail this test on purpose: at $1,000 a $2.7B protocol's slice is
a few dollars against Ethereum gas, while a small protocol on a cheap chain
pays. The weekly rota is built on the same arithmetic: it spends a reader's
budget and hours on the best net per hands-on hour, one farm per chain
first, so a single chain's gas spike cannot eat the week.

## The board, and what is set aside

The board holds 198 rows: every protocol that records no token and passes
the watchlist rule's exclusions (no exchange, no versioned pool, no
wrapped / staked / bridged product, no exchange-branded name), including
all 40 watchlist slugs. The dashboard sets the rest apart instead of
hiding them: 144 pre-token protocols are listed with their reason, and the
traded protocols appear in the calibration tab at their real market caps,
never mixed into the ranking.
