# Plan: faster page loads on staging

**Spec:** [2026-11-29-album-90-faster-staging-loads.md](../specs/2026-11-29-album-90-faster-staging-loads.md) (approved 2026-11-30, with the instruction that the PR shows the cost of deploying)
**Ticket:** [ALBUM-90](https://github.com/dbeallor/album-ranker/issues/90)

Tests follow `AGENTS.md` § Testing: one table-driven test per rule.

## Task 1: `pickMatchup` without a pair key per pair (`lib/elo/pick.ts`)

- Replace the `withUnplayed` filter, which builds `unplayedOpponents(album)` for every album, with a count of blocked partners per album: walk `played` plus `input.avoid` once, and for each key `a-b` with `a < b` where both ids are in the pool, add one to both albums' counts. An album has an unplayed opponent when its count is below `albums.length - 1`.
- Only the album picked first still runs `unplayedOpponents`.
- `withOpponents` (the fallback) becomes `albums.length > 1 ? albums : []`.
- Same result, same tie-break order, same number of `random()` calls.
- Test (`lib/elo/pick.test.ts`): keep a test-only copy of the old selection and compare it with the new one over seeded random libraries (avoided pairs, nearly full libraries, new and established albums, malformed or non-canonical avoid keys, ids missing from the pool).

## Task 2: fewer evaluations in `computeProgress` (`lib/elo/progress.ts`)

- Keep `confidenceAt` exact. Find the smallest whole `extra` with `confidenceAt(extra) >= TARGET_CONFIDENCE` using interpolation between the bracket ends, clamped inside `(low, high)`, and a plain bisection step whenever interpolation fails to halve the bracket. Bracket invariant: `confidenceAt(low) < target <= confidenceAt(high)`.
- The first bracket comes from doubling as today, or from an interpolated first guess.
- Test (`lib/elo/progress.test.ts`): a test-only copy of the old doubling and bisection must give the same `remaining` over seeded inputs (few and many albums, no matchups, nearly at the target, already at it).

## Task 3: warm-up before ready (`lambda/warm-up.ts`, `lambda/server.ts`, `infra/modules/app/main.tf`)

- `lambda/warm-up.ts` exports `startWithWarmUp({ appPort, readyPort, originSecret, timeoutMs, log })`: wait for `appPort` to accept connections, `GET /login` on it with `x-origin-secret`, read and discard the body, then listen on `readyPort` (127.0.0.1). The ready port opens when the request fails, and after `timeoutMs` (8 s) whatever the request is doing. Erasable TypeScript only, `.ts` import extensions (the packaging reads them).
- `lambda/server.ts`: after the server import, call it when `AWS_LWA_READINESS_CHECK_PORT` is set (a number); with it unset (local runs) nothing changes.
- `infra/modules/app/main.tf`: `AWS_LWA_READINESS_CHECK_PORT = "8081"` next to the existing protocol setting; update the comment there.
- Test (`lambda/warm-up.test.ts`): ready after the warm-up request, ready when it fails, ready at the time limit, and the request carries the secret header.

## Task 4: memory (`infra/modules/app/variables.tf`)

- `memory_size` default 1769, description says why (one full vCPU).
- `terraform fmt -check` and `terraform validate` in `infra/envs/staging` (init with `-backend=false`).

## Task 5: numbers and docs

- Benchmarks before and after on the same machine (copy of the root database, packaged build with a stub S3): the table in the spec. The implementer records both.
- README, Deploy to AWS: one line on the ready port and memory size where the function settings are described.

## PR content

Besides the usual sections, `## Cost of deploying`: the Lambda bill before and after from the staging logs (519 requests in 6 days, 188.6 billed GB-s at 1 GB, the same at 1.727 GB), the free tier, the cost per million requests, the warm-up's effect on billed init time, production, and that nothing else is billed differently.
