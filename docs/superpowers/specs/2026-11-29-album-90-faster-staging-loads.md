# Faster page loads on staging

**Status:** Shipped
**Shipped:** in PR #91, as specified
**Date:** 2026-11-29
**Ticket:** [ALBUM-90](https://github.com/dbeallor/album-ranker/issues/90)

## Goal

Pages on staging answer faster, warm and cold, with the same content, the same matchup picks and the same S3 write guarantees. The cost that gets fixed is the one that was measured.

## What was measured (2026-11-29 and 2026-11-30 UTC)

Sources: the Lambda REPORT lines of `album-ranker-staging` (us-east-2, 1024 MB) for the last 6 days, 24 timed requests to the public `/login`, and the packaged build (`npm run build:lambda`) run on this laptop with a stub S3 and a read-only copy of the root checkout's database (699 library albums, 985 matchups). Staging's database is another file (532,480 bytes against 602,112), so its album count is not known.

### Staging

| What | Result |
|---|---|
| Requests | 520 in 6 days, 92 of them cold (18%) |
| Cold start, init | p50 about 644 ms |
| Cold start, first request after init | p50 about 848 ms |
| Warm request, inside the function | p50 18 ms, p75 35 ms, p90 188 ms, p95 273 ms, max 1,583 ms |
| Warm requests over 800 ms | 13 of 428, of which 12 took 1,270 to 1,580 ms |
| `/login` warm, over the network from Toronto, after the connection is up | about 110 ms, of which 25 to 45 ms is the function |
| Same, with 8 s of idle before each request | about 110 ms median, with a slower tail |

Cold starts are the biggest cost for someone who opens the site now and then: about 1.5 s before any page work. The function's logs carry no path, so the slow warm requests can't be tied to a page from staging alone.

### Packaged build, on this laptop

Median of 7 runs for the functions; the page times are single-machine figures and vary up to 2x with load.

| What | Time |
|---|---|
| `/matchups` page | 0.4 to 1.1 s |
| `/analytics` page | about 0.3 s, 949 KB of HTML (137 KB gzipped) |
| `/library` page | about 0.1 s, 951 KB of HTML (148 KB gzipped) |
| `/search`, warm | 5 to 15 ms |
| First request after start | 113 to 203 ms, against 8 to 15 ms for the second |
| `initialMatchupView` (`/matchups`) | 1,023 ms |
| `pickMatchup`, one call (the matchups view makes 5) | 292 ms |
| `computeProgress` (matchups, analytics, home) | 160 ms |
| `loadRatings` (the Elo replay) | 4 ms |
| `loadLibrary` | 10 ms |
| `import` of `@aws-sdk/client-s3` | 45 to 105 ms |

The function timings above come from one Vitest run and include its transform overhead; they rank the costs, they are not staging times. `/matchups` is the slowest page by far, and its 1.3 to 1.6 s cousins on staging are most likely the same work on a slower CPU. That link is an inference.

### What is not the problem

- The S3 HEAD: it sits inside the 18 ms warm median. Skipping it would save milliseconds and weaken the freshness check, so it stays.
- The CloudFront to Lambda connection: 8 s of idle made no difference to the median.
- Compression: page responses are already gzipped.

## What changes

### 1. `pickMatchup` stops building a string for every pair (`lib/elo/pick.ts`)

Today it asks every album for its unplayed opponents, which builds and looks up a pair key for all 699 x 698 pairs on each call. Instead, count each album's distinct blocked partners (played or avoided, both in the pool) from the matchup list and the avoid set, in time proportional to their size. An album has an unplayed opponent when its count is below `n - 1`. The full per-pair check runs only for the one album that is picked first. The result, the tie-break order and the number of `random()` calls do not change.

### 2. `computeProgress` evaluates the confidence fewer times (`lib/elo/progress.ts`)

The O(n²) confidence sum runs about 20 times (doubling, then bisection). Keep it exact and find the same smallest whole number of extra matchups in fewer evaluations: the search follows the line through the last two points to choose where to look (growing the bracket by at most 8 times per step), then interpolates inside the bracket and bisects whenever a step fails to halve it, so the answer is the exact smallest number. The displayed numbers do not change.

### 3. The function warms itself before it reports ready (`lambda/server.ts`, `infra/modules/app/main.tf`)

Next listens before its handlers are loaded, and the adapter's TCP check passes as soon as it listens, so the first visitor pays for Next's start and the first S3 load. Change: after the server listens, the wrapper sends itself one `GET /login` through the normal path (S3 HEAD and load included, with the origin secret from the config), then opens a second loopback port. `AWS_LWA_READINESS_CHECK_PORT` points the adapter at that port. The ready port opens whatever the warm-up's outcome, and 7 s after the process started at the latest, so a broken S3 or database still gives today's error page on the real request. Nothing new is reachable from outside and the gate is not bypassed.

This moves work from the first request into init, which AWS says runs with more CPU. How much of the 848 ms disappears is measured after the change, not promised.

### 4. More CPU (`infra/modules/app/variables.tf`)

`memory_size` default 1024 to 1769 MB, the size at which Lambda gives one full vCPU. At 520 requests in 6 days the cost difference is cents. Production gets it at its next manual deploy.

### Not touched

`lib/db/s3-sync.ts`, `lib/db/s3-store.ts`, the conditional write, `reserved_concurrency`, the CloudFront behaviors.

## Tests

- `lib/elo/pick.test.ts`: the new pick returns the same pair as the old one, checked against a test-only copy of the old selection over seeded random libraries (with avoided pairs, full libraries, new and established albums), plus the existing cases.
- `lib/elo/progress.test.ts`: the new search returns the same `remaining` as a test-only bisection over seeded inputs.
- The warm-up: a wrapper test for "ready port opens after the warm-up", "opens when the warm-up fails" and "opens at the time limit", on a small extracted function. The S3 sync tests run unchanged.
- `terraform fmt -check` and `terraform validate`. No apply.
- Numbers: the benchmark above, repeated before and after on the same machine, and the packaged build's page times before and after.

## Before and after in the PR

- Before: the staging numbers above, plus logged-in page timings if a session is available (see Calls I made).
- After: local before and after in the PR. Staging after needs the change deployed, which happens on merge, so the staging numbers go in a PR comment after the deploy, with the same queries.

## Leaves out

- Cutting the HTML of `/library` and `/analytics` (about 950 KB raw, all albums in one page): paging or a lighter row changes what the page shows.
- A scheduled ping that keeps the function warm, and provisioned concurrency: the first needs new IAM for the CI role, the second costs money every hour.
- Removing the S3 HEAD, caching pages, a shared Elo cache across requests.
- Bundling the AWS SDK to cut its import time.
- Fixing the CI deploy (below).

## Calls I made

- **The staging numbers can't be completed before merge, and the deploy that would produce them is broken.** All three "Deploy staging" runs (#87, #88, #89) failed with `Input required and not supplied: aws-region`: the repository variable `AWS_REGION` looks unset. The function was last updated 2026-11-23 05:58 UTC and the #89 events log group doesn't exist, so staging does not run `main`. Either the deploy gets set up (README, "Set up the CI deploy (once)") or a person applies staging by hand. Until then the "after on staging" line of the ticket stays open, and the PR says so.
- **I did not take the staging password from Terraform state.** Logged-in page timings (matchups, library, analytics) on staging need a session. Without one, before and after for those pages come from the function's REPORT lines and the local build.
- **I fixed the CPU work first, though cold start is the larger number per visit.** Matchups is the only page slow on every load, and the fix is exact with no infrastructure. The warm-up and memory changes cover cold starts.
- **Warm-up through a second port, not a public health path.** A public path would be a new route past the password gate.
- **The memory change is in the shared module, so production picks it up.** Keeping staging and production alike is simpler than a staging-only setting.
- **The HEAD stays**, though the ticket lists it as a candidate: measured, it is not where the time goes.

## Touches

None of these: data, money, auth, user email, migrations. The memory size changes the AWS bill by cents.
