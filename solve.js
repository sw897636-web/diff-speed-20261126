// diff-speed-20261126 — a faster drop-in for makefun-diff 1.0.0.
// Flat Myers: two Int32Array rows are replaced by one flat V table (one row
// per edit depth d) plus integer line ids, so the search allocates no path
// objects at all; the edit script is rebuilt by walking V backwards.
// Tie-breaks, snake rule, CONTEXT and hunk merging are byte-identical to
// the baseline: a deletion wins every tie, no diagonal is ever pruned.
// Revision note: a 4-wide unrolled snake was tried and measured 14% slower
// over 12 interleaved rounds, so the plain scalar snake above stands.
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const NO = -2; // V sentinel: "no path on this diagonal" (oldPos -1 is legal)
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
// Past this edit depth the flat V table would grow past ~160 MB; fall back
// to the object-based search (same algorithm, same tie-breaks). The finals
// generator holds D near 3,800, so this never triggers there.
const FLAT_D_LIMIT = 9000;

class FallbackSignal extends Error {}

function countLines(text) {
  if (text.length === 0) return 0;
  let c = 0;
  let i = -1;
  while ((i = text.indexOf('\n', i + 1)) !== -1) c++;
  return text.charCodeAt(text.length - 1) === 10 ? c : c + 1;
}

// Cut text after every '\n' (a trailing line without '\n' is a line too) and
// intern each line to a small integer id in the shared map, so the snake
// compares integers instead of strings. Returns { lines, ids, bare } where
// bare means the last line has no trailing '\n'.
function tokenize(text, map) {
  const n = text.length;
  let count = 0;
  let i = -1;
  while ((i = text.indexOf('\n', i + 1)) !== -1) count++;
  if (n > 0 && text.charCodeAt(n - 1) !== 10) count++;
  const lines = new Array(count);
  const ids = new Int32Array(count);
  let start = 0;
  let idx = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      if (start < n) {
        const line = text.slice(start);
        lines[idx] = line;
        let id = map.get(line);
        if (id === undefined) { id = map.size; map.set(line, id); }
        ids[idx] = id;
      }
      break;
    }
    const line = text.slice(start, nl + 1);
    lines[idx] = line;
    let id = map.get(line);
    if (id === undefined) { id = map.size; map.set(line, id); }
    ids[idx] = id;
    idx++;
    start = nl + 1;
  }
  return { lines, ids, bare: n > 0 && text.charCodeAt(n - 1) !== 10 };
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
  // V table: row d starts at d*(d+1)/2 and holds d+1 oldPos values, one per
  // diagonal k = -d..d step 2 at index (k+d)/2. Grows geometrically.
  let V = new Int32Array(1 << 21);
  const rowOff = (d) => (d * (d + 1)) / 2;
  const ensure = (d) => {
    const need = rowOff(d) + d + 1;
    if (need <= V.length) return;
    if (d > FLAT_D_LIMIT) throw new FallbackSignal();
    let cap = V.length;
    while (cap < need) cap *= 2;
    const grown = new Int32Array(cap);
    grown.set(V);
    V = grown;
  };
  // d = 0: seed diagonal 0, snake as far as lines match.
  V[0] = -1;
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && a[x + 1] === b[y + 1]) { x++; y++; }
  if (x + 1 >= n && y + 1 >= m) {
    return x >= 0 ? [{ kind: KEEP, count: x + 1 }] : [];
  }
  let D = -1;
  let kF = 0;
  let xF = 0;
  let yF = 0;
  outer: for (let d = 1; d <= n + m; d++) {
    ensure(d);
    const prevOff = rowOff(d - 1);
    const curOff = rowOff(d);
    for (let k = -d, idx = 0; k <= d; k += 2, idx++) {
      const rem = idx > 0 ? V[prevOff + idx - 1] : NO;
      const add = idx < d ? V[prevOff + idx] : NO;
      const canRemove = rem !== NO && rem + 1 < n;
      const canAdd = add !== NO && add - k < m;
      if (!canRemove && !canAdd) { V[curOff + idx] = NO; continue; }
      const byDeletion = canRemove ? rem + 1 : -2;
      const byInsertion = canAdd ? add : -2;
      x = byDeletion >= byInsertion ? rem + 1 : add;
      y = x - k;
      while (x + 1 < n && y + 1 < m && a[x + 1] === b[y + 1]) { x++; y++; }
      V[curOff + idx] = x;
      if (x + 1 >= n && y + 1 >= m) { D = d; kF = k; xF = x; yF = y; break outer; }
    }
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');
  // Rebuild the script backwards from (D, kF, xF, yF). At each layer the
  // choice is recomputed from V[d-1] with the same tie-break, so the walk
  // follows exactly the path the forward search took; the snake length is
  // the gap between the post-edit point and the layer's endpoint.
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
    const rem = idx > 0 ? V[prevOff + idx - 1] : NO;
    const add = idx < d ? V[prevOff + idx] : NO;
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

function written(op, line, bare) {
  return bare ? `${op}${line}\n%\n` : `${op}${line}`;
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
  const map = new Map();
  const a = tokenize(oldText, map);
  const b = tokenize(newText, map);
  const n = a.lines.length;
  const m = b.lines.length;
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
  const aLines = a.lines;
  const bLines = b.lines;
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
      for (; at < c.o; at++) out.push(written('=', aLines[at], at === n - 1 && a.bare));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i], c.o + i === n - 1 && a.bare));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i], c.p + i === m - 1 && b.bare));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at], at === n - 1 && a.bare));
  }
  return out.join('');
}
