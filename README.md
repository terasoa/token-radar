[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/terasoa/token-launch-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/terasoa/token-launch-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Lantern Radar

Lantern Radar ranks the protocols that record no token yet by
probability-weighted expected launch value (`conditional_value x token_odds`),
and answers whether farming a $1,000 ticket pays after gas, fees, forgone
yield, and friction. It reads a sealed DefiLlama snapshot (758 protocols,
fetched 14 Nov 2026), accounts for every protocol in the snapshot, scores all
198 launch candidates — the 40 on the watchlist plus 158 more — and hands in a
static dashboard (<54 KB total source): an evidence-first cover with
held-out metrics and cohort calibration, a sortable/filterable board with
P25–P75 bands and bootstrap P10–P90 rank ranges, browser-refitted curve
verification (`198/198`), netted farm verdicts, a detail drawer (value build,
odds basis, 8-step farm plan, sensitivity, nearest traded peers), a live weekly
rota, early finds, set-aside accounting, calibration views, and a model lab.

This is an entry for the [make.fun](https://make.fun/c/token-radar-01)
token-radar-01 bounty ($1,325, 10 paid places).

## Run

Node 22 or later, nothing to install — `main.ts` uses the standard library
only, and the dashboard is plain static files with no network requests.

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
# run the local verification suite (optionally pass SNAPSHOT_PATH=<snapshot.json>)
node --test test.ts
```

Run it twice and the outputs are byte-identical: the program is
deterministic, and the sealed snapshot never moves.

## The model (`lantern-5`)

Implied value on the board is a **probability-weighted expected launch value**,
not a promise, and never predicts whether or when a token is issued:

```text
conditional_value = curve(TVL) x growth
expected_value    = conditional_value x token_odds
```

### 1. Five-way size-curve contest

Five estimators are fitted on the 92 traded calibration comps passing the
watchlist exclusion rule and evaluated strictly out-of-sample on leave-one-out
(LOO, `n=92`) and pre-2024 time-split (`<2024-01-01` train -> `2024+` test,
`n=41`):

| Estimator | Formula / method | LOO miss | LOO <=3x | Time-split miss | TS <=3x |
|---|---|---:|---:|---:|---:|
| `flat` | median mcap/TVL (`x0.2293`) | x4.65 | 38.0% | x4.52 | 36.6% |
| `ols` | log-log OLS | x3.27 | 45.7% | x2.04 | 56.1% |
| `trimmed` *(chosen)* | OLS after 2.5 MAD-sigma trim | **x3.02** | **48.9%** | x2.75 | **58.5%** |
| `theil-sen` | median pairwise slope | x3.56 | 43.5% | x2.16 | 56.1% |
| `huber` | Huber IRLS (`k = 1.345 sigma`) | x3.40 | 44.6% | x2.42 | 56.1% |

### 2. Held-out value term gate

Optional tilts on top of the winning `trimmed` curve (`log10 mcap = 3.5116 + 0.4489 log10 TVL`)
were evaluated on both held-out LOO and pre-2024 time-split (with zero leakage
inside every fold). Only tilts that did not worsen both held-out tests were kept:

| Term | Status | LOO miss | LOO <=3x | LOO <=10x | Time-split miss | TS <=3x | TS <=10x |
|---|---|---:|---:|---:|---:|---:|---:|
| `curve` (baseline) | base | x3.02 | 48.9% (45/92) | 77.2% (71/92) | x2.75 | 58.5% (24/41) | 82.9% (34/41) |
| `growth` (7d TVL) | **kept** | **x2.77** | **51.1% (47/92)** | 77.2% (71/92) | **x2.64** | 58.5% (24/41) | 82.9% (34/41) |
| `category` (residual) | dropped | x3.20 | 47.8% (44/92) | 78.3% (72/92) | x2.52 | 58.5% (24/41) | 78.0% (32/41) |
| `season` (age) | dropped | x2.94 | 52.2% (48/92) | 77.2% (71/92) | x2.35 | 56.1% (23/41) | 75.6% (31/41) |
| `breadth` (chains) | dropped | x3.05 | 50.0% (46/92) | 77.2% (71/92) | x2.80 | 58.5% (24/41) | 80.5% (33/41) |

`category`, `season`, and `breadth` worsened held-out LOO miss (even at 0.5x
shrinkage), so they are dropped (`x1.00`) in `lantern-5`. Final conditional
value metrics: **LOO miss x2.77** (`47/92` = 51.1% <=3x, `71/92` = 77.2% <=10x),
**Time-split miss x2.64** (`24/41` = 58.5% <=3x, `34/41` = 82.9% <=10x).

### 3. Peer-record token odds & bands

A deterministic L2-regularized logistic model (`lambda = 6.0`) estimates the
probability that a comparable non-excluded protocol records a token (`n = 442`:
244 token-recording, 198 recording no token), using only TVL, listing age,
unknown-date flag, chain count, 7d TVL change, and shrunk category peer rate —
never `mcap_usd`, `gecko_id`, or `symbol` except as the binary label:

- **Held-out LOO (`n=442`)**: **AUC 0.7836**, **Brier 0.1878** (quartile predicted vs
  observed rates: Q1 `23.0%` vs `21.8%`, Q2 `46.6%` vs `46.9%`, Q3 `66.5%` vs
  `65.5%`, Q4 `84.5%` vs `86.5%`).
- **Time-split (`<2025-01-01` train `n=157` -> `2025+` test `n=226`)**: **AUC 0.6128**, **Brier 0.2289**.

Uncertainty uses the **P25–P75 band** from the final model's LOO residuals
(`x0.3844` to `x4.4859`) alongside P10–P90 rank ranges over 60 seeded bootstrap
curve refits.

## The farm verdict (expected-value basis)

Every farm is netted coherently on `expected_value = conditional_value x token_odds`
at a $1,000 ticket and a 10% depositor share, pro-rata on TVL:
`slice = 10% x expected_value x $1,000 / TVL`, selecting each protocol's
cheapest viable listed chain and deducting 5 on-chain transactions (2 setup,
1 mid-hold action, 2 claim/exit; passive hold checks incur no tx fees) at
$0.02 ultra-low L1 / $0.08 L2 / $1.50 Ethereum-or-Bitcoin gas per tx,
protocol fees (0.05%–0.15%), 2% annualized net forgone yield spread over
30–45 days, and $1.50 routing/approval friction. On this snapshot the
verdicts are **ROBUST 82, FARM 58, THIN 51, SKIP 7** (198 total, 140 paying):

- **ROBUST (82)** — net above $0 even at 0.5x expected value.
- **FARM (58)** — net above $0 at 1.0x expected value.
- **THIN (51)** — net above $0 only at the top of the P25–P75 band (`x4.49`).
- **SKIP (7)** — net at or below $0 even at the top of the P25–P75 band.

## Integrity accounting (758 / 758 protocols)

Every single protocol in the snapshot is accounted for in `radar.integrity`
with zero remainder (`198 + 92 + 324 + 144 + 0 = 758`):

- **Ranked board**: **198** protocols recording no token and passing the exclusion
  rule (**40/40** watchlist + 158 additional).
- **Traded calibration comps**: **92** token-recording protocols with positive
  TVL and market cap passing the exclusion rule.
- **Token-recording set aside**: **324** protocols (152 missing or non-positive
  market cap; 89 wrapped/staked/bridged product; 67 versioned pool; 14 exchange;
  2 wrapped/staked name).
- **No-token-recorded set aside**: **144** protocols (86 wrapped/staked/bridged
  product; 42 exchange; 11 versioned pool; 5 wrapped/staked name).
- **Remainder**: **0**.
