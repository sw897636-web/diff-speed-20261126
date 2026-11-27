// diff-speed-20261126 — a faster drop-in for makefun-diff 1.0.0.
// Flat Myers: two Int32Array rows are replaced by one flat V table (one row
// per edit depth d) plus integer line ids, so the search allocates no path
// objects at all; the edit script is rebuilt by walking V backwards.
// Tie-breaks, snake rule, CONTEXT and hunk merging are byte-identical to
// the baseline: a deletion wins every tie, no diagonal is ever pruned.
// Revision note: a 4-wide unrolled snake was tried and measured 14% slower
// over 12 interleaved rounds, so the plain scalar snake above stands.
// Revision 2 (2026-11-27, Quick Smart review round 1): tokenize hashes
// lines on the original text into an open-addressing table (no per-line
// slice + Map lookup); the search scans only diagonals in [-min(d, m'),
// min(d, n')] (outside that range a diagonal is provably NO), with a
// guard-free loop while the range does not bind; ensure() checks the depth
// limit before growing (growth itself stays doubling: on-demand growth was
// measured ~20% slower on Node 26.13.1, see ensure).
// Two review items were implemented, measured slower on the practice set,
// and reworked (see writeLine and the d <= min(n, m) dispatch): whole-run
// output slicing via replaceAll, and the guarded narrowed loop on every
// layer. The reworked forms keep the review's effect where it matters and
// cost nothing where it does not; numbers are in README.
// The search itself was then sped up ~8% (two interleaved ABBA runs) by
// reading each previous-row cell once (carry-forward) and by running the
// snakes bounds-free over sentinel-padded id copies; see editRunsFlat.
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const NO = -2; // V sentinel: "no path on this diagonal" (oldPos -1 is legal)
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
// Flat search stops at this edit depth and the object fallback takes over.
// The table holds rowOff(D) + D + 1 cells, so at the limit it uses ~162 MB
// (40.5M cells); doubling growth allocates at most ~256 MB (64M cells)
// and a growth copy peaks at ~384 MB, still inside the 1,024 MB budget.
// Past the limit the flat work is discarded and the fallback
// re-runs from scratch, so D just above the limit costs more than the
// fallback alone (measured on Node 22.23.4, single runs: D = 12,000 takes
// ~6.4 s vs ~3.8 s for the fallback alone) — the limit is therefore checked
// before any growth, so the table never grows past it. The finals generator
// holds D near 3,800, so this never triggers there (D distribution sampled
// from the kit generator, see README).
const FLAT_D_LIMIT = 9000;

class FallbackSignal extends Error {}

function countLines(text) {
  if (text.length === 0) return 0;
  let c = 0;
  let i = -1;
  while ((i = text.indexOf('\n', i + 1)) !== -1) c++;
  return text.charCodeAt(text.length - 1) === 10 ? c : c + 1;
}

// FNV-1a over a char-code range (no slice, no string allocation).
function hashRange(text, start, end) {
  let h = 2166136261;
  for (let i = start; i < end; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rangesEqual(t1, s1, e1, t2, s2, e2) {
  if (e1 - s1 !== e2 - s2) return false;
  for (let i = 0; i < e1 - s1; i++) if (t1.charCodeAt(s1 + i) !== t2.charCodeAt(s2 + i)) return false;
  return true;
}

// Line interning: an open-addressing table shared by a case's two texts
// (never across cases). A line is identified by (text, start, end); its
// hash is computed from char codes on the original text, so tokenize never
// slices a line. Only on a hash hit are the two ranges compared char by
// char, so equal lines share one id and the snake compares integers. The
// hash covers a trailing '\n' when the line has one, so "x\n" and "x"
// hash — and intern — differently, exactly like the baseline's string
// equality. `texts` holds the case's two texts; `src` indexes into it.
class InternTable {
  constructor() {
    this.cap = 1 << 15;
    this.mask = this.cap - 1;
    this.used = new Uint8Array(this.cap);
    this.hash = new Uint32Array(this.cap);
    this.id = new Int32Array(this.cap);
    this.src = new Int8Array(this.cap);
    this.start = new Int32Array(this.cap);
    this.end = new Int32Array(this.cap);
    this.texts = [];
    this.size = 0;
  }
  grow() {
    const oldCap = this.cap;
    const oldUsed = this.used;
    const oldHash = this.hash;
    const oldId = this.id;
    const oldSrc = this.src;
    const oldStart = this.start;
    const oldEnd = this.end;
    this.cap *= 2;
    this.mask = this.cap - 1;
    this.used = new Uint8Array(this.cap);
    this.hash = new Uint32Array(this.cap);
    this.id = new Int32Array(this.cap);
    this.src = new Int8Array(this.cap);
    this.start = new Int32Array(this.cap);
    this.end = new Int32Array(this.cap);
    for (let i = 0; i < oldCap; i++) {
      if (!oldUsed[i]) continue;
      let j = oldHash[i] & this.mask;
      while (this.used[j]) j = (j + 1) & this.mask;
      this.used[j] = 1;
      this.hash[j] = oldHash[i];
      this.id[j] = oldId[i];
      this.src[j] = oldSrc[i];
      this.start[j] = oldStart[i];
      this.end[j] = oldEnd[i];
    }
  }
  intern(text, src, start, end) {
    const h = hashRange(text, start, end);
    let i = h & this.mask;
    while (this.used[i]) {
      if (this.hash[i] === h && rangesEqual(this.texts[this.src[i]], this.start[i], this.end[i], text, start, end)) {
        return this.id[i];
      }
      i = (i + 1) & this.mask;
    }
    if ((this.size + 1) * 10 > this.cap * 7) {
      this.grow();
      return this.intern(text, src, start, end);
    }
    const id = this.size;
    this.used[i] = 1;
    this.hash[i] = h;
    this.id[i] = id;
    this.src[i] = src;
    this.start[i] = start;
    this.end[i] = end;
    this.size++;
    return id;
  }
}

// Cut text after every '\n' (a trailing line without '\n' is a line too)
// and intern each line to a small integer id in the shared table, so the
// snake compares integers instead of strings. Returns { ids, starts, ends,
// bare, count } where starts[i]/ends[i] are the line's [start, end) offsets
// in text (end includes a trailing '\n' when the line has one); patch
// output slices whole runs of lines from these offsets, so no line string
// is ever built here.
function tokenize(text, table, src) {
  const n = text.length;
  let count = 0;
  let i = -1;
  while ((i = text.indexOf('\n', i + 1)) !== -1) count++;
  if (n > 0 && text.charCodeAt(n - 1) !== 10) count++;
  const ids = new Int32Array(count);
  const starts = new Int32Array(count);
  const ends = new Int32Array(count);
  let start = 0;
  let idx = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      if (start < n) {
        starts[idx] = start;
        ends[idx] = n;
        ids[idx] = table.intern(text, src, start, n);
      }
      break;
    }
    starts[idx] = start;
    ends[idx] = nl + 1;
    ids[idx] = table.intern(text, src, start, nl + 1);
    idx++;
    start = nl + 1;
  }
  return { ids, starts, ends, bare: n > 0 && text.charCodeAt(n - 1) !== 10, count };
}

// Object-based Myers, same rules as the flat search, for inputs whose edit
// depth would blow the V table past the limit. Slow, but only a safety net.
function editRunsObjects(a, b) {
  const n = a.length;
  const m = b.length;
  const runsOf = (last) => {
    const runs = [];
    for (let c = last; c !== undefined; c = c.prev) runs.push({ kind: c.kind, count: c.count });
    return runs.reverse();
  };
  const addToPath = (path, kind, inc) => {
    const last = path.last;
    if (last !== undefined && last.kind === kind) {
      return { oldPos: path.oldPos + inc, last: { count: last.count + 1, kind, prev: last.prev } };
    }
    return { oldPos: path.oldPos + inc, last: { count: 1, kind, prev: last } };
  };
  const extractCommon = (path, k) => {
    let oldPos = path.oldPos;
    let newPos = oldPos - k;
    let common = 0;
    while (newPos + 1 < m && oldPos + 1 < n && a[oldPos + 1] === b[newPos + 1]) {
      newPos++;
      oldPos++;
      common++;
    }
    if (common > 0) path.last = { count: common, kind: KEEP, prev: path.last };
    path.oldPos = oldPos;
    return newPos;
  };
  const maxEdit = n + m;
  const offset = maxEdit + 1;
  const best = new Array(2 * maxEdit + 3);
  best[offset] = { oldPos: -1, last: undefined };
  let newPos = extractCommon(best[offset], 0);
  if (best[offset].oldPos + 1 >= n && newPos + 1 >= m) return runsOf(best[offset].last);
  for (let d = 1; d <= maxEdit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const removePath = best[offset + k - 1];
      const addPath = best[offset + k + 1];
      if (removePath !== undefined) best[offset + k - 1] = undefined;
      const canRemove = removePath !== undefined && removePath.oldPos + 1 < n;
      const canAdd = addPath !== undefined && addPath.oldPos - k < m;
      if (!canRemove && !canAdd) { best[offset + k] = undefined; continue; }
      const byDeletion = canRemove ? removePath.oldPos + 1 : -2;
      const byInsertion = canAdd ? addPath.oldPos : -2;
      const path = byDeletion >= byInsertion ? addToPath(removePath, DELETE, 1) : addToPath(addPath, INSERT, 0);
      newPos = extractCommon(path, k);
      if (path.oldPos + 1 >= n && newPos + 1 >= m) return runsOf(path.last);
      best[offset + k] = path;
    }
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

// Flat Myers on interned id arrays a/b (the middle segment, prefix/suffix
// already stripped). Returns runs as [{kind, count}] in order.
function editRunsFlat(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  // Sentinel-padded copies for the snakes: ap[n] = -1 and bp[m] = -2 are
  // distinct from every real id (>= 0) and from each other, so a snake
  // `while (ap[x + 1] === bp[y + 1])` stops exactly where the bounded form
  // stops, without per-step bounds checks. The copies cost one O(n + m)
  // pass per call; the search itself runs ~7M snake steps per case.
  const ap = new Int32Array(n + 1);
  ap.set(a);
  ap[n] = -1;
  const bp = new Int32Array(m + 1);
  bp.set(b);
  bp[m] = -2;
  // V table: row d starts at d*(d+1)/2 and holds d+1 oldPos values, one per
  // diagonal k = -d..d step 2 at index (k+d)/2. It starts at 2M cells
  // (8 MB) and grows by doubling: growing on demand to need + headroom
  // was tried and measured ~20% slower on Node 26.13.1 (9 interleaved
  // rounds), because the extra mid-size growths each copy a multi-MB table
  // and this VM's memory bandwidth makes that the dominant cost. Doubling
  // keeps total copy volume near 2x the final table.
  let V = new Int32Array(1 << 21);
  const rowOff = (d) => (d * (d + 1)) / 2;
  const ensure = (d) => {
    // The depth limit is checked BEFORE any growth: past it the flat work
    // is abandoned for the fallback, so no more compute is wasted on a
    // table that will be discarded (an earlier version checked after
    // growing and let D run to ~11,585 before throwing).
    if (d > FLAT_D_LIMIT) throw new FallbackSignal();
    const need = rowOff(d) + d + 1;
    if (need <= V.length) return;
    let cap = V.length;
    while (cap < need) cap *= 2;
    const grown = new Int32Array(cap);
    grown.set(V);
    V = grown;
  };
  // d = 0: seed diagonal 0, snake as far as lines match. The post-snake
  // position is written back to V[0], so layer 1 reads the same furthest
  // point the baseline's d = 0 path holds (a standalone call with matching
  // first lines would otherwise disagree with the baseline).
  V[0] = -1;
  let x = -1;
  let y = -1;
  while (ap[x + 1] === bp[y + 1]) { x++; y++; }
  V[0] = x;
  if (x + 1 >= n && y + 1 >= m) {
    return x >= 0 ? [{ kind: KEEP, count: x + 1 }] : [];
  }
  let D = -1;
  let kF = 0;
  let xF = 0;
  let yF = 0;
  // Diagonals outside [-min(d, m), min(d, n)] are necessarily NO: k < -m
  // means y = x - k > m for every reachable x, and k > n means x > n.
  // While d <= min(n, m) that range is exactly [-d, d] and the edge guards
  // below are always true, so the plain loop runs guard-free (measured:
  // the guarded form costs ~9% on finals-like cases, where the range never
  // binds). Past min(n, m) the narrowed loop runs instead, with guards.
  const minNM = n < m ? n : m;
  outer: for (let d = 1; d <= n + m; d++) {
    ensure(d);
    const prevOff = rowOff(d - 1);
    const curOff = rowOff(d);
    if (d <= minNM) {
      // carry holds V[prevOff + idx - 1] for the current idx: each previous
      // row's cell is read once as `add` and reused as the next `rem`,
      // halving previous-row loads.
      let carry = NO;
      for (let k = -d, idx = 0; k <= d; k += 2, idx++) {
        const rem = idx > 0 ? carry : NO;
        const add = idx < d ? V[prevOff + idx] : NO;
        carry = add;
        const canRemove = rem !== NO && rem + 1 < n;
        const canAdd = add !== NO && add - k < m;
        if (!canRemove && !canAdd) { V[curOff + idx] = NO; continue; }
        const byDeletion = canRemove ? rem + 1 : -2;
        const byInsertion = canAdd ? add : -2;
        x = byDeletion >= byInsertion ? rem + 1 : add;
        y = x - k;
        while (ap[x + 1] === bp[y + 1]) { x++; y++; }
        V[curOff + idx] = x;
        if (x + 1 >= n && y + 1 >= m) { D = d; kF = k; xF = x; yF = y; break outer; }
      }
    } else {
      // (k + d) must stay even, so the bounds are adjusted to d's parity.
      let klo = -d < -m ? -m : -d;
      if (((klo + d) & 1) !== 0) klo++;
      let khi = d < n ? d : n;
      if (((khi + d) & 1) !== 0) khi--;
      let carry = (klo + d) / 2 > 0 && klo - 1 >= -m ? V[prevOff + (klo + d) / 2 - 1] : NO;
      for (let k = klo, idx = (klo + d) / 2; k <= khi; k += 2, idx++) {
        const rem = idx > 0 && k - 1 >= -m ? carry : NO;
        const add = idx < d && k + 1 <= n ? V[prevOff + idx] : NO;
        carry = add;
        const canRemove = rem !== NO && rem + 1 < n;
        const canAdd = add !== NO && add - k < m;
        if (!canRemove && !canAdd) { V[curOff + idx] = NO; continue; }
        const byDeletion = canRemove ? rem + 1 : -2;
        const byInsertion = canAdd ? add : -2;
        x = byDeletion >= byInsertion ? rem + 1 : add;
        y = x - k;
        while (ap[x + 1] === bp[y + 1]) { x++; y++; }
        V[curOff + idx] = x;
        if (x + 1 >= n && y + 1 >= m) { D = d; kF = k; xF = x; yF = y; break outer; }
      }
    }
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');
  // Rebuild the script backwards from (D, kF, xF, yF). At each layer the
  // choice is recomputed from V[d-1] with the same tie-break, so the walk
  // follows exactly the path the forward search took; the snake length is
  // the gap between the post-edit point and the layer's endpoint. The
  // diagonal guards match the forward loop's narrowed range.
  const rev = [];
  const pushRev = (kind, count) => {
    if (count <= 0) return;
    const last = rev[rev.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else rev.push({ kind, count });
  };
  let d = D;
  let k = kF;
  x = xF;
  y = yF;
  while (d > 0) {
    const prevOff = rowOff(d - 1);
    const idx = (k + d) / 2;
    const rem = idx > 0 && k - 1 >= -m ? V[prevOff + idx - 1] : NO;
    const add = idx < d && k + 1 <= n ? V[prevOff + idx] : NO;
    const canRemove = rem !== NO && rem + 1 < n;
    const canAdd = add !== NO && add - k < m;
    const byDeletion = canRemove ? rem + 1 : -2;
    const byInsertion = canAdd ? add : -2;
    const isDel = byDeletion >= byInsertion;
    const xPrev = isDel ? rem : add;
    const kPrev = isDel ? k - 1 : k + 1;
    const yPrev = xPrev - kPrev;
    const xs = isDel ? xPrev + 1 : xPrev;
    pushRev(KEEP, x - xs);
    pushRev(isDel ? DELETE : INSERT, 1);
    x = xPrev;
    y = yPrev;
    k = kPrev;
    d--;
  }
  pushRev(KEEP, x + 1);
  rev.reverse();
  return rev;
}

// Write one patch line: the line is cut from the original text by its
// recorded offsets (String.slice makes a view, it does not copy), and a
// last line without a trailing '\n' is written with the '\n%\n' marker.
// Whole-run slicing was tried first (one replaceAll per run) and measured
// ~45 ms slower per 4-case round: runs are short, so the per-call
// replaceAll overhead dominates the one slice it saves.
function writeLine(out, text, tok, i, op) {
  const line = text.slice(tok.starts[i], tok.ends[i]);
  if (i === tok.count - 1 && tok.bare) out.push(`${op}${line}\n%\n`);
  else out.push(`${op}${line}`);
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  // Identical texts: header only, no hunks.
  if (oldText === newText) {
    const n = countLines(oldText);
    return `${FORMAT} old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }
  const table = new InternTable();
  table.texts = [oldText, newText];
  const a = tokenize(oldText, table, 0);
  const b = tokenize(newText, table, 1);
  const n = a.count;
  const m = b.count;
  const aIds = a.ids;
  const bIds = b.ids;
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  // The middle runs, with prefix/suffix KEEP runs merged in.
  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  if (prefix > 0) pushRun(KEEP, prefix);
  let mid;
  try {
    mid = editRunsFlat(aIds.subarray(prefix, n - suffix), bIds.subarray(prefix, m - suffix));
  } catch (e) {
    if (!(e instanceof FallbackSignal)) throw e;
    mid = editRunsObjects(aIds.subarray(prefix, n - suffix), bIds.subarray(prefix, m - suffix));
  }
  for (const r of mid) pushRun(r.kind, r.count);
  if (suffix > 0) pushRun(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) { o += r.count; p += r.count; continue; }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) { c.dels += r.count; o += r.count; deleted += r.count; }
    else { c.ins += r.count; p += r.count; inserted += r.count; }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) writeLine(out, oldText, a, at, '=');
      for (let i = 0; i < c.dels; i++) writeLine(out, oldText, a, c.o + i, '-');
      for (let i = 0; i < c.ins; i++) writeLine(out, newText, b, c.p + i, '+');
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) writeLine(out, oldText, a, at, '=');
  }
  return out.join('');
}
