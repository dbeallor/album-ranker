import { describe, expect, it } from "vitest";
import type { ReplayMatchup } from "./replay";
import { computeProgress, formatPercent, PRIOR_SPREAD, TARGET_CONFIDENCE, type RankingProgress } from "./progress";

const Q = Math.log(10) / 400;

function ratingsOf(count: number, rating = 1500, firstId = 1): Map<number, number> {
  return new Map(Array.from({ length: count }, (_, index) => [firstId + index, rating]));
}

/** `rounds` rounds of a ring: in round r each album i meets album i + r, so every album plays 2 per round. */
function evenMatchups(count: number, rounds: number) {
  const matchups: { albumAId: number; albumBId: number }[] = [];
  for (let round = 1; round <= rounds; round++) {
    for (let i = 0; i < count; i++) matchups.push({ albumAId: i + 1, albumBId: ((i + round) % count) + 1 });
  }
  return matchups;
}

const progressOf = (count: number, rounds: number) => computeProgress(ratingsOf(count), evenMatchups(count, rounds))!;

/** The closed form for two albums at 1500 that have played each other `k` times. */
function twoAlbumConfidence(k: number): number {
  const variance = 1 / (1 / PRIOR_SPREAD ** 2 + (k * Q ** 2) / 4);
  const s2 = 2 * variance;
  const tau2 = 2 * PRIOR_SPREAD ** 2 - s2;
  return 0.5 + Math.atan(Math.sqrt(tau2 / s2)) / Math.PI;
}

describe("computeProgress", () => {
  it.each<[string, () => void]>([
    [
      "returns null with no albums and with one album",
      () => {
        expect(computeProgress(new Map(), [])).toBeNull();
        expect(computeProgress(ratingsOf(1), [])).toBeNull();
      },
    ],
    [
      "with no matchups the confidence is 50%, the percent 0 and the goal about 14.3 per album",
      () => {
        for (const count of [10, 100]) {
          const progress = computeProgress(ratingsOf(count), [])!;
          expect(progress.confidence).toBe(0.5);
          expect(progress.percent).toBe(0);
          expect(progress.played).toBe(0);
          expect(progress.goal).toBe(progress.remaining);
          expect(progress.albumCount).toBe(count);
          expect(progress.remaining / count).toBeGreaterThanOrEqual(14.2);
          expect(progress.remaining / count).toBeLessThanOrEqual(14.4);
        }
      },
    ],
    [
      "two albums match the closed form",
      () => {
        for (const k of [0, 1, 5, 20]) {
          const used = Array.from({ length: k }, () => ({ albumAId: 1, albumBId: 2 }));
          const progress = computeProgress(ratingsOf(2), used)!;
          expect(progress.played).toBe(k);
          expect(progress.confidence).toBeCloseTo(twoAlbumConfidence(k), 10);
        }
      },
    ],
    [
      "more matchups raise the confidence and the percent and lower the matchups remaining",
      () => {
        const few = progressOf(10, 1);
        const more = progressOf(10, 3);
        expect(more.confidence).toBeGreaterThan(few.confidence);
        expect(more.percent).toBeGreaterThan(few.percent);
        expect(more.remaining).toBeLessThan(few.remaining);
      },
    ],
    [
      "at or above the target nothing remains and the percent is exactly 100",
      () => {
        const progress = progressOf(10, 30);
        expect(progress.confidence).toBeGreaterThanOrEqual(TARGET_CONFIDENCE);
        expect(progress.remaining).toBe(0);
        expect(progress.goal).toBe(progress.played);
        expect(progress.percent).toBe(100);
      },
    ],
    [
      "adding an album with no matchups lowers the confidence and the percent and raises the goal",
      () => {
        const used = evenMatchups(10, 3);
        const before = computeProgress(ratingsOf(10), used)!;
        const after = computeProgress(ratingsOf(11), used)!;
        expect(after.confidence).toBeLessThan(before.confidence);
        expect(after.percent).toBeLessThan(before.percent);
        expect(after.goal).toBeGreaterThan(before.goal);
      },
    ],
    [
      "the same matchups concentrated on two of ten albums score lower than spread evenly",
      () => {
        const concentrated = computeProgress(
          ratingsOf(10),
          Array.from({ length: 20 }, () => ({ albumAId: 1, albumBId: 2 })),
        )!;
        const spread = progressOf(10, 2);
        expect(concentrated.played).toBe(spread.played);
        expect(concentrated.confidence).toBeLessThan(spread.confidence);
      },
    ],
    [
      "a lopsided matchup adds less confidence than an even one",
      () => {
        const used = Array.from({ length: 5 }, () => ({ albumAId: 1, albumBId: 2 }));
        const even = computeProgress(new Map([[1, 1500], [2, 1500]]), used)!;
        const lopsided = computeProgress(new Map([[1, 1500], [2, 1900]]), used)!;
        expect(lopsided.confidence).toBeGreaterThan(0.5);
        expect(lopsided.confidence).toBeLessThan(even.confidence);
      },
    ],
    [
      "a tie counts as a matchup",
      () => {
        const tie = { albumAId: 1, albumBId: 2, result: "tie" };
        const progress = computeProgress(ratingsOf(2), [tie])!;
        expect(progress.played).toBe(1);
        expect(progress.confidence).toBeGreaterThan(0.5);
      },
    ],
    [
      "the same input twice gives equal output",
      () => {
        expect(progressOf(25, 2)).toEqual(progressOf(25, 2));
      },
    ],
  ])("%s", (_name, check) => check());
});

/** `computeProgress` as it was before the interpolated search (doubling, then bisection): a test-only copy to compare against. */
const OLD_Q = Math.log(10) / 400;
const OLD_Q2 = OLD_Q * OLD_Q;
const OLD_PRIOR_PRECISION = 1 / PRIOR_SPREAD ** 2;
const OLD_MAX_DOUBLINGS = 60;

/** The mean over all pairs of the chance the pair's current order matches the true order. */
function oldMeanPairChance(precision: Float64Array, extraPerAlbum: number): number {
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

function oldComputeProgress(
  ratings: Map<number, number>,
  used: Pick<ReplayMatchup, "albumAId" | "albumBId">[],
): RankingProgress | null {
  const albumCount = ratings.size;
  if (albumCount < 2) return null;

  const index = new Map<number, number>();
  for (const id of ratings.keys()) index.set(id, index.size);
  const precision = new Float64Array(albumCount).fill(OLD_PRIOR_PRECISION);

  let played = 0;
  for (const { albumAId, albumBId } of used) {
    const a = index.get(albumAId);
    const b = index.get(albumBId);
    if (a === undefined || b === undefined) continue;
    const p = 1 / (1 + 10 ** ((ratings.get(albumBId)! - ratings.get(albumAId)!) / 400));
    const information = OLD_Q2 * p * (1 - p);
    precision[a] += information;
    precision[b] += information;
    played++;
  }

  // Each extra matchup adds q² / 4 to two albums, spread evenly: 2 · extra / n matchups' worth each.
  const confidenceAt = (extra: number) => oldMeanPairChance(precision, ((2 * extra) / albumCount) * (OLD_Q2 / 4));

  const confidence = confidenceAt(0);
  let remaining = 0;
  if (confidence < TARGET_CONFIDENCE) {
    let low = 0;
    let high = 1;
    for (let step = 0; step < OLD_MAX_DOUBLINGS && confidenceAt(high) < TARGET_CONFIDENCE; step++) {
      low = high;
      high *= 2;
    }
    // `low` falls short of the target and `high` reaches it, so the answer is in (low, high].
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (confidenceAt(middle) >= TARGET_CONFIDENCE) high = middle;
      else low = middle;
    }
    remaining = high;
  }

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

/** Small seeded generator (mulberry32), so no test touches Math.random. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("computeProgress against the search it replaced", () => {
  // Matchups per album, as [min, max]; "at the target" is above what 10 albums or 60 albums need.
  it.each([
    { name: "no matchups", albums: [2, 80], perAlbum: [0, 0] },
    { name: "few albums, few matchups", albums: [2, 6], perAlbum: [0, 6] },
    { name: "many albums, some matchups", albums: [60, 300], perAlbum: [0, 10] },
    { name: "nearly at the target", albums: [5, 80], perAlbum: [9, 16] },
    { name: "at or past the target", albums: [5, 80], perAlbum: [15, 40] },
  ])("gives the same numbers: $name", ({ albums: [minAlbums, maxAlbums], perAlbum: [minPer, maxPer] }) => {
    const remainings = new Set<number>();
    for (let seed = 1; seed <= 60; seed++) {
      const random = seeded(seed);
      const between = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
      const count = between(minAlbums, maxAlbums);
      const firstId = between(1, 50);
      const ratings = new Map(Array.from({ length: count }, (_, i) => [firstId + i, 1100 + Math.floor(random() * 800)]));
      const matchups: Pick<ReplayMatchup, "albumAId" | "albumBId">[] = Array.from({ length: Math.round((count * between(minPer, maxPer)) / 2) }, () => ({
        albumAId: firstId + between(0, count - 1),
        albumBId: firstId + between(0, count),
      }));
      const expected: RankingProgress | null = oldComputeProgress(ratings, matchups);
      expect(computeProgress(ratings, matchups), `seed ${seed}`).toEqual(expected);
      remainings.add(expected!.remaining);
    }
    expect(remainings.size).toBeGreaterThan(1);
  });
});

describe("formatPercent", () => {
  it.each([
    [99.9, "99"],
    [100, "100"],
    [90, "90"],
    [0, "0"],
  ])("%s reads %s", (value, text) => {
    expect(formatPercent(value)).toBe(text);
  });
});

describe("proof and timing", () => {
  it("prints the proof table and the 1,000-album timing", () => {
    const rows: Record<string, string | number>[] = [];
    for (const count of [10, 100, 1000]) {
      const rounds = 7; // 14 matchups per album, spread evenly
      const stages: [string, ReturnType<typeof computeProgress>][] = [
        ["no matchups", computeProgress(ratingsOf(count), [])],
        [`${rounds * 2} per album, even`, computeProgress(ratingsOf(count), evenMatchups(count, rounds))],
        ["then 10 albums added", computeProgress(ratingsOf(count + 10), evenMatchups(count, rounds))],
      ];
      for (const [stage, progress] of stages) {
        rows.push({
          albums: progress!.albumCount,
          stage,
          played: progress!.played,
          "confidence %": Number((progress!.confidence * 100).toFixed(1)),
          remaining: progress!.remaining,
          goal: progress!.goal,
          "percent": Number(progress!.percent.toFixed(1)),
        });
      }
    }
    console.table(rows);

    const ratings = ratingsOf(1000);
    const used = evenMatchups(1000, 7);
    const start = performance.now();
    const progress = computeProgress(ratings, used)!;
    console.log(`computeProgress for 1,000 albums and ${used.length} matchups: ${(performance.now() - start).toFixed(0)} ms`);
    expect(progress.albumCount).toBe(1000);
  });
});
