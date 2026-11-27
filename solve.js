// diff-speed-01: a faster drop-in for makefun-diff 1.0.0. Variant C.
//
// Same algorithm and same answers as variant A (Myers's greedy search with
// the reference's tie-break, written from the specification in RULES.txt),
// with the search itself moved into a small WebAssembly core (built by
// variants/C/build/wasm-build.mjs from the same specification, instruction
// by instruction; the module is embedded below as base64 and instantiated
// through the standard WebAssembly API, with no network and no file reads),
// plus three exact micro-optimisations that do not change any value the
// search computes:
//  * the trace is preallocated once for an edit distance of 6144 (the
//    generator's worst case is near 4,700, so it never grows in practice)
//    instead of being doubled up level by level with a copy each time;
//  * the two candidates of one diagonal are read rolling: the insertion
//    candidate of diagonal k is the deletion candidate of diagonal k + 2,
//    so each level reads its previous row once per diagonal, not twice;
//  * the middle of the texts is copied once into arrays with a sentinel
//    past each end (different sentinels, so they never compare equal),
//    which lets the snake run with no bounds checks at all: it stops at
//    a real mismatch or at a sentinel, exactly as the reference stops at
//    a mismatch or at a text's end.
//
// Nothing is cached from one case to the next: the interning map is built
// fresh per case, and the trace is scratch memory that every run overwrites
// in full for every diagonal it reads. When the WebAssembly core cannot run
// (it fails to instantiate, or the edit distance outgrows its trace), the
// entry falls back to the pure-JavaScript search below, which computes the
// same script; the fallback is what the entry's correctness rests on.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** Edit distances the trace is preallocated for (worst case near 4,700). */
const TRACE_D_CAP = 6144;

/** The trace of furthest reaches. Row d starts at index d*d, length 2d+1. */
let trace = null;

/** Grow the trace so row d fits; returns the (possibly new) buffer. */
function ensureTrace(d) {
  const need = (d + 1) * (d + 1);
  if (trace !== null && need <= trace.length) return trace;
  let size = (TRACE_D_CAP + 1) * (TRACE_D_CAP + 1);
  while (size < need) size *= 2;
  const next = new Int32Array(size);
  if (trace !== null) next.set(trace);
  trace = next;
  return trace;
}

/**
 * Intern one text's lines: parts is text.split('\n'). Line i is parts[i]
 * plus a '\n' when i < parts.length - 1; the last part, when non-empty, is
 * a line with no newline. Two lines share an id exactly when they are the
 * same code units, newline included, so the map holds one base number per
 * distinct line body and the id is base*2 (+1 for the line without '\n').
 * Returns [ids, nextBase].
 */
function internParts(parts, map, nextBase) {
  const lp = parts.length;
  const count = lp - 1 + (parts[lp - 1] !== '' ? 1 : 0);
  const ids = new Int32Array(count);
  for (let i = 0; i < lp - 1; i++) {
    const s = parts[i];
    let base = map.get(s);
    if (base === undefined) {
      base = nextBase;
      nextBase++;
      map.set(s, base);
    }
    ids[i] = base * 2;
  }
  if (parts[lp - 1] !== '') {
    const s = parts[lp - 1];
    let base = map.get(s);
    if (base === undefined) {
      base = nextBase;
      nextBase++;
      map.set(s, base);
    }
    ids[lp - 1] = base * 2 + 1;
  }
  return [ids, nextBase];
}

/**
 * The runs of the edit script of a[0..n) into b[0..m): [{ kind, count }] in
 * order, kinds KEEP/DELETE/INSERT. a and b carry a sentinel past their end
 * (a[n] = -1, b[m] = -2), so the snake needs no bounds checks. Myers's
 * greedy search with the trace, then a walk backwards through the trace
 * to rebuild the script.
 */
function myersRuns(a, b, n, m) {
  if (n === 0) return m === 0 ? [] : [{ kind: INSERT, count: m }];
  if (m === 0) return [{ kind: DELETE, count: n }];
  const kf = n - m;

  // d = 0: the snake from the start.
  let x = 0;
  let y = 0;
  while (a[x] === b[y]) {
    x++;
    y++;
  }
  let V = ensureTrace(0);
  V[0] = x;
  if (x === n && y === m) return [{ kind: KEEP, count: x }];

  let D = -1;
  for (let d = 1; d <= n + m; d++) {
    V = ensureTrace(d);
    const base = d * d;
    const prev = (d - 1) * (d - 1);
    let wi = base; // write index of diagonal k in row d: base + k + d
    // Rolling candidates: vm is the furthest reach of level d - 1 on
    // diagonal k - 1 (-1 when k = -d: no such diagonal), vp that on
    // diagonal k + 1 (-1 when k = d). After each diagonal, the vp just
    // used becomes the next diagonal's vm.
    let vm = -1;
    let vp = V[prev]; // diagonal -(d - 1) of level d - 1, index 0
    let done = false;
    for (let k = -d; k <= d; k += 2, wi += 2) {
      // The deletion candidate reaches vm (old lines consumed before the
      // move) and is usable while it has an old line left to delete; the
      // insertion candidate reaches vp - 1 and is usable while it has a
      // new line left to insert. The deletion wins ties, as specified.
      let delVal = -2;
      let insVal = -2;
      let delX = 0;
      let insX = 0;
      if (vm >= 0 && vm < n) {
        delVal = vm;
        delX = vm + 1;
      }
      if (vp >= 0 && vp - k <= m) {
        insVal = vp - 1;
        insX = vp;
      }
      let xx;
      if (delVal === -2 && insVal === -2) {
        V[wi] = -1;
      } else {
        xx = delVal >= insVal ? delX : insX;
        let yy = xx - k;
        while (a[xx] === b[yy]) {
          xx++;
          yy++;
        }
        V[wi] = xx;
        if (xx === n && yy === m) {
          D = d;
          done = true;
          break;
        }
      }
      vm = vp;
      // The next diagonal's insertion candidate is level d - 1 on
      // diagonal k + 3, which exists exactly when k + 2 < d - 1.
      vp = k + 2 < d - 1 ? V[prev + k + d + 2] : -1;
    }
    if (done) break;
  }
  if (D < 0) throw new Error('diff-speed-01: the search ended without reaching both ends');

  // Walk backwards from (D, kf): at each level, re-derive the move the
  // forward search took from the same two trace values, then unwind the
  // snake that followed it. Segments come out in reverse order.
  const segs = [];
  let k = kf;
  x = n;
  for (let d = D; d >= 1; d--) {
    const prev = (d - 1) * (d - 1);
    const vm = k > -d + 1 ? V[prev + k + d - 2] : -1;
    const vp = k < d - 1 ? V[prev + k + d] : -1;
    let delVal = -2;
    let insVal = -2;
    if (vm >= 0 && vm < n) delVal = vm;
    if (vp >= 0 && vp - k <= m) insVal = vp - 1;
    if (delVal >= insVal) {
      // Deletion: the move landed at (vm + 1, vm + 1 - k); the snake ran
      // from there to (x, x - k).
      const keeps = x - (vm + 1);
      if (keeps > 0) segs.push([KEEP, keeps]);
      segs.push([DELETE, 1]);
      x = vm;
      k = k - 1;
    } else {
      // Insertion: the move landed at (vp, vp - k); the snake ran from
      // there to (x, x - k).
      const keeps = x - vp;
      if (keeps > 0) segs.push([KEEP, keeps]);
      segs.push([INSERT, 1]);
      x = vp;
      k = k + 1;
    }
  }
  // Level 0: the snake from the start to (x, x) is all kept lines.
  if (x > 0) segs.push([KEEP, x]);

  const runs = [];
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === seg[0]) last.count += seg[1];
    else runs.push({ kind: seg[0], count: seg[1] });
  }
  return runs;
}

/** One patch line: its op, the line, a newline, and '%' when it had none. */
function pushLine(out, op, text, hasNL) {
  if (hasNL) out.push(op, text, '\n');
  else out.push(op, text, '\n%\n');
}

/**
 * The patch of the two texts, from their split parts and the runs over
 * their line counts. Mirrors the reference's hunk building exactly.
 */
function buildPatch(oldParts, newParts, runs, n, m) {
  // The change runs: each a stretch of deletions and insertions between
  // two kept lines, at old line o and new line p.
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
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * 3 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * 3) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  const oldNL = oldParts.length - 1; // line i of old ends '\n' exactly when i < oldNL
  const newNL = newParts.length - 1;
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
      for (; at < c.o; at++) pushLine(out, '=', oldParts[at], at < oldNL);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', oldParts[c.o + i], c.o + i < oldNL);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', newParts[c.p + i], c.p + i < newNL);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', oldParts[at], at < oldNL);
  }
  return out.join('');
}


/** The WebAssembly core (variants/C/build/wasm-build.mjs), as base64. */
const WASM_B64 = 'AGFzbQEAAAABDAFgB39/f39/f38BfwMCAQAFBwEBgCCAgAQHEQIGbWVtb3J5AgAEZGlmZgAACvIHAe8HARh/QQEhHiACIANrIQdBACEKQQAhCwJAA0AgACAKQQJ0aigCACABIAtBAnRqKAIARw0BIApBAWohCiALQQFqIQsMAAsLIAohGyAEQQBBAnRqIBs2AgAgCiACRiALIANGcQRAQQAhFwVBfyEXQQEhCEEAIRgCQANAIAggAiADakoNASAIQQFqIAhBAWpsIAVKBEBBfw8LIAggCGwhDCAIQQFrIAhBAWtsIQ0gDCEOQX8hDyAEIA1BAnRqKAIAIRBBACAIayEJAkADQCAJIAhKDQFBfiERQX4hEkEAIRNBACEUIA9BAE4gDyACSHEEQCAPIREgD0EBaiETCyAQQQBOIBAgCWsgA0xxBEAgEEEBayESIBAhFAsgEUF+RiASQX5GcQRAQX8hGyAEIA5BAnRqIBs2AgAFIBEgEk4EQCATIRUFIBQhFQsgFSAJayEWAkADQCAAIBVBAnRqKAIAIAEgFkECdGooAgBHDQEgFUEBaiEVIBZBAWohFgwACwsgFSEbIAQgDkECdGogGzYCACAVIAJGIBYgA0ZxBEAgCCEXQQEhGAwDCwsgECEPIAlBAmogCEEBa0gEQCANIAlqIAhqQQJqIRwgBCAcQQJ0aigCACEQBUF/IRALIAlBAmohCSAOQQJqIQ4MAAsLIBgNASAIQQFqIQgMAAsLIBdBAEgEQEF+DwsLIBchCEEAIRkgByEJIAIhCgJAA0AgCEEBSA0BIAhBAWsgCEEBa2whDSAJQQAgCGtBAWpKBEAgDSAJaiAIakECayEcIAQgHEECdGooAgAhDwVBfyEPCyAJIAhBAWtIBEAgDSAJaiAIaiEcIAQgHEECdGooAgAhEAVBfyEQC0F+IRFBfiESIA9BAE4gDyACSHEEQCAPIRELIBBBAE4gECAJayADTHEEQCAQQQFrIRILIBEgEk4EQCAKIA9BAWprIRogGkEASgRAIAYgGUEDdGohHUEAIRsgHSAbNgIAIB1BBGohHCAaIRsgHCAbNgIAIBlBAWohGQsgBiAZQQN0aiEdQQEhGyAdIBs2AgAgHUEEaiEcIB4hGyAcIBs2AgAgGUEBaiEZIA8hCiAJQQFrIQkFIAogEGshGiAaQQBKBEAgBiAZQQN0aiEdQQAhGyAdIBs2AgAgHUEEaiEcIBohGyAcIBs2AgAgGUEBaiEZCyAGIBlBA3RqIR1BAiEbIB0gGzYCACAdQQRqIRwgHiEbIBwgGzYCACAZQQFqIRkgECEKIAlBAWohCQsgCEEBayEIDAALCyAKQQBKBEAgBiAZQQN0aiEdQQAhGyAdIBs2AgAgHUEEaiEcIAohGyAcIBs2AgAgGUEBaiEZCyAZDws=';

/** The instantiated core, or null when it cannot run; undefined until tried. */
let wasmState;

/** Instantiate the core once per process; null when it cannot run. */
function getWasm() {
  if (wasmState !== undefined) return wasmState;
  try {
    const bytes = Uint8Array.from(atob(WASM_B64), (ch) => ch.charCodeAt(0));
    const mod = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(mod, {});
    wasmState = { diff: instance.exports.diff, view: new Int32Array(instance.exports.memory.buffer) };
  } catch (e) {
    wasmState = null;
  }
  return wasmState;
}

/**
 * The edit script's runs, via the WebAssembly core when it runs, else via
 * the JavaScript search below. The core writes the segments (kind, count)
 * in reverse order; they are read back, reversed and merged here.
 */
function myersRunsFast(A, B, na, ma) {
  if (na === 0) return ma === 0 ? [] : [{ kind: INSERT, count: ma }];
  if (ma === 0) return [{ kind: DELETE, count: na }];
  const w = getWasm();
  if (w === null) return myersRuns(A, B, na, ma);
  try {
    const view = w.view;
    const aOff = 0;
    const bOff = na + 1;
    const traceOff = bOff + ma + 1;
    const traceCells = (TRACE_D_CAP + 1) * (TRACE_D_CAP + 1);
    const segsOff = traceOff + traceCells;
    view.set(A, aOff);
    view.set(B, bOff);
    const segCount = w.diff(aOff * 4, bOff * 4, na, ma, traceOff * 4, traceCells, segsOff * 4);
    if (segCount < 0) return myersRuns(A, B, na, ma);
    const runs = [];
    for (let i = segCount - 1; i >= 0; i--) {
      const kind = view[segsOff + i * 2];
      const count = view[segsOff + i * 2 + 1];
      const last = runs[runs.length - 1];
      if (last !== undefined && last.kind === kind) last.count += count;
      else runs.push({ kind, count });
    }
    return runs;
  } catch (e) {
    return myersRuns(A, B, na, ma);
  }
}

/** makefun-diff 1.0.0's answer for one case's input, { old, new }. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed-01: the input is { old, new }, two strings');
  }
  const oldParts = input.old.split('\n');
  const newParts = input.new.split('\n');
  const map = new Map();
  let nextBase = 0;
  let a;
  let b;
  [a, nextBase] = internParts(oldParts, map, nextBase);
  [b, nextBase] = internParts(newParts, map, nextBase);
  const n = a.length;
  const m = b.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  const pn = n < m ? n : m;
  while (prefix < pn && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  // The middle, copied once with a sentinel past each end so the search's
  // snake needs no bounds checks (the sentinels differ, so they never
  // compare equal and the snake stops exactly at a text's end).
  const na = n - prefix - suffix;
  const ma = m - prefix - suffix;
  const A = new Int32Array(na + 1);
  A.set(a.subarray(prefix, n - suffix));
  A[na] = -1;
  const B = new Int32Array(ma + 1);
  B.set(b.subarray(prefix, m - suffix));
  B[ma] = -2;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...myersRunsFast(A, B, na, ma));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  return buildPatch(oldParts, newParts, runs, n, m);
}
