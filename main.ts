// diff-speed-20261126 — driver for the faster makefun-diff drop-in.
// Reads every case from /input/cases.json (or MAKEFUN_INPUT_DIR), answers
// each one alone with run() from solve.js, and writes /output/answers.json:
// one answer per case, in the cases' order. Node 22, standard library only.
// Note: an earlier version called setFlagsFromString('--no-incremental-marking')
// here before importing solve.js. An A/B test on a single CPU (Node 22.23.4,
// practice set, warm-up 1 + 9 timed rounds, three repeats) showed it 25-30%
// SLOWER (trimmed mean ~1,650 ms with the flag vs ~1,300 ms without), so the
// flag was removed; Node's documentation also calls changing V8 flags after
// startup undefined behaviour.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** solve.js, imported by its URL (a .js module carries no types) and typed by its contract. */
const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as { run: (input: unknown) => unknown };

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
const cases = JSON.parse(readFileSync(join(INPUT_DIR, 'cases.json'), 'utf8')) as { id: string; input: unknown }[];
const answers: unknown[] = [];
for (const c of cases) answers.push(run(c.input));
writeFileSync(join(OUTPUT_DIR, 'answers.json'), JSON.stringify(answers));
