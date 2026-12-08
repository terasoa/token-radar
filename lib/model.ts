// Lantern Radar's model (lantern-5): one sealed snapshot in, one ranked board out.
//
// The board ranks the protocols that record no token yet and pass the same
// exclusion rule the watchlist uses (no exchange, no versioned pool, no
// wrapped / staked / bridged product, no exchange-branded name). Everything
// else is set aside with its reason, and every protocol in the snapshot is
// accounted for in the integrity summary.
//
// Conditional launch value is fitted on the traded protocols that pass the
// exclusion rule across five size-curve candidates:
//
//   flat      a single median mcap / TVL multiple for every protocol
//   ols       log-log OLS of market cap on TVL: log10(mcap) = a + b log10(TVL)
//   trimmed   the same curve after dropping comps more than 2.5 MAD-sigmas
//   theil-sen median pairwise slope with median residual intercept
//   huber     Huber IRLS robust log-log regression (k = 1.345 x MAD-sigma)
//
// Optional value tilts (growth, category, season, breadth) are each tested
// on two held-out evaluations (leave-one-out and pre-2024 time-split). A
// tilt is kept only if it does not worsen both held-out tests; otherwise it
// is shrunk or dropped and reported honestly.
//
// Peer-record token odds are fitted by L2-regularized logistic regression
// on comparable non-excluded protocols using only non-leaking snapshot
// fields (TVL, age, listing-date availability, chain breadth, 7d TVL change,
// and shrunk category peer rate). Rows are ranked by probability-weighted
// expected launch value (conditional_value x token_odds), and farm economics
// are netted coherently on that expected-value basis with P25-P75 LOO bands.
//
// Everything here is deterministic: fixed sort orders with slug tie-breaks,
// no clock, no randomness. Two runs write the same bytes.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  farm_chain: string;
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** The median of a non-empty list, deterministic. */
export function median(values: number[]): number {
  const t = [...values].sort((a, b) => a - b);
  const mid = Math.floor(t.length / 2);
  return t.length % 2 === 1 ? t[mid]! : (t[mid - 1]! + t[mid]!) / 2;
}

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
/** Categories that are a wrapped, staked or bridged product of a token that already trades. */
const PRODUCT_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
/** Exchange names a protocol must not begin with. */
const EXCHANGE_NAMES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
/** A whole word in a name that marks a wrapped or staked product. */
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

/**
 * Why a protocol is set aside from the launch board, or null when it is a
 * launch candidate: pre-token and none of the watchlist rule's exclusions.
 * The same rule keeps the watchlist's floor honest and keeps the fitted
 * curve's comps clean: a wrapped product of a traded token is not a token
 * that does not exist yet.
 */
export function exclusionReason(p: SnapshotProtocol): string | null {
  if (p.category === 'CEX') return 'exchange';
  if (VERSIONED.test(p.name)) return 'versioned pool of another protocol';
  if (PRODUCT_CATEGORIES.has(p.category ?? '')) return 'wrapped / staked / bridged product';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped / staked name';
  if (EXCHANGE_NAMES.some((e) => p.name.startsWith(e))) return 'exchange-branded';
  return null;
}

/** A launch candidate: pre-token and nothing in the exclusion rule catches it. */
export function isBoardCandidate(p: SnapshotProtocol): boolean {
  return isPreToken(p) && exclusionReason(p) === null;
}

/** A traded protocol the curve may learn from: a token, a TVL, and no exclusion. */
export function isComp(p: SnapshotProtocol): boolean {
  return !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && exclusionReason(p) === null;
}

// ---------------------------------------------------------------- the fit

/** One comp as the fit sees it: log10 TVL against log10 market cap. */
export interface FitPoint {
  x: number;
  y: number;
  slug: string;
  listed_at: string | null;
  protocol: SnapshotProtocol;
}

/** A fitted size curve: log10(mcap) = intercept + slope x log10(TVL). */
export interface Curve {
  kind: 'flat' | 'ols' | 'trimmed' | 'theil-sen' | 'huber';
  intercept: number;
  slope: number;
  /** The median mcap / TVL multiple, for the flat candidate only. */
  multiple: number;
}

/** A curve's prediction for a TVL, in dollars. */
export function curveValue(curve: Curve, tvl: number): number {
  if (curve.kind === 'flat') return curve.multiple * tvl;
  return Math.pow(10, curve.intercept + curve.slope * Math.log10(tvl));
}

/** Weighted least squares on log-log points. */
function wls(points: FitPoint[], weights: number[]): { intercept: number; slope: number } {
  let sw = 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < points.length; i++) {
    const w = weights[i]!;
    sw += w;
    sx += w * points[i]!.x;
    sy += w * points[i]!.y;
  }
  if (sw === 0) return { intercept: 0, slope: 0 };
  const mx = sx / sw;
  const my = sy / sw;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < points.length; i++) {
    const w = weights[i]!;
    const dx = points[i]!.x - mx;
    sxx += w * dx * dx;
    sxy += w * dx * (points[i]!.y - my);
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  return { intercept: my - slope * mx, slope };
}

/** Least squares on log-log points. */
function ols(points: FitPoint[]): { intercept: number; slope: number } {
  return wls(
    points,
    points.map(() => 1),
  );
}

/** Huber IRLS robust log-log regression with MAD scale and k = 1.345 x sigma. */
function huber(points: FitPoint[]): { intercept: number; slope: number } {
  if (points.length < 3) return ols(points);
  let fit = ols(points);
  for (let iter = 0; iter < 25; iter++) {
    const residuals = points.map((q) => q.y - (fit.intercept + fit.slope * q.x));
    const med = median(residuals);
    const mad = median(residuals.map((r) => Math.abs(r - med))) * 1.4826;
    const scale = Math.max(1e-6, mad);
    const k = 1.345 * scale;
    const weights = residuals.map((r) => {
      const ar = Math.abs(r);
      return ar <= k ? 1 : k / ar;
    });
    const next = wls(points, weights);
    if (Math.abs(next.intercept - fit.intercept) < 1e-9 && Math.abs(next.slope - fit.slope) < 1e-9) {
      fit = next;
      break;
    }
    fit = next;
  }
  return fit;
}

/** The median pairwise slope, with the intercept as the median residual: the robust candidate. */
function theilSen(points: FitPoint[]): { intercept: number; slope: number } {
  const slopes: number[] = [];
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const dx = points[j]!.x - points[i]!.x;
      if (Math.abs(dx) > 1e-9) slopes.push((points[j]!.y - points[i]!.y) / dx);
    }
  }
  const slope = slopes.length > 0 ? median(slopes) : 0;
  return { intercept: median(points.map((q) => q.y - slope * q.x)), slope };
}

/** Held-out error stats from log10 residuals. */
function errorStats(absLogErrors: number[]): { miss: number; within3: number; within10: number } {
  if (absLogErrors.length === 0) return { miss: 1, within3: 0, within10: 0 };
  const log3 = Math.log10(3);
  const log10 = 1;
  let within3 = 0;
  let within10 = 0;
  for (const e of absLogErrors) {
    if (e <= log3 + 1e-12) within3++;
    if (e <= log10 + 1e-12) within10++;
  }
  return { miss: Math.pow(10, median(absLogErrors)), within3, within10 };
}

/** Held-out leave-one-out metrics for a curve kind. */
export function looEval(kind: Curve['kind'], points: FitPoint[]): { miss: number; within3: number; within10: number } {
  const errors: number[] = [];
  for (let i = 0; i < points.length; i++) {
    const train = points.filter((_, j) => j !== i);
    const curve = fitProcedure(kind, train);
    errors.push(Math.abs(points[i]!.y - Math.log10(curveValue(curve, Math.pow(10, points[i]!.x)))));
  }
  return errorStats(errors);
}

/** The median miss (as a multiple, 1 = exact) of leaving each point out in turn and refitting. */
export function looMiss(kind: Curve['kind'], points: FitPoint[]): number {
  return looEval(kind, points).miss;
}

/** Held-out time-split metrics (fit pre-2024, test 2024+) for a curve kind. */
export function timeSplitEval(
  kind: Curve['kind'],
  points: FitPoint[],
): { miss: number; within3: number; within10: number; testCount: number } | null {
  const train = points.filter((q) => q.listed_at !== null && q.listed_at < '2024-01-01');
  const test = points.filter((q) => q.listed_at !== null && q.listed_at >= '2024-01-01');
  if (train.length < 10 || test.length < 5) return null;
  const curve = fitProcedure(kind, train);
  const errors = test.map((q) => Math.abs(q.y - Math.log10(curveValue(curve, Math.pow(10, q.x)))));
  return { ...errorStats(errors), testCount: test.length };
}

/** The median miss of fitting on pre-2024 protocols and testing the newer ones. */
export function timeSplitMiss(kind: Curve['kind'], points: FitPoint[]): number | null {
  return timeSplitEval(kind, points)?.miss ?? null;
}

/** One trim pass: an OLS, then drop the points further than 2.5 MAD-sigmas from it. */
function trimOutliers(points: FitPoint[]): FitPoint[] {
  if (points.length < 10) return points;
  const first = ols(points);
  const residuals = points.map((q) => q.y - (first.intercept + first.slope * q.x));
  const med = median(residuals);
  const mad = median(residuals.map((r) => Math.abs(r - med))) * 1.4826;
  if (mad === 0) return points;
  return points.filter((_, i) => Math.abs(residuals[i]!) <= 2.5 * mad);
}

/**
 * Fit one candidate kind on these points, the candidate's own way: the
 * trimmed candidate trims first (inside every refit, so its leave-one-out
 * miss is earned on points it never saw trimmed away).
 */
export function fitProcedure(kind: Curve['kind'], points: FitPoint[]): Curve {
  if (kind === 'trimmed') {
    const f = ols(trimOutliers(points));
    return { kind, intercept: f.intercept, slope: f.slope, multiple: 0 };
  }
  return fitCurve(kind, points);
}

/** Fit one candidate kind on these points. */
export function fitCurve(kind: Curve['kind'], points: FitPoint[]): Curve {
  if (kind === 'flat') {
    return { kind, intercept: 0, slope: 0, multiple: median(points.map((q) => Math.pow(10, q.y) / Math.pow(10, q.x))) };
  }
  if (kind === 'theil-sen') {
    const f = theilSen(points);
    return { kind, intercept: f.intercept, slope: f.slope, multiple: 0 };
  }
  if (kind === 'huber') {
    const f = huber(points);
    return { kind, intercept: f.intercept, slope: f.slope, multiple: 0 };
  }
  const f = ols(points);
  return { kind, intercept: f.intercept, slope: f.slope, multiple: 0 };
}

/** One candidate's held-out backtest line, as the page publishes it. */
export interface CandidateReport {
  kind: Curve['kind'];
  intercept: number;
  slope: number;
  multiple: number;
  loo_miss: number;
  time_split_miss: number | null;
  within_3x: number;
  within_10x: number;
  ts_within_3x: number;
  ts_within_10x: number;
  ts_test_count: number;
  chosen: boolean;
}

/** Held-out test of an optional value term (or baseline curve). */
export interface TermTestReport {
  term: 'curve' | 'growth' | 'category' | 'season' | 'breadth';
  status: 'base' | 'kept' | 'shrunk' | 'dropped';
  weight_scale: number;
  loo_miss: number;
  loo_within_3x: number;
  loo_within_10x: number;
  time_split_miss: number | null;
  ts_within_3x: number;
  ts_within_10x: number;
  note: string;
}

/** Which optional value terms survived the two held-out tests, and at what scale. */
export interface ActiveTerms {
  growth: number;
  category: number;
  season: number;
  breadth: number;
}

/** Calibration bin for the peer-record token odds model. */
export interface OddsCalibrationBin {
  label: string;
  count: number;
  pred_mean: number;
  obs_rate: number;
}

/** Logistic peer-record odds model trained only on non-leaking snapshot fields. */
export interface OddsModel {
  comparable_count: number;
  token_count: number;
  no_token_count: number;
  base_rate: number;
  lambda: number;
  feature_names: string[];
  weights: number[];
  category_logit: Record<string, number>;
  category_peers: Record<string, { n: number; token: number }>;
  loo_auc: number;
  loo_brier: number;
  ts_cutoff: string;
  ts_train_count: number;
  ts_test_count: number;
  ts_auc: number;
  ts_brier: number;
  calibration_bins: OddsCalibrationBin[];
}

/** Mutually exclusive, exhaustive accounting across every protocol in the snapshot. */
export interface IntegritySummary {
  total: number;
  accounted: number;
  matches_total: boolean;
  ranked: number;
  watchlist: number;
  non_watchlist: number;
  traded_comps: number;
  traded_set_aside: number;
  traded_set_aside_by_reason: Record<string, number>;
  no_token_set_aside: number;
  no_token_set_aside_by_reason: Record<string, number>;
  remainder: number;
}

/** The fitted model: the chosen curve, its rivals, term gate, odds model, and P25-P75 band. */
export interface FittedModel {
  chosen: Curve;
  candidates: CandidateReport[];
  comps: number;
  trimmed_comps: number;
  dropped_comps: number;
  ts_test_count: number;
  active_terms: ActiveTerms;
  term_tests: TermTestReport[];
  category_factor: Record<string, number>;
  band_lo: number;
  band_hi: number;
  residual_q25: number;
  residual_q75: number;
  loo_miss: number;
  time_split_miss: number | null;
  within_3x: number;
  within_10x: number;
  ts_within_3x: number;
  ts_within_10x: number;
  odds: OddsModel;
}

/** Compute shrunk log-residual category factors from a training set and curve. */
function fitCategoryFactors(train: FitPoint[], curve: Curve, priorWeight: number): Record<string, number> {
  const trimmed = trimOutliers(train);
  const byCategory = new Map<string, number[]>();
  for (const q of trimmed) {
    const key = q.protocol.category ?? 'Uncategorised';
    const list = byCategory.get(key) ?? [];
    list.push(q.y - Math.log10(curveValue(curve, Math.pow(10, q.x))));
    byCategory.set(key, list);
  }
  const out: Record<string, number> = {};
  for (const [key, list] of [...byCategory.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const shrunk = median(list) * (list.length / (list.length + priorWeight));
    out[key] = round4(Math.pow(10, Math.max(-0.301, Math.min(0.301, shrunk))));
  }
  return out;
}

/** Apply active term scales to a protocol for conditional launch value. */
function applyTerms(
  p: SnapshotProtocol,
  asOf: string,
  curveUsd: number,
  categoryFactor: Record<string, number>,
  terms: ActiveTerms,
  constants: ModelConstants,
): {
  conditional: number;
  category_factor: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  breadth_multiplier: number;
  growth_pct: number;
  age: number | null;
} {
  const age = ageDays(asOf, p.listed_at);
  const rawCat = terms.category > 0 ? (categoryFactor[p.category ?? 'Uncategorised'] ?? 1) : 1;
  const catFactor = terms.category > 0 ? round4(Math.pow(rawCat, terms.category)) : 1;
  const rawGrowth = finite(p.change_7d, 0);
  const growthPct = Math.min(constants.growth_cap, Math.max(constants.growth_floor, rawGrowth));
  const rawGrowthSlope = growthPct >= 0 ? constants.growth_weight : constants.loss_weight;
  const growthMult = 1 + terms.growth * rawGrowthSlope * (growthPct / 100);
  const rawMat =
    age === null
      ? constants.unknown_age_factor
      : constants.maturity_floor + (Math.min(Math.max(age, 0), constants.maturity_days) / constants.maturity_days) * constants.maturity_range;
  const maturityMult = 1 + terms.season * (rawMat - 1);
  const breadthMult = 1 + terms.breadth * constants.breadth_per_chain * Math.min(Math.max(p.chains.length - 1, 0), constants.breadth_max_chains);
  const conditional = Math.max(1, Math.round(curveUsd * catFactor * growthMult * maturityMult * breadthMult));
  return {
    conditional,
    category_factor: catFactor,
    growth_multiplier: round4(growthMult),
    maturity_multiplier: round4(maturityMult),
    breadth_multiplier: round4(breadthMult),
    growth_pct: growthPct,
    age,
  };
}

/** Evaluate a candidate set of active terms on both LOO and pre-2024 time-split (zero leakage). */
function evaluateTerms(
  kind: Curve['kind'],
  all: FitPoint[],
  asOf: string,
  terms: ActiveTerms,
): {
  loo_miss: number;
  loo_within_3x: number;
  loo_within_10x: number;
  loo_residuals: number[];
  time_split_miss: number | null;
  ts_within_3x: number;
  ts_within_10x: number;
} {
  const looResiduals: number[] = [];
  const looAbs: number[] = [];
  for (let i = 0; i < all.length; i++) {
    const q = all[i]!;
    const train = all.filter((_, j) => j !== i);
    const curve = fitProcedure(kind, train);
    const cats = terms.category > 0 ? fitCategoryFactors(train, curve, terms.category < 1 ? 8 : 4) : {};
    const pred = applyTerms(q.protocol, asOf, curveValue(curve, Math.pow(10, q.x)), cats, terms, MODEL).conditional;
    const res = q.y - Math.log10(pred);
    looResiduals.push(res);
    looAbs.push(Math.abs(res));
  }
  const looStats = errorStats(looAbs);

  const tr = all.filter((q) => q.listed_at !== null && q.listed_at < '2024-01-01');
  const te = all.filter((q) => q.listed_at !== null && q.listed_at >= '2024-01-01');
  if (tr.length < 10 || te.length < 5) {
    return {
      loo_miss: round4(looStats.miss),
      loo_within_3x: looStats.within3,
      loo_within_10x: looStats.within10,
      loo_residuals: looResiduals,
      time_split_miss: null,
      ts_within_3x: 0,
      ts_within_10x: 0,
    };
  }
  const cTs = fitProcedure(kind, tr);
  const catsTs = terms.category > 0 ? fitCategoryFactors(tr, cTs, terms.category < 1 ? 8 : 4) : {};
  const tsAbs = te.map((q) => {
    const pred = applyTerms(q.protocol, asOf, curveValue(cTs, Math.pow(10, q.x)), catsTs, terms, MODEL).conditional;
    return Math.abs(q.y - Math.log10(pred));
  });
  const tsStats = errorStats(tsAbs);
  return {
    loo_miss: round4(looStats.miss),
    loo_within_3x: looStats.within3,
    loo_within_10x: looStats.within10,
    loo_residuals: looResiduals,
    time_split_miss: round4(tsStats.miss),
    ts_within_3x: tsStats.within3,
    ts_within_10x: tsStats.within10,
  };
}

/** ROC AUC computed deterministically from predictions and binary labels. */
function binaryAuc(preds: number[], labels: number[]): number {
  let pos = 0;
  let neg = 0;
  let wins = 0;
  for (let i = 0; i < preds.length; i++) {
    if (labels[i] === 1) pos++;
    else neg++;
  }
  if (pos === 0 || neg === 0) return 0.5;
  for (let i = 0; i < preds.length; i++) {
    if (labels[i] !== 1) continue;
    for (let j = 0; j < preds.length; j++) {
      if (labels[j] !== 0) continue;
      if (preds[i]! > preds[j]!) wins += 1;
      else if (preds[i]! === preds[j]!) wins += 0.5;
    }
  }
  return wins / (pos * neg);
}

/** Brier score (mean squared probability error). */
function brierScore(preds: number[], labels: number[]): number {
  if (preds.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < preds.length; i++) sum += (preds[i]! - labels[i]!) ** 2;
  return sum / preds.length;
}

/** Fit L2-regularized logistic regression on comparable protocols (no mcap/gecko/symbol leakage). */
function fitOddsCore(
  train: SnapshotProtocol[],
  asOf: string,
  lambda: number,
  warmStart?: number[],
  maxIter = 15,
): {
  weights: number[];
  category_logit: Record<string, number>;
  category_peers: Record<string, { n: number; token: number }>;
  base_rate: number;
  predict: (p: SnapshotProtocol) => number;
} {
  const n = train.length;
  const posCount = train.reduce((a, p) => a + (isPreToken(p) ? 0 : 1), 0);
  const baseRate = Math.max(0.01, Math.min(0.99, posCount / Math.max(1, n)));
  const baseLogit = Math.log(baseRate / (1 - baseRate));

  const byCat = new Map<string, { n: number; token: number }>();
  for (const p of train) {
    const key = p.category ?? 'Uncategorised';
    const cur = byCat.get(key) ?? { n: 0, token: 0 };
    cur.n++;
    if (!isPreToken(p)) cur.token++;
    byCat.set(key, cur);
  }
  const categoryLogit: Record<string, number> = {};
  const categoryPeers: Record<string, { n: number; token: number }> = {};
  for (const [k, c] of [...byCat.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const smoothed = (c.token + 10 * baseRate) / (c.n + 10);
    categoryLogit[k] = Math.log(smoothed / (1 - smoothed)) - baseLogit;
    categoryPeers[k] = c;
  }

  const features = (p: SnapshotProtocol): number[] => {
    const tvl = Math.log10(Math.max(1, p.tvl_usd)) - 8;
    const age = ageDays(asOf, p.listed_at);
    const ageY = age === null ? 2.0 : Math.min(age, 1825) / 365;
    const noDate = age === null ? 1 : 0;
    const chains = Math.log1p(Math.min(10, Math.max(0, p.chains.length - 1)));
    const growth = p.change_7d === null ? 0 : Math.min(100, Math.max(-50, p.change_7d)) / 100;
    const cat = categoryLogit[p.category ?? 'Uncategorised'] ?? 0;
    return [1, tvl, ageY, noDate, chains, growth, cat];
  };

  const X = train.map(features);
  const Y = train.map((p) => (isPreToken(p) ? 0 : 1));
  const d = 7;
  const w = warmStart ? [...warmStart] : new Array<number>(d).fill(0);
  if (!warmStart) w[0] = baseLogit;

  for (let it = 0; it < maxIter; it++) {
    const grad = new Array<number>(d).fill(0);
    const H = Array.from({ length: d }, () => new Array<number>(d).fill(0));
    for (let i = 0; i < X.length; i++) {
      const xi = X[i]!;
      let z = 0;
      for (let j = 0; j < d; j++) z += w[j]! * xi[j]!;
      const p = 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
      const wt = Math.max(1e-6, p * (1 - p));
      const err = p - Y[i]!;
      for (let j = 0; j < d; j++) {
        grad[j] = grad[j]! + err * xi[j]!;
        for (let k = 0; k < d; k++) H[j]![k] = H[j]![k]! + wt * xi[j]! * xi[k]!;
      }
    }
    for (let j = 1; j < d; j++) {
      grad[j] = grad[j]! + lambda * w[j]!;
      H[j]![j] = H[j]![j]! + lambda;
    }
    const A = H.map((row, r) => [...row, grad[r]!]);
    for (let col = 0; col < d; col++) {
      let piv = col;
      for (let r = col + 1; r < d; r++) if (Math.abs(A[r]![col]!) > Math.abs(A[piv]![col]!)) piv = r;
      const tmp = A[col]!;
      A[col] = A[piv]!;
      A[piv] = tmp;
      const diag = Math.abs(A[col]![col]!) < 1e-12 ? 1e-12 : A[col]![col]!;
      for (let r = col + 1; r < d; r++) {
        const f = A[r]![col]! / diag;
        for (let c = col; c <= d; c++) A[r]![c] = A[r]![c]! - f * A[col]![c]!;
      }
    }
    const step = new Array<number>(d).fill(0);
    for (let r = d - 1; r >= 0; r--) {
      let sum = A[r]![d]!;
      for (let c = r + 1; c < d; c++) sum -= A[r]![c]! * step[c]!;
      const diag = Math.abs(A[r]![r]!) < 1e-12 ? 1e-12 : A[r]![r]!;
      step[r] = sum / diag;
      w[r] = w[r]! - step[r]!;
    }
    if (step.every((v) => Math.abs(v) < 1e-7)) break;
  }

  return {
    weights: w,
    category_logit: categoryLogit,
    category_peers: categoryPeers,
    base_rate: baseRate,
    predict(p: SnapshotProtocol): number {
      const f = features(p);
      let z = 0;
      for (let j = 0; j < d; j++) z += w[j]! * f[j]!;
      return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
    },
  };
}

/** Predict peer-record token odds from a serialized OddsModel. */
export function predictOdds(p: SnapshotProtocol, asOf: string, odds: OddsModel): number {
  const tvl = Math.log10(Math.max(1, p.tvl_usd)) - 8;
  const age = ageDays(asOf, p.listed_at);
  const ageY = age === null ? 2.0 : Math.min(age, 1825) / 365;
  const noDate = age === null ? 1 : 0;
  const chains = Math.log1p(Math.min(10, Math.max(0, p.chains.length - 1)));
  const growth = p.change_7d === null ? 0 : Math.min(100, Math.max(-50, p.change_7d)) / 100;
  const cat = odds.category_logit[p.category ?? 'Uncategorised'] ?? 0;
  const f = [1, tvl, ageY, noDate, chains, growth, cat];
  let z = 0;
  for (let j = 0; j < f.length; j++) z += odds.weights[j]! * f[j]!;
  return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
}

/** Fit the peer-record odds model and run both held-out LOO and pre-2025 time-split validation. */
export function fitOddsModel(snapshot: Snapshot): OddsModel {
  const peers = snapshot.protocols
    .filter((p) => exclusionReason(p) === null)
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const lambda = 6.0;
  const full = fitOddsCore(peers, snapshot.as_of, lambda);
  const labels = peers.map((p) => (isPreToken(p) ? 0 : 1));
  const looPreds = peers.map((_, i) => {
    const train = peers.filter((__, j) => j !== i);
    return fitOddsCore(train, snapshot.as_of, lambda, full.weights, 10).predict(peers[i]!);
  });
  const looAuc = binaryAuc(looPreds, labels);
  const looBrier = brierScore(looPreds, labels);

  const sortedByPred = looPreds.map((pred, i) => ({ pred, label: labels[i]! })).sort((a, b) => a.pred - b.pred);
  const calibrationBins: OddsCalibrationBin[] = [];
  for (let q = 0; q < 4; q++) {
    const lo = Math.floor((q * sortedByPred.length) / 4);
    const hi = Math.floor(((q + 1) * sortedByPred.length) / 4);
    const slice = sortedByPred.slice(lo, hi);
    const predMean = slice.reduce((a, x) => a + x.pred, 0) / Math.max(1, slice.length);
    const obsRate = slice.reduce((a, x) => a + x.label, 0) / Math.max(1, slice.length);
    calibrationBins.push({
      label: `Q${q + 1}`,
      count: slice.length,
      pred_mean: round4(predMean),
      obs_rate: round4(obsRate),
    });
  }

  const tsCutoff = '2025-01-01';
  const trTs = peers.filter((p) => p.listed_at !== null && p.listed_at < tsCutoff);
  const teTs = peers.filter((p) => p.listed_at !== null && p.listed_at >= tsCutoff);
  let tsAuc = 0.5;
  let tsBrier = 0;
  if (trTs.length >= 20 && teTs.length >= 10) {
    const tsFit = fitOddsCore(trTs, snapshot.as_of, lambda);
    const tsPreds = teTs.map((p) => tsFit.predict(p));
    const tsLabels = teTs.map((p) => (isPreToken(p) ? 0 : 1));
    tsAuc = binaryAuc(tsPreds, tsLabels);
    tsBrier = brierScore(tsPreds, tsLabels);
  }

  const roundedCat: Record<string, number> = {};
  for (const [k, v] of Object.entries(full.category_logit)) roundedCat[k] = round4(v);
  const tokenCount = peers.filter((p) => !isPreToken(p)).length;
  return {
    comparable_count: peers.length,
    token_count: tokenCount,
    no_token_count: peers.length - tokenCount,
    base_rate: round4(full.base_rate),
    lambda,
    feature_names: ['intercept', 'log10_tvl_centered', 'age_years', 'unknown_age', 'log_chains', 'growth_7d', 'category_logit'],
    weights: full.weights.map(round4),
    category_logit: roundedCat,
    category_peers: full.category_peers,
    loo_auc: round4(looAuc),
    loo_brier: round4(looBrier),
    ts_cutoff: tsCutoff,
    ts_train_count: trTs.length,
    ts_test_count: teTs.length,
    ts_auc: round4(tsAuc),
    ts_brier: round4(tsBrier),
    calibration_bins: calibrationBins,
  };
}

/** Fit all five curve candidates, gate value terms on held-out tests, and fit peer-record token odds. */
export function fitModel(snapshot: Snapshot): FittedModel {
  const compProtocols = snapshot.protocols.filter(isComp);
  const all: FitPoint[] = compProtocols
    .map((p) => ({ x: Math.log10(p.tvl_usd), y: Math.log10(p.mcap_usd!), slug: p.slug, listed_at: p.listed_at, protocol: p }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const trimmed = trimOutliers(all);

  const kinds: Curve['kind'][] = ['flat', 'ols', 'trimmed', 'theil-sen', 'huber'];
  const reports: CandidateReport[] = kinds.map((kind) => {
    const curve = fitProcedure(kind, all);
    const loo = looEval(kind, all);
    const ts = timeSplitEval(kind, all);
    return {
      kind,
      intercept: round4(curve.intercept),
      slope: round4(curve.slope),
      multiple: round4(curve.multiple),
      loo_miss: round4(loo.miss),
      time_split_miss: ts === null ? null : round4(ts.miss),
      within_3x: loo.within3,
      within_10x: loo.within10,
      ts_within_3x: ts === null ? 0 : ts.within3,
      ts_within_10x: ts === null ? 0 : ts.within10,
      ts_test_count: ts === null ? 0 : ts.testCount,
      chosen: false,
    };
  });
  // Lowest LOO wins; a tie inside 0.02 goes to the better time-split.
  const ranked = [...reports].sort((a, b) => {
    if (Math.abs(a.loo_miss - b.loo_miss) > 0.02) return a.loo_miss - b.loo_miss;
    const ta = a.time_split_miss ?? 99;
    const tb = b.time_split_miss ?? 99;
    return ta - tb || (a.kind < b.kind ? -1 : 1);
  });
  const winner = ranked[0]!;
  winner.chosen = true;
  const chosen: Curve = fitProcedure(winner.kind, all);

  // Two-test held-out gate for optional value tilts: retain only terms that do not worsen both LOO and time-split.
  const active: ActiveTerms = { growth: 0, category: 0, season: 0, breadth: 0 };
  let curEval = evaluateTerms(chosen.kind, all, snapshot.as_of, active);
  const termTests: TermTestReport[] = [
    {
      term: 'curve',
      status: 'base',
      weight_scale: 1,
      loo_miss: curEval.loo_miss,
      loo_within_3x: curEval.loo_within_3x,
      loo_within_10x: curEval.loo_within_10x,
      time_split_miss: curEval.time_split_miss,
      ts_within_3x: curEval.ts_within_3x,
      ts_within_10x: curEval.ts_within_10x,
      note: `${chosen.kind} log-log size curve baseline`,
    },
  ];
  const candidateTerms: Array<{ key: keyof ActiveTerms; label: string }> = [
    { key: 'growth', label: '7d TVL momentum tilt' },
    { key: 'category', label: 'shrunk category log-residual' },
    { key: 'season', label: 'listing-age seasoning tilt' },
    { key: 'breadth', label: 'multi-chain breadth tilt' },
  ];
  const passesBoth = (next: ReturnType<typeof evaluateTerms>, prev: ReturnType<typeof evaluateTerms>): boolean =>
    next.loo_miss <= prev.loo_miss + 1e-9 &&
    (next.time_split_miss === null || prev.time_split_miss === null || next.time_split_miss <= prev.time_split_miss + 1e-9);

  for (const { key, label } of candidateTerms) {
    const fullSpec: ActiveTerms = { ...active, [key]: 1 };
    const fullEval = evaluateTerms(chosen.kind, all, snapshot.as_of, fullSpec);
    if (passesBoth(fullEval, curEval)) {
      active[key] = 1;
      curEval = fullEval;
      termTests.push({
        term: key,
        status: 'kept',
        weight_scale: 1,
        loo_miss: fullEval.loo_miss,
        loo_within_3x: fullEval.loo_within_3x,
        loo_within_10x: fullEval.loo_within_10x,
        time_split_miss: fullEval.time_split_miss,
        ts_within_3x: fullEval.ts_within_3x,
        ts_within_10x: fullEval.ts_within_10x,
        note: `Retained (${label}): improved or held both LOO and time-split miss`,
      });
      continue;
    }
    const shrunkSpec: ActiveTerms = { ...active, [key]: 0.5 };
    const shrunkEval = evaluateTerms(chosen.kind, all, snapshot.as_of, shrunkSpec);
    if (passesBoth(shrunkEval, curEval)) {
      active[key] = 0.5;
      curEval = shrunkEval;
      termTests.push({
        term: key,
        status: 'shrunk',
        weight_scale: 0.5,
        loo_miss: shrunkEval.loo_miss,
        loo_within_3x: shrunkEval.loo_within_3x,
        loo_within_10x: shrunkEval.loo_within_10x,
        time_split_miss: shrunkEval.time_split_miss,
        ts_within_3x: shrunkEval.ts_within_3x,
        ts_within_10x: shrunkEval.ts_within_10x,
        note: `Shrunk to 0.5x (${label}): full weight worsened held-out error`,
      });
      continue;
    }
    const failedLoo = fullEval.loo_miss > curEval.loo_miss + 1e-9;
    const failedTs = fullEval.time_split_miss !== null && curEval.time_split_miss !== null && fullEval.time_split_miss > curEval.time_split_miss + 1e-9;
    const which = failedLoo && failedTs ? 'both LOO and time-split' : failedLoo ? 'LOO miss' : 'time-split miss';
    termTests.push({
      term: key,
      status: 'dropped',
      weight_scale: 0,
      loo_miss: fullEval.loo_miss,
      loo_within_3x: fullEval.loo_within_3x,
      loo_within_10x: fullEval.loo_within_10x,
      time_split_miss: fullEval.time_split_miss,
      ts_within_3x: fullEval.ts_within_3x,
      ts_within_10x: fullEval.ts_within_10x,
      note: `Dropped (${label}): worsened ${which} even after 0.5x shrinkage`,
    });
  }

  const categoryFactor = active.category > 0 ? fitCategoryFactors(all, chosen, active.category < 1 ? 8 : 4) : {};

  // P25-P75 value band from the final accepted model's own LOO residuals.
  const looResiduals = [...curEval.loo_residuals].sort((a, b) => a - b);
  const qAt = (p: number): number => looResiduals[Math.min(looResiduals.length - 1, Math.floor(p * looResiduals.length))]!;
  const residualQ25 = qAt(0.25);
  const residualQ75 = qAt(0.75);
  const odds = fitOddsModel(snapshot);

  return {
    chosen,
    candidates: reports,
    comps: all.length,
    trimmed_comps: trimmed.length,
    dropped_comps: all.length - trimmed.length,
    ts_test_count: winner.ts_test_count,
    active_terms: active,
    term_tests: termTests,
    category_factor: categoryFactor,
    band_lo: round4(Math.pow(10, residualQ25)),
    band_hi: round4(Math.pow(10, residualQ75)),
    residual_q25: round4(residualQ25),
    residual_q75: round4(residualQ75),
    loo_miss: curEval.loo_miss,
    time_split_miss: curEval.time_split_miss,
    within_3x: curEval.loo_within_3x,
    within_10x: curEval.loo_within_10x,
    ts_within_3x: curEval.ts_within_3x,
    ts_within_10x: curEval.ts_within_10x,
    odds,
  };
}

// ---------------------------------------------------------------- the score

/** The model's constants, as the dashboard states them. */
export interface ModelConstants {
  growth_weight: number;
  loss_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_factor: number;
  breadth_per_chain: number;
  breadth_max_chains: number;
}

export const MODEL: ModelConstants = {
  growth_weight: 0.5,
  loss_weight: 0.75,
  growth_floor: -50,
  growth_cap: 100,
  maturity_floor: 0.7,
  maturity_range: 0.3,
  maturity_days: 1095,
  unknown_age_factor: 0.85,
  breadth_per_chain: 0.02,
  breadth_max_chains: 5,
};

/** The model's version label: the dashboard names it and the README quotes it. */
export const MODEL_VERSION = 'lantern-5';

/** The conditional launch value and probability-weighted expected value for one protocol. */
export function impliedValue(
  p: SnapshotProtocol,
  asOf: string,
  model: FittedModel,
  constants: ModelConstants = MODEL,
  curveOverride?: Curve,
): {
  implied: number;
  conditional: number;
  token_odds: number;
  curve_usd: number;
  category_factor: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  breadth_multiplier: number;
  growth_pct: number;
  age: number | null;
} {
  const curveUsd = curveValue(curveOverride ?? model.chosen, p.tvl_usd);
  const t = applyTerms(p, asOf, curveUsd, model.category_factor, model.active_terms, constants);
  const tokenOdds = predictOdds(p, asOf, model.odds);
  const implied = Math.max(1, Math.round(t.conditional * tokenOdds));
  return {
    implied,
    conditional: t.conditional,
    token_odds: round4(tokenOdds),
    curve_usd: Math.round(curveUsd),
    category_factor: t.category_factor,
    growth_multiplier: t.growth_multiplier,
    maturity_multiplier: t.maturity_multiplier,
    breadth_multiplier: t.breadth_multiplier,
    growth_pct: t.growth_pct,
    age: t.age,
  };
}

/** One row of board.json: the ranked board's row (ranked by probability-weighted expected value). */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  farm_chain: string;
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  conditional_value_usd: number;
  token_odds: number;
  band_lo_usd: number;
  band_hi_usd: number;
  rank_lo: number;
  rank_hi: number;
  verdict: string;
  slice_usd: number;
  costs_usd: number;
  net_usd: number;
  net_per_hour_usd: number;
  break_even_usd: number;
  hold_days: number;
  hours: number;
  gas_usd: number;
  fees_usd: number;
  forgone_usd: number;
  watchlist: boolean;
  model: {
    curve_usd: number;
    category_factor: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    breadth_multiplier: number;
    age_days: number | null;
    conditional_value_usd: number;
    token_odds: number;
  };
  farm_steps: string[];
}

/** A live-token protocol: it already trades, so the board shows the market's own value, not a model's. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  farm_chain: string;
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** One set-aside protocol and why the board does not rank it. */
export interface SetAsideRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  reason: string;
}

/** One traded comp the curve was fitted on, with its own residual. */
export interface CalibrationRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  mcap_usd: number;
  curve_usd: number;
  miss: number;
}

/** Everything the dashboard needs: the board, the live set, the set-aside, integrity, and the model. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  value_basis: string;
  model: FittedModel;
  model_constants: ModelConstants;
  model_version: string;
  integrity: IntegritySummary;
  watchlist: string[];
  watchlist_size: number;
  board_size: number;
  live_size: number;
  set_aside_size: number;
  verdict_counts: Record<string, number>;
  early_slugs: string[];
  rows: BoardRow[];
  live: LiveRow[];
  set_aside: SetAsideRow[];
  calibration: CalibrationRow[];
}

/** How many live-token protocols the Live tab carries, by market cap. */
export const LIVE_ROWS = 24;

/** A seeded PRNG: deterministic across runs (mulberry32). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * P10-P90 rank ranges over seeded bootstrap refits of the chosen curve: the
 * odds and active tilts stay fixed while the curve is refitted 60 times,
 * measuring rank sensitivity to size-curve sampling noise.
 */
function bootstrapRankRanges(
  snapshot: Snapshot,
  model: FittedModel,
  scored: { p: SnapshotProtocol }[],
): Map<string, { lo: number; hi: number }> {
  const comps: FitPoint[] = snapshot.protocols
    .filter(isComp)
    .map((p) => ({ x: Math.log10(p.tvl_usd), y: Math.log10(p.mcap_usd!), slug: p.slug, listed_at: p.listed_at, protocol: p }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const rng = mulberry32(20261114);
  const REFITS = 60;
  const ranks = new Map<string, number[]>();
  for (const s of scored) ranks.set(s.p.slug, []);
  for (let k = 0; k < REFITS; k++) {
    const sample: FitPoint[] = [];
    for (let i = 0; i < comps.length; i++) sample.push(comps[Math.floor(rng() * comps.length)]!);
    const curve = fitProcedure(model.chosen.kind, sample);
    const rescored = scored
      .map((s) => ({ slug: s.p.slug, implied: impliedValue(s.p, snapshot.as_of, model, MODEL, curve).implied }))
      .sort((a, b) => b.implied - a.implied || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    rescored.forEach((r, i) => ranks.get(r.slug)!.push(i + 1));
  }
  const out = new Map<string, { lo: number; hi: number }>();
  for (const [slug, list] of ranks) {
    const sorted = [...list].sort((a, b) => a - b);
    out.set(slug, {
      lo: sorted[Math.floor(0.1 * (sorted.length - 1))]!,
      hi: sorted[Math.floor(0.9 * (sorted.length - 1))]!,
    });
  }
  return out;
}

/** The protocols the board ranks, strongest expected value first, with ranks 1..n. */
export function buildBoard(
  snapshot: Snapshot,
  model: FittedModel,
  economics: (p: SnapshotProtocol, implied: number) => { farmChain: string; verdict: string; slice: number; costs: number; net: number; netPerHour: number; breakEven: number; holdDays: number; hours: number; gas: number; fees: number; forgone: number },
  steps: (p: SnapshotProtocol, age: number | null, holdDays: number) => string[],
): BoardRow[] {
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = snapshot.protocols.find((x) => x.slug === slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  for (const p of snapshot.protocols) {
    if (!chosen.has(p.slug) && isBoardCandidate(p)) chosen.set(p.slug, p);
  }
  const scored = [...chosen.values()].map((p) => ({ p, v: impliedValue(p, snapshot.as_of, model) }));
  scored.sort((a, b) => b.v.implied - a.v.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  const ranges = bootstrapRankRanges(snapshot, model, scored);
  return scored.map((s, i) => {
    const e = economics(s.p, s.v.implied);
    const bandLo = Math.max(1, Math.round(s.v.implied * model.band_lo));
    const bandHi = Math.max(bandLo, Math.round(s.v.implied * model.band_hi));
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      farm_chain: e.farmChain,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      age_days: s.v.age,
      implied_value_usd: s.v.implied,
      conditional_value_usd: s.v.conditional,
      token_odds: s.v.token_odds,
      band_lo_usd: bandLo,
      band_hi_usd: bandHi,
      rank_lo: ranges.get(s.p.slug)!.lo,
      rank_hi: ranges.get(s.p.slug)!.hi,
      verdict: e.verdict,
      slice_usd: e.slice,
      costs_usd: e.costs,
      net_usd: e.net,
      net_per_hour_usd: e.netPerHour,
      break_even_usd: e.breakEven,
      hold_days: e.holdDays,
      hours: e.hours,
      gas_usd: e.gas,
      fees_usd: e.fees,
      forgone_usd: e.forgone,
      watchlist: snapshot.watchlist.includes(s.p.slug),
      model: {
        curve_usd: s.v.curve_usd,
        category_factor: s.v.category_factor,
        growth_pct: s.v.growth_pct,
        growth_multiplier: s.v.growth_multiplier,
        maturity_multiplier: s.v.maturity_multiplier,
        breadth_multiplier: s.v.breadth_multiplier,
        age_days: s.v.age,
        conditional_value_usd: s.v.conditional,
        token_odds: s.v.token_odds,
      },
      farm_steps: steps(s.p, s.v.age, e.holdDays),
    };
  });
}

/** Account for every single protocol in the snapshot with mutually exclusive buckets. */
export function integritySummary(snapshot: Snapshot, board: BoardRow[]): IntegritySummary {
  const rankedSlugs = new Set(board.map((r) => r.slug));
  const watchlistSlugs = new Set(snapshot.watchlist);
  let watchlist = 0;
  let nonWatchlist = 0;
  let tradedComps = 0;
  let tradedSetAside = 0;
  const tradedByReason: Record<string, number> = {};
  let noTokenSetAside = 0;
  const noTokenByReason: Record<string, number> = {};
  let remainder = 0;

  for (const p of snapshot.protocols) {
    if (rankedSlugs.has(p.slug)) {
      if (watchlistSlugs.has(p.slug)) watchlist++;
      else nonWatchlist++;
      continue;
    }
    if (isComp(p)) {
      tradedComps++;
      continue;
    }
    if (!isPreToken(p)) {
      tradedSetAside++;
      const ex = exclusionReason(p);
      const reason = ex !== null ? `excluded (${ex})` : p.tvl_usd <= 0 ? 'non-positive TVL' : 'missing or non-positive market cap';
      tradedByReason[reason] = (tradedByReason[reason] ?? 0) + 1;
      continue;
    }
    const ex = exclusionReason(p);
    if (ex !== null) {
      noTokenSetAside++;
      noTokenByReason[ex] = (noTokenByReason[ex] ?? 0) + 1;
    } else {
      remainder++;
    }
  }
  const sortRecord = (rec: Record<string, number>): Record<string, number> =>
    Object.fromEntries(Object.entries(rec).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)));

  const ranked = watchlist + nonWatchlist;
  const accounted = ranked + tradedComps + tradedSetAside + noTokenSetAside + remainder;
  return {
    total: snapshot.protocols.length,
    accounted,
    matches_total: accounted === snapshot.protocols.length,
    ranked,
    watchlist,
    non_watchlist: nonWatchlist,
    traded_comps: tradedComps,
    traded_set_aside: tradedSetAside,
    traded_set_aside_by_reason: sortRecord(tradedByReason),
    no_token_set_aside: noTokenSetAside,
    no_token_set_aside_by_reason: sortRecord(noTokenByReason),
    remainder,
  };
}

/** The live-token protocols, by market cap, for the dashboard's Live tab. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d }));
}

/** Every pre-token protocol the board sets aside, with its reason, biggest first. */
export function setAsideRows(snapshot: Snapshot): SetAsideRow[] {
  return snapshot.protocols
    .filter((p) => isPreToken(p) && !isBoardCandidate(p))
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, reason: exclusionReason(p) ?? 'set aside' }));
}

/** The comps the curve was fitted on, with each one's miss against the curve. */
export function calibrationRows(snapshot: Snapshot, model: FittedModel): CalibrationRow[] {
  return snapshot.protocols
    .filter(isComp)
    .map((p) => {
      const curve = curveValue(model.chosen, p.tvl_usd);
      const miss = Math.max(curve / p.mcap_usd!, p.mcap_usd! / curve);
      return { slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd!, curve_usd: Math.round(curve), miss: round4(miss) };
    })
    .sort((a, b) => b.miss - a.miss || (a.slug < b.slug ? -1 : 1));
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(
  snapshot: Snapshot,
  model: FittedModel,
  economics: (p: SnapshotProtocol, implied: number) => { farmChain: string; verdict: string; slice: number; costs: number; net: number; netPerHour: number; breakEven: number; holdDays: number; hours: number; gas: number; fees: number; forgone: number },
  steps: (p: SnapshotProtocol, age: number | null, holdDays: number) => string[],
): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot, model, economics, steps);
  const live = liveRows(snapshot);
  const setAside = setAsideRows(snapshot);
  const calibration = calibrationRows(snapshot, model);
  const integrity = integritySummary(snapshot, board);
  const verdictCounts: Record<string, number> = {};
  for (const r of board) verdictCounts[r.verdict] = (verdictCounts[r.verdict] ?? 0) + 1;
  const early = board
    .filter((r) => (r.age_days !== null && r.age_days <= 180) || (r.change_7d !== null && r.change_7d > 20))
    .map((r) => r.slug);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    value_basis: 'probability-weighted expected launch value (conditional_value_usd * token_odds)',
    model,
    model_constants: MODEL,
    model_version: MODEL_VERSION,
    integrity,
    watchlist: snapshot.watchlist,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    live_size: live.length,
    set_aside_size: setAside.length,
    verdict_counts: verdictCounts,
    early_slugs: early,
    rows: board,
    live,
    set_aside: setAside,
    calibration,
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.trim().length < 20 || s.trim().length > 600) return `${r.slug} has a farm step of ${s.trim().length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
