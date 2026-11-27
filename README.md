# diff-speed-20261126 — a faster drop-in for makefun-diff 1.0.0

[![diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![Rank](https://make.fun/badge/diff-speed-01-run-20261126/sw897636-web/diff-speed-20261126/rank.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![Reward](https://make.fun/badge/diff-speed-01-run-20261126/sw897636-web/diff-speed-20261126/reward.svg)](https://make.fun/c/diff-speed-01-run-20261126)

A drop-in replacement for `makefun-diff 1.0.0` that returns byte-identical
patches, faster. Same Myers greedy search, same tie-breaks, same hunks —
only the machinery underneath is different.

## How it is faster

The baseline spends ~95% of its CPU building and keeping alive ~21M path
objects per case. This entry removes that cost two ways:

1. **Flat Myers.** The frontier is one flat `Int32Array` V table (one row per
   edit depth `d`, holding the furthest `oldPos` per diagonal), with `-2` as
   the "no path" sentinel. No path objects are allocated anywhere in the
   search; the edit script is rebuilt afterwards by walking V backwards and
   recomputing each layer's choice with the same tie-break.
2. **Line interning.** Lines are cut in one `indexOf('\n')` scan and mapped
   to integer ids in a per-case `Map`, so the snake compares integers
   instead of strings. Patch output still uses the original line strings.

Everything else is the baseline's rule, kept verbatim: deletion wins every
tie (`>=`), `canRemove`/`canAdd` use the same strict inequalities, no
diagonal is pruned, the snake runs to the end of the equal run, `CONTEXT=3`,
hunks merge at `<= 6` kept lines, deletions print before insertions, and a
line without a trailing newline is written with `\n` plus a `%` line.
Identical texts take a one-comparison fast path (header only). No workers,
no async, no cross-case caching, no dependencies.

## Files

- `solve.js` — the whole entry: `run(input)` returns the patch string.
- `main.ts` — driver: reads `/input/cases.json`, answers each case alone,
  writes `/output/answers.json`. Node 22, standard library only.
- `package.json` — `{"type": "module"}` so `solve.js` loads as an ES module.
- `LICENSE` — MIT.

## Check locally

```sh
# practice set: 4/4 byte-identical to the reference answers
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
```

Verified locally: practice set 4/4, 200+ random fuzz cases (same generator
as the finals set, CRLF/bare endings included) plus the full boundary list
— every output byte-identical to `makefun-diff 1.0.0` — and two runs of the
practice set produce byte-identical `answers.json`.
