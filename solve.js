// A faster drop-in for makefun-diff 1.0.0.
//
// I started from the reference and asked what actually costs time there.
// Two things stood out: every step of its Myers search builds a little linked
// list of path pieces (an object per step, per diagonal), and every line
// comparison is a string comparison. The search itself is fine — it's the
// same greedy walk, furthest reach per diagonal, deletion winning ties — so
// I kept the search and changed what it walks on.
//
// Lines get interned to small ints first (one Map for both texts, so a line
// shared by old and new gets one id). The search then runs on ints, and the
// frontiers live in plain Int32Arrays, one per edit depth, so the path can be
// rebuilt at the end instead of carried along. Nothing is cached between
// cases: every call starts from a fresh Map.

const KEEP = 0;
const DEL = 1;
const INS = 2;

// Cut a text into lines the way the reference does: split after every "\n"
// (a "\r" is just part of the line), and a last line without "\n" is a line
// too. Each line also gets its interned id.
function splitLines(text, idsByLine) {
  const lines = [];
  const ids = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl < 0) break;
    const line = text.slice(start, nl + 1);
    lines.push(line);
    let id = idsByLine.get(line);
    if (id === undefined) {
      id = idsByLine.size;
      idsByLine.set(line, id);
    }
    ids.push(id);
    start = nl + 1;
  }
  if (start < text.length) {
    const line = text.slice(start);
    lines.push(line);
    let id = idsByLine.get(line);
    if (id === undefined) {
      id = idsByLine.size;
      idsByLine.set(line, id);
    }
    ids.push(id);
  }
  return { lines, ids: Int32Array.from(ids) };
}

// The middle of the diff, after the common prefix and suffix are trimmed
// away: Myers's greedy search over oldLines[oldLo..oldHi) into
// newLines[newLo..newHi), returning the runs [{ kind, count }] in order.
//
// frontiers[d] is the frontier after d edits: frontiers[d][k + d] says how
// far into the old text the best path on diagonal k has got, or -1 when no
// path of d edits reaches that diagonal at all. The search writes them down
// and the walk back below reads them, which is what lets the search itself
// stay allocation-free apart from one small array per depth.
function traceMiddle(oldLines, oldLo, oldHi, newLines, newLo, newHi) {
  const n = oldHi - oldLo;
  const m = newHi - newLo;
  if (n === 0 && m === 0) return [];
  // Slices, so the loops below don't carry the offsets around.
  const a = oldLines.subarray(oldLo, oldHi);
  const b = newLines.subarray(newLo, newHi);

  const frontiers = [];
  // d = 0 is just the opening run of equal lines.
  let firstRun = 0;
  while (firstRun < n && firstRun < m && a[firstRun] === b[firstRun]) firstRun++;
  frontiers.push(Int32Array.of(firstRun));
  if (firstRun === n && firstRun === m) return [{ kind: KEEP, count: n }];

  let doneD = -1;
  let doneK = 0;
  search: for (let d = 1; d <= n + m; d++) {
    const cur = new Int32Array(2 * d + 1);
    const prev = frontiers[d - 1];
    // j is k + d, stepping 0, 2, 4 ... 2d. The deletion comes from prev[j-2]
    // and the insertion from prev[j], so the indexing works out without
    // any arithmetic in here.
    for (let j = 0; j <= 2 * d; j += 2) {
      const k = j - d;
      // A deletion off the diagonal below reaches one old line further;
      // an insertion off the one above reaches the same old spot. The
      // deletion wins when they tie, and either one is out when it would
      // step past its text's end.
      let x = -1;
      if (j > 0) {
        const v = prev[j - 2];
        if (v >= 0 && v < n) x = v + 1;
      }
      if (j < 2 * d) {
        const v = prev[j];
        if (v >= 0 && v - k <= m && v > x) x = v;
      }
      if (x < 0) {
        cur[j] = -1;
        continue;
      }
      // Then follow the run of equal lines as far as it goes.
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      cur[j] = x;
      if (x === n && y === m) {
        doneD = d;
        doneK = k;
        frontiers.push(cur);
        break search;
      }
    }
    frontiers.push(cur);
  }
  if (doneD < 0) throw new Error('diff: the search ended without reaching both ends');

  // Walk the winning path backwards. At each depth the step into this
  // diagonal is re-decided exactly as the search decided it, so the walk
  // retraces the search's own path rather than inventing one.
  const backwards = [];
  let x = n;
  let y = m;
  let k = doneK;
  for (let d = doneD; d >= 1; d--) {
    const prev = frontiers[d - 1];
    let byDel = -1;
    let byIns = -1;
    if (k > -d) {
      const v = prev[k + d - 2];
      if (v >= 0 && v < n) byDel = v + 1;
    }
    if (k < d) {
      const v = prev[k + d];
      if (v >= 0 && v - k <= m) byIns = v;
    }
    const del = byDel >= byIns;
    const stepTo = del ? byDel : byIns;
    const snake = x - stepTo;
    if (snake > 0) backwards.push({ kind: KEEP, count: snake });
    backwards.push({ kind: del ? DEL : INS, count: 1 });
    x = del ? stepTo - 1 : stepTo;
    y = del ? stepTo - k : stepTo - k - 1;
    k = del ? k - 1 : k + 1;
  }
  if (x > 0) backwards.push({ kind: KEEP, count: x });

  // Flip it round. Two edits of a kind can end up next to each other when
  // the snake between them was empty; those are one run, not two.
  const runs = [];
  for (let i = backwards.length - 1; i >= 0; i--) {
    const r = backwards[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

// How the patch writes one line: the op, the line itself, and a "%" line of
// its own when the line ended its text without a newline.
function patchLine(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const idsByLine = new Map();
  const oldText = splitLines(input.old, idsByLine);
  const newText = splitLines(input.new, idsByLine);
  const a = oldText.lines;
  const b = newText.lines;
  const ai = oldText.ids;
  const bi = newText.ids;
  const n = a.length;
  const m = b.length;

  // Keep the lines both texts share at the start, then the ones they share
  // at the end of what's left; the search only runs on the middle.
  let prefix = 0;
  while (prefix < n && prefix < m && ai[prefix] === bi[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ai[n - 1 - suffix] === bi[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...traceMiddle(ai, prefix, n - suffix, bi, prefix, m - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // Gather the edits into change runs: a stretch of deletions and
  // insertions sitting between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // Hunks: change runs with at most 6 kept lines between them share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(patchLine('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(patchLine('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(patchLine('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(patchLine('=', a[at]));
  }
  return out.join('');
}
