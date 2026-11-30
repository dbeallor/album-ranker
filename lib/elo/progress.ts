import type { ReplayMatchup } from "./replay";

/** Spread of an album's true rating around the start rating before any matchup, in Elo points. */
export const PRIOR_SPREAD = 200;
/** The share of album pairs in the right order that counts as "approximately right". */
export const TARGET_CONFIDENCE = 0.9;

export type RankingProgress = {
  albumCount: number;
  /** Counted matchups. */
  played: number;
  /** The expected share of album pairs in the right order, 0.5 to 1. */
  confidence: number;
  target: number;
  /** Estimated matchups still to play to reach the target. */
  remaining: number;
  /** `played + remaining`. */
  goal: number;
  /** 0 to 100, unrounded. */
  percent: number;
};

const Q = Math.log(10) / 400;
const Q2 = Q * Q;
const PRIOR_PRECISION = 1 / PRIOR_SPREAD ** 2;

/** The mean over all pairs of the chance the pair's current order matches the true order. */
function meanPairChance(precision: Float64Array, extraPerAlbum: number): number {
  const n = precision.length;
  const inverse = new Float64Array(n);
  for (let i = 0; i < n; i++) inverse[i] = 1 / (precision[i] + extraPerAlbum);

  const priorTotal = 2 * PRIOR_SPREAD ** 2;
  let sum = 0;
  for (let i = 0; i < n - 1; i++) {
    const vi = inverse[i];
    for (let j = i + 1; j < n; j++) {
      const s2 = vi + inverse[j];
      const tau2 = priorTotal - s2;
      sum += tau2 > 0 ? 0.5 + Math.atan(Math.sqrt(tau2 / s2)) / Math.PI : 0.5;
    }
  }
  return sum / ((n * (n - 1)) / 2);
}

const MAX_BRACKET_STEPS = 60;
/** The most the search for the first extra that reaches the target grows by in one step. */
const MAX_GROWTH = 8;

/**
 * The smallest whole `extra` with `confidenceAt(extra) >= TARGET_CONFIDENCE`, given `start = confidenceAt(0)` below the
 * target. `confidenceAt` never decreases, so the answer is exact; interpolation only chooses where to look, to cut the
 * number of O(n²) evaluations from about 29 to about 10. `confidenceAt(low) < target <= confidenceAt(high)` holds
 * throughout, until the `MAX_BRACKET_STEPS` cap ends the first loop early; finite inputs never reach that cap.
 */
function smallestExtraReaching(confidenceAt: (extra: number) => number, start: number, albumCount: number): number {
  // Look for a `high` that reaches the target: each step follows the line through the last two points, which falls
  // short on this concave curve, so it also grows by at least one and at most `MAX_GROWTH` times.
  let low = 0;
  let lowGap = start - TARGET_CONFIDENCE;
  let high = 0;
  let highGap = 0;
  let previous = { extra: 0, confidence: start };
  let extra = albumCount;
  for (let step = 0; step < MAX_BRACKET_STEPS; step++) {
    const confidence = confidenceAt(extra);
    high = extra;
    highGap = confidence - TARGET_CONFIDENCE;
    if (highGap >= 0) break;
    low = extra;
    lowGap = highGap;
    const slope = (confidence - previous.confidence) / (extra - previous.extra);
    const line = extra + (TARGET_CONFIDENCE - confidence) / slope;
    previous = { extra, confidence };
    extra = Math.max(extra + 1, Math.ceil(Math.min(Number.isFinite(line) ? line : Infinity, extra * MAX_GROWTH)));
  }

  // The answer is in (low, high]. Interpolate between the ends; when that fails to halve the bracket, bisect once.
  let bisect = false;
  while (high - low > 1) {
    const width = high - low;
    const guess = bisect ? Math.floor((low + high) / 2) : Math.round(low + (width * lowGap) / (lowGap - highGap));
    const middle = Math.min(high - 1, Math.max(low + 1, guess));
    const gap = confidenceAt(middle) - TARGET_CONFIDENCE;
    if (gap >= 0) {
      high = middle;
      highGap = gap;
    } else {
      low = middle;
      lowGap = gap;
    }
    bisect = !bisect && (high - low) * 2 > width;
  }
  return high;
}

/**
 * How far the ratings are from an order that is approximately right, and how many more matchups
 * it takes. Null with fewer than two albums, since there are no pairs to order.
 *
 * The model is Bayesian: each album's true rating starts spread by `PRIOR_SPREAD` around its start
 * rating, and each counted matchup adds `q² · p · (1 − p)` of information to both albums. The
 * confidence is the mean, over all pairs, of the chance the pair is in the right order. The matchups
 * remaining are the smallest number of extra matchups between near-equal albums, spread evenly over
 * all albums, that reaches `TARGET_CONFIDENCE`.
 */
export function computeProgress(
  ratings: Map<number, number>,
  used: Pick<ReplayMatchup, "albumAId" | "albumBId">[],
): RankingProgress | null {
  const albumCount = ratings.size;
  if (albumCount < 2) return null;

  const index = new Map<number, number>();
  for (const id of ratings.keys()) index.set(id, index.size);
  const precision = new Float64Array(albumCount).fill(PRIOR_PRECISION);

  let played = 0;
  for (const { albumAId, albumBId } of used) {
    const a = index.get(albumAId);
    const b = index.get(albumBId);
    if (a === undefined || b === undefined) continue;
    const p = 1 / (1 + 10 ** ((ratings.get(albumBId)! - ratings.get(albumAId)!) / 400));
    const information = Q2 * p * (1 - p);
    precision[a] += information;
    precision[b] += information;
    played++;
  }

  // Each extra matchup adds q² / 4 to two albums, spread evenly: 2 · extra / n matchups' worth each.
  const confidenceAt = (extra: number) => meanPairChance(precision, ((2 * extra) / albumCount) * (Q2 / 4));

  const confidence = confidenceAt(0);
  const remaining = confidence < TARGET_CONFIDENCE ? smallestExtraReaching(confidenceAt, confidence, albumCount) : 0;

  const goal = played + remaining;
  return {
    albumCount,
    played,
    confidence,
    target: TARGET_CONFIDENCE,
    remaining,
    goal,
    percent: goal === 0 ? 0 : (100 * played) / goal,
  };
}

/** A whole percent, rounded down, so 100 shows only when nothing remains and 90 only at the target. */
export function formatPercent(value: number): string {
  return String(Math.floor(value + 1e-9));
}
