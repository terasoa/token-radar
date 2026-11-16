// Lantern Radar's model (lantern-1): one sealed snapshot in, one ranked board out.
//
// The board ranks the protocols that record no token yet and pass the same
// exclusion rule the watchlist uses (no exchange, no versioned pool, no
// wrapped / staked / bridged product, no exchange-branded name). Everything
// else is set aside with its reason, and the traded protocols are shown
// apart as the market's own values, never mixed into the ranking.
//
// The implied value is fitted, not asserted. Four candidate estimators are
// fitted on the traded protocols that pass the same exclusion rule, and the
// page publishes the contest between them:
//
//   flat      a single median mcap / TVL multiple for every protocol
//   curve     log-log OLS of market cap on TVL: log10(mcap) = a + b log10(TVL)
//   trimmed   the same curve after dropping comps more than 2.5 MAD-sigmas
//             from it (outliers are real tokens; they just should not steer)
//   theil-sen a median pairwise slope, the robust-regression candidate
//
// The winner is the lowest leave-one-out median miss, ties broken by the
// time-split miss (fit on protocols listed before 2024, tested on the newer
// ones). No protocol name is ever special-cased: the same function scores
// every row, and the category factor is a shrunk median of the curve's own
// residuals, computed from the snapshot at run time.
//
//   implied = curve(TVL) x category x growth x season x breadth
//
//   curve    = 10^(a + b x log10(TVL))              the fitted size curve
//   category = 10^(shrunk median residual)         per-category, clamped to x0.5..x2
//   growth   = 1 + 0.5 x clamp(change_7d, -50, 100) / 100, losses counted 1.5x
//   season   = 0.7 + 0.3 x min(age_days, 1095) / 1095 (unknown age: 0.85)
//   breadth  = 1 + 0.02 x min(chains - 1, 5)
//
// Uncertainty is the comps' own miss: the P10-P90 band comes from the
// leave-one-out residuals, and a row's rank range is its P10-P90 rank over
// 60 seeded bootstrap refits of the curve. A wide band is the honest width
// of a market where the curve typically misses a traded token by ~3x.
//
// Everything here is deterministic: fixed sort orders with slug tie-breaks,
// no clock, no randomness. Two runs write the same bytes.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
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
}

/** A fitted size curve: log10(mcap) = intercept + slope x log10(TVL). */
export interface Curve {
  kind: 'flat' | 'ols' | 'trimmed' | 'theil-sen';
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

/** Least squares on log-log points. */
function ols(points: FitPoint[]): { intercept: number; slope: number } {
  const n = points.length;
  const mx = points.reduce((a, q) => a + q.x, 0) / n;
  const my = points.reduce((a, q) => a + q.y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (const q of points) {
    sxx += (q.x - mx) ** 2;
    sxy += (q.x - mx) * (q.y - my);
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  return { intercept: my - slope * mx, slope };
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

/** The median miss (as a multiple, 1 = exact) of leaving each point out in turn and refitting. */
export function looMiss(kind: Curve['kind'], points: FitPoint[]): number {
  const errors: number[] = [];
  for (let i = 0; i < points.length; i++) {
    const train = points.filter((_, j) => j !== i);
    const curve = fitProcedure(kind, train);
    errors.push(Math.abs(points[i]!.y - Math.log10(curveValue(curve, Math.pow(10, points[i]!.x)))));
  }
  return Math.pow(10, median(errors));
}

/** The median miss of fitting on pre-2024 protocols and testing the newer ones. */
export function timeSplitMiss(kind: Curve['kind'], points: FitPoint[]): number | null {
  const train = points.filter((q) => q.listed_at !== null && q.listed_at < '2024-01-01');
  const test = points.filter((q) => q.listed_at !== null && q.listed_at >= '2024-01-01');
  if (train.length < 10 || test.length < 5) return null;
  const curve = fitProcedure(kind, train);
  return Math.pow(10, median(test.map((q) => Math.abs(q.y - Math.log10(curveValue(curve, Math.pow(10, q.x)))))));
}

/** One trim pass: an OLS, then drop the points further than 2.5 MAD-sigmas from it. */
function trimOutliers(points: FitPoint[]): FitPoint[] {
  if (points.length < 10) return points;
  const first = ols(points);
  const residuals = points.map((q) => q.y - (first.intercept + first.slope * q.x));
  const mad = median(residuals.map((r) => Math.abs(r - median(residuals)))) * 1.4826;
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
  const f = ols(points);
  return { kind, intercept: f.intercept, slope: f.slope, multiple: 0 };
}

/** One candidate's backtest line, as the page publishes it. */
export interface CandidateReport {
  kind: Curve['kind'];
  intercept: number;
  slope: number;
  multiple: number;
  loo_miss: number;
  time_split_miss: number | null;
  within_3x: number;
  within_10x: number;
  chosen: boolean;
}

/** The fitted model: the chosen curve, its rivals, its category factors and its band. */
export interface FittedModel {
  chosen: Curve;
  candidates: CandidateReport[];
  comps: number;
  trimmed_comps: number;
  dropped_comps: number;
  category_factor: Record<string, number>;
  band_lo: number;
  band_hi: number;
  residual_q10: number;
  residual_q90: number;
  loo_miss: number;
  time_split_miss: number | null;
  within_3x: number;
  within_10x: number;
}

/** Fit all four candidates on the comps and pick the winner by LOO. */
export function fitModel(snapshot: Snapshot): FittedModel {
  const compProtocols = snapshot.protocols.filter(isComp);
  const all: FitPoint[] = compProtocols
    .map((p) => ({ x: Math.log10(p.tvl_usd), y: Math.log10(p.mcap_usd!), slug: p.slug, listed_at: p.listed_at }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  // One trim pass for the category factors and the band: an OLS on every
  // comp, then drop the points further than 2.5 MAD-sigmas from it. The
  // contest itself is leave-one-out on ALL comps, trimming inside each fold.
  const trimmed = trimOutliers(all);

  const kinds: Curve['kind'][] = ['flat', 'ols', 'trimmed', 'theil-sen'];
  const reports: CandidateReport[] = kinds.map((kind) => {
    const curve = fitProcedure(kind, all);
    const loo = looMiss(kind, all);
    const ts = timeSplitMiss(kind, all);
    let within3 = 0;
    let within10 = 0;
    for (const q of all) {
      const miss = Math.max(curveValue(curve, Math.pow(10, q.x)) / Math.pow(10, q.y), Math.pow(10, q.y) / curveValue(curve, Math.pow(10, q.x)));
      if (miss <= 3) within3++;
      if (miss <= 10) within10++;
    }
    return {
      kind,
      intercept: round4(curve.intercept),
      slope: round4(curve.slope),
      multiple: round4(curve.multiple),
      loo_miss: round4(loo),
      time_split_miss: ts === null ? null : round4(ts),
      within_3x: within3,
      within_10x: within10,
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

  // Category factors: the shrunk median residual of the chosen curve, per
  // category, clamped to x0.5..x2 in the page's units (a factor of 1 when a
  // category has no traded comp at all).
  const byCategory = new Map<string, number[]>();
  for (const q of trimmed) {
    const p = compProtocols.find((c) => c.slug === q.slug)!;
    const key = p.category ?? 'Uncategorised';
    const list = byCategory.get(key) ?? [];
    list.push(q.y - Math.log10(curveValue(chosen, Math.pow(10, q.x))));
    byCategory.set(key, list);
  }
  const categoryFactor: Record<string, number> = {};
  for (const [key, list] of [...byCategory.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const shrunk = median(list) * (list.length / (list.length + 4));
    categoryFactor[key] = round4(Math.pow(10, Math.max(-0.301, Math.min(0.301, shrunk))));
  }

  // The band: the 10th and 90th percentiles of the chosen procedure's own
  // leave-one-out residuals over all comps, as multipliers on the value.
  const looResiduals = all
    .map((q, i) => {
      const train = all.filter((_, j) => j !== i);
      const curve = fitProcedure(chosen.kind, train);
      return q.y - Math.log10(curveValue(curve, Math.pow(10, q.x)));
    })
    .sort((a, b) => a - b);
  const qAt = (p: number): number => looResiduals[Math.min(looResiduals.length - 1, Math.floor(p * looResiduals.length))]!;
  const residualQ10 = qAt(0.1);
  const residualQ90 = qAt(0.9);

  return {
    chosen,
    candidates: reports,
    comps: all.length,
    trimmed_comps: trimmed.length,
    dropped_comps: all.length - trimmed.length,
    category_factor: categoryFactor,
    band_lo: round4(Math.pow(10, residualQ10)),
    band_hi: round4(Math.pow(10, residualQ90)),
    residual_q10: round4(residualQ10),
    residual_q90: round4(residualQ90),
    loo_miss: winner.loo_miss,
    time_split_miss: winner.time_split_miss,
    within_3x: winner.within_3x,
    within_10x: winner.within_10x,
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
export const MODEL_VERSION = 'lantern-1';

/** The multipliers and the implied value one protocol gets. */
export function impliedValue(
  p: SnapshotProtocol,
  asOf: string,
  model: FittedModel,
  constants: ModelConstants = MODEL,
  curveOverride?: Curve,
): {
  implied: number;
  curve_usd: number;
  category_factor: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  breadth_multiplier: number;
  growth_pct: number;
  age: number | null;
} {
  const age = ageDays(asOf, p.listed_at);
  const curve = curveValue(curveOverride ?? model.chosen, p.tvl_usd);
  const categoryFactor = model.category_factor[p.category ?? 'Uncategorised'] ?? 1;
  const rawGrowth = finite(p.change_7d, 0);
  const growthPct = Math.min(constants.growth_cap, Math.max(constants.growth_floor, rawGrowth));
  const growthMult = 1 + (growthPct >= 0 ? constants.growth_weight : constants.loss_weight) * (growthPct / 100);
  const maturityMult = age === null ? constants.unknown_age_factor : constants.maturity_floor + (Math.min(Math.max(age, 0), constants.maturity_days) / constants.maturity_days) * constants.maturity_range;
  const breadthMult = 1 + constants.breadth_per_chain * Math.min(Math.max(p.chains.length - 1, 0), constants.breadth_max_chains);
  const implied = Math.max(1, Math.round(curve * categoryFactor * growthMult * maturityMult * breadthMult));
  return {
    implied,
    curve_usd: Math.round(curve),
    category_factor: categoryFactor,
    growth_multiplier: round4(growthMult),
    maturity_multiplier: round4(maturityMult),
    breadth_multiplier: round4(breadthMult),
    growth_pct: growthPct,
    age,
  };
}

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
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
  };
  farm_steps: string[];
}

/** A live-token protocol: it already trades, so the board shows the market's own value, not a model's. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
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

/** Everything the dashboard needs: the board, the live set, the set-aside, and the model it runs. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: FittedModel;
  model_constants: ModelConstants;
  model_version: string;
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
 * category factors stay fixed, only the curve moves, so the range measures
 * how far a rank moves when the curve is refitted — not how far one token
 * can sit from the curve, which is what the P10-P90 value band says.
 */
function bootstrapRankRanges(
  snapshot: Snapshot,
  model: FittedModel,
  scored: { p: SnapshotProtocol }[],
): Map<string, { lo: number; hi: number }> {
  const comps: FitPoint[] = snapshot.protocols
    .filter(isComp)
    .map((p) => ({ x: Math.log10(p.tvl_usd), y: Math.log10(p.mcap_usd!), slug: p.slug, listed_at: p.listed_at }))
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

/** The protocols the board ranks, strongest first, with ranks 1..n. */
export function buildBoard(
  snapshot: Snapshot,
  model: FittedModel,
  economics: (p: SnapshotProtocol, implied: number) => { verdict: string; slice: number; costs: number; net: number; netPerHour: number; breakEven: number; holdDays: number; hours: number; gas: number; fees: number; forgone: number },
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
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      age_days: s.v.age,
      implied_value_usd: s.v.implied,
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
      },
      farm_steps: steps(s.p, s.v.age, e.holdDays),
    };
  });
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
  economics: (p: SnapshotProtocol, implied: number) => { verdict: string; slice: number; costs: number; net: number; netPerHour: number; breakEven: number; holdDays: number; hours: number; gas: number; fees: number; forgone: number },
  steps: (p: SnapshotProtocol, age: number | null, holdDays: number) => string[],
): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot, model, economics, steps);
  const live = liveRows(snapshot);
  const setAside = setAsideRows(snapshot);
  const calibration = calibrationRows(snapshot, model);
  const verdictCounts: Record<string, number> = {};
  for (const r of board) verdictCounts[r.verdict] = (verdictCounts[r.verdict] ?? 0) + 1;
  const early = board
    .filter((r) => (r.age_days !== null && r.age_days <= 180) || (r.change_7d !== null && r.change_7d > 20))
    .map((r) => r.slug);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_constants: MODEL,
    model_version: MODEL_VERSION,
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
