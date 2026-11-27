# diff-speed-20261126 — a faster drop-in for makefun-diff 1.0.0

[![diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![Rank](https://make.fun/badge/diff-speed-01-run-20261126/sw897636-web/diff-speed-20261126/rank.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![Reward](https://make.fun/badge/diff-speed-01-run-20261126/sw897636-web/diff-speed-20261126/reward.svg)](https://make.fun/c/diff-speed-01-run-20261126)

A drop-in replacement for `makefun-diff 1.0.0` that returns byte-identical
patches, faster. Same Myers greedy search, same tie-breaks, same hunks —
only the machinery underneath is different.

## How it is faster

The baseline spends ~95% of its CPU building and keeping alive ~21M path
objects per case. This entry removes that cost three ways:

1. **Flat Myers.** The frontier is one flat `Int32Array` V table (one row per
   edit depth `d`, holding the furthest `oldPos` per diagonal), with `-2` as
   the "no path" sentinel. No path objects are allocated anywhere in the
   search; the edit script is rebuilt afterwards by walking V backwards and
   recomputing each layer's choice with the same tie-break. Each previous
   row's cell is read once and reused for the next diagonal
   (carry-forward), and the snakes run bounds-free over sentinel-padded id
   copies (`-1`/`-2`, distinct from every real id). Only diagonals in
   `[-min(d, m'), min(d, n')]` are scanned — outside that range a diagonal
   is provably NO — with a guard-free loop while the range does not bind
   (`d <= min(n', m')`, the case on finals-like inputs).
2. **Line interning.** Lines are hashed from char codes on the original text
   (FNV-1a) into a per-case open-addressing table, so the snake compares
   integers instead of strings; only a hash hit compares the two ranges
   char by char. Patch output still uses the original line strings, cut by
   recorded offsets. The table is shared by a case's two texts and never
   across cases.
3. **Bounded fallback.** Past edit depth 9,000 the flat table would pass
   ~162 MB, so the search aborts (the limit is checked before any growth)
   and an object-based search with the same rules takes over. The finals
   generator holds D near 3,800, so this never triggers there. The table
   starts at 2M cells and grows by doubling: growing on demand to need +
   headroom was tried and measured ~20% slower on Node 26.13.1 (extra
   mid-size growths each copy a multi-MB table), so doubling stays.

Everything else is the baseline's rule, kept verbatim: deletion wins every
tie (`>=`), `canRemove`/`canAdd` use the same strict inequalities, no
diagonal is pruned, the snake runs to the end of the equal run, `CONTEXT=3`,
hunks merge at `<= 6` kept lines, deletions print before insertions, and a
line without a trailing newline is written with `\n` plus a `%` line.
Identical texts take a one-comparison fast path (header only). No workers,
no async, no cross-case caching, no dependencies. `main.ts` does not set
any V8 flag: `setFlagsFromString('--no-incremental-marking')` was removed
after A/B testing (see below).

## Files

- `solve.js` — the whole entry: `run(input)` returns the patch string.
- `main.ts` — driver: reads `/input/cases.json`, answers each case alone,
  writes `/output/answers.json`. Node 22, standard library only; creates
  the output directory if needed.
- `package.json` — `{"type": "module"}` so `solve.js` loads as an ES module.
- `LICENSE` — MIT.

Repository size: 29,115 bytes total (5 files), far below the 1 MiB limit.

## Check locally

```sh
# practice set: 4/4 byte-identical to the reference answers
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
```

## Measured (all numbers actually run, same method throughout)

Method: `process.cpuUsage()` around all 4 practice cases, warm-up 1 pass
then 9 timed rounds interleaved ABBA with the baseline, trimmed mean
(drop fastest 2 and slowest 2, average the remaining 5), single-sided
Welch t-test. Machine: this Linux VM (shared CPU). Rounds: 9 timed.

- **Node 22.23.4** (two repeats on the final code): baseline 2,964.5 ms /
  2,996.4 ms vs this entry 1,113.9 ms / 1,093.9 ms → **2.66× / 2.74×**
  (Welch t = 41.3 / 47.7, p ≪ 0.05). The previous commit measured 2.42×
  by the same method.
- **Node 26.13.1** (the server harness version, per grade-local):
  baseline 2,885.5 ms vs this entry 1,233.9 ms → **2.34×** (Welch
  t = 31.9, p ≪ 0.05).
- Phase profile on the practice set (Node 24.22.1, 9 rounds, CPU):
  tokenize ~9% (~32 ms/case), search ~87% (~298 ms/case), output ~3%
  (~12 ms/case), prefix/suffix ~0%. The search is the bottleneck, which
  is why the review's tokenize/output items alone move the total by only
  a few percent; the carry-forward + sentinel-snake search change is
  worth ~7% in interleaved A/B runs (new vs old commit, Node 26.13.1:
  1,207 ms vs 1,294 ms trimmed over 9 interleaved rounds).
- Edit depth D (deleted + inserted) on 32 cases sampled from the kit
  generator (4 seeds × indices 0–7): min 2,584, median 3,356, max 4,418,
  mean 3,377. Practice-set D: 3,793 / 3,979 / 3,477 / 3,739. The 9,000
  flat limit never triggers on generator cases.
- D = 12,000 (pathological, all lines different): this entry ~6.4 s vs
  baseline ~3.8 s (Node 22.23.4, single runs) — the flat work up to
  D = 9,000 is discarded before the fallback runs. Such inputs cannot
  come from the finals generator (D ≤ ~4,400 in the sample above).
- `setFlagsFromString('--no-incremental-marking')`: A/B on run() alone,
  single CPU, Node 22.23.4, warm-up 1 + 9 timed rounds, three repeats —
  trimmed mean ~1,650 ms with the flag vs ~1,300 ms without (~27%
  slower with it). End-to-end through main.ts the effect is ~1%
  (neutral), so the flag was removed: it costs nothing to drop and
  Node's documentation calls changing V8 flags after startup undefined
  behaviour.

Verified locally: practice set 4/4, boundary cases 18/18, small fuzz
2,300/2,300, large generator fuzz 20/20, degenerate fuzz (D ≫ min(n, m),
which exercises the narrowed-diagonal branch) 200/200 — every output
byte-identical to `makefun-diff 1.0.0` — two runs of the practice set
produce byte-identical `answers.json`, and grade-local passes 4/4
(eligible: ranked yes, prize yes).
