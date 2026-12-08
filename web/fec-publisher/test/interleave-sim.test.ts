// The trace format and the interleave simulator on synthetic traces: no loss, and one burst.
//
//   node --test test/interleave-sim.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { rungSlices } from "fec-decoder/src/schedule.ts";
import { decode, replay, sendTime, simulate } from "../scripts/interleave-sim.ts";
import { parseTrace, traceText, type Trace } from "../src/trace.ts";

const PACE = { paceSource: 0.5, paceRepair: 0.4 }, P = { periodMs: 200, ...PACE };
const K = 100, FRACS = [0.15, 0.15, 0.15], TRACKS = ["src", "rep1", "rep2", "rep3"];

/** Blocks 0..n-1 of k = 100 sent on the paced schedule (E = 3 ms), arriving 40 ms later unless `drop(send time)`. */
function synthetic(n: number, drop: (t: number) => boolean): Trace {
  const slices = rungSlices(K, FRACS), sent = [K, ...slices.map((s) => s.stop - s.start)];
  const trace: Trace = { header: { trace: 1, wallMs: 0, perfMs: 0, readyMs: 0, url: "", ns: "", blockSeconds: 0.2, blocksPerGroup: 10,
    rungFractions: FRACS, tracks: TRACKS }, datagrams: [], blocks: [] };
  for (let b = 0; b < n; b++) {
    const syms: { track: number; global: number; lost: boolean }[] = [];
    TRACKS.forEach((track, r) => {
      for (let i = 0; i < sent[r]; i++) {
        const t = sendTime(b, K, r, i, sent[r], P, 3), lost = drop(t);
        syms.push({ track: r, global: r ? slices[r - 1].start + i : i, lost });
        if (!lost) trace.datagrams.push({ track, group: Math.floor(b / 10), object: (b % 10) * 256 + (r ? slices[r - 1].start + i : i), block: b, index: i, bytes: 1100, at: t + 40 });
      }
    });
    trace.blocks.push({ block: b, status: decode(K, syms), sent });
  }
  return parseTrace(traceText(trace));
}

test("the trace format round-trips", () => {
  const t = synthetic(2, (t) => t > 50 && t < 60);
  assert.deepEqual(parseTrace(traceText(t)), t);
  assert.equal(t.datagrams.length, 2 * 145 - 9);
});

test("no loss: the schedule fits exactly and no schedule loses a block", () => {
  const r = replay(synthetic(40, () => false), PACE);
  assert.ok(Math.abs(r.fit.offsetMs - 40) < 1e-3 && Math.abs(r.fit.encodeMs - 3) < 1e-3);
  assert.ok(r.fit.residual.src.max < 1e-3 && r.fit.residual.repair.max < 1e-3);
  const s = simulate(r);
  assert.deepEqual(s.baselineMismatch, []);
  assert.equal(s.evaluated, 30);
  for (const row of s.rows) assert.equal(row.lost, 0, row.schedule);
});

test("a 70 ms burst in one block's source: interleaving or 3×25 % repair recover it, repair-only interleaving can't", () => {
  const r = replay(synthetic(40, (t) => t >= 20 * 200 + 20 && t <= 20 * 200 + 90), PACE);
  const s = simulate(r);
  assert.deepEqual(s.baselineMismatch, []);
  const lost = Object.fromEntries(s.rows.map((x) => [x.schedule, x.lostMax]));
  assert.equal(lost.baseline, 1);
  for (const n of [2, 3, 4, 6]) assert.equal(lost[`full interleave N=${n}`], 0, `N=${n}`);
  for (const n of [2, 4, 6]) assert.equal(lost[`repair interleave N=${n}`], 1, `N=${n}`);
  assert.equal(lost["more repair 3×20 %"], 1);
  assert.equal(lost["more repair 3×25 %"], 0);
  const base = s.rows[0];
  assert.equal(base.waiting, 1);
  assert.equal(s.rows.find((x) => x.schedule === "more repair 3×25 %")!.extraBandwidth.toFixed(3), (30 / 145).toFixed(3));
});

test("a burst on the repair of block 20: repair-only interleaving moves it onto other blocks' repair", () => {
  // 25 source lost in block 20, and its whole repair window lost: lost today; with repair spread over
  // the next slots, most of its repair comes back.
  const r = replay(synthetic(40, (t) => (t >= 4000 + 10 && t < 4000 + 35) || (t >= 4000 + 100 && t <= 4000 + 190)), PACE);
  const s = simulate(r);
  const lost = Object.fromEntries(s.rows.map((x) => [x.schedule, x.lost]));
  assert.equal(lost.baseline, 1);
  assert.equal(lost["repair interleave N=4"], 0);
  const row = s.rows.find((x) => x.schedule === "repair interleave N=4")!;
  assert.equal(row.waiting, 1);
  assert.ok(row.waitMaxMs > 400 && row.waitMaxMs < 800, `${row.waitMaxMs}`);
});
