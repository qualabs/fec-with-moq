// Replays the loss of subscribe-check traces (--trace-out) under other send schedules.
//
//   node scripts/interleave-sim.ts TRACE... [--pace-source 0.5] [--pace-repair 0.4] [--margin 5] [--json]
//
// 1. Each datagram's send time comes from the publisher's paced schedule (src/publisher.ts): block b's
//    source j at b·P + j·ps·P/k, rung r's n-th repair at b·P + ps·P·(k−1)/k + E + n·pr·P/m_r, all rungs
//    in parallel, E the encoding time. The arrivals fit it with a per-block offset (linear in b, from
//    the source) and E (from the repair); the fit's residual is reported.
// 2. The loss process is the set of those send times whose datagram didn't arrive.
// 3. A candidate schedule moves datagrams to new send times. A datagram is lost if the datagram sent
//    nearest that time today was lost (a rung's own when it ties): loss depends on the send time only,
//    not on the datagram's track, size or count around it. A schedule that only reorders today's
//    datagrams (full interleave) gives each one the fate of the datagram whose place it takes.
// 4. A block decodes iff its missing source ≤ its repair received and k + the e-th repair index ≤ 255
//    (web/fec-decoder's recoverSymbols); on today's schedule this must reproduce subscribe-check.
// Only blocks at least --margin blocks inside the counted ones are compared, the same in every schedule.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { rungSlices } from "fec-decoder/src/schedule.ts";
import { parseTrace, type Trace } from "../src/trace.ts";

export interface Pacing { periodMs: number; paceSource: number; paceRepair: number }

export interface Sym {
  block: number;
  /** 0 for src, r for rung r. */
  track: number;
  index: number;
  /** Repair: the global repair index; source: the column. */
  global: number;
  /** Send time today, ms from block 0's slot. */
  t: number;
  lost: boolean;
  at?: number;
}

export interface Block { block: number; k: number; sent: number[]; status: string; syms: Sym[] }

export interface Fit { offsetMs: number; driftPpm: number; encodeMs: number; residual: { src: Stats; repair: Stats } }

interface Stats { n: number; median: number; p95: number; max: number }

export interface Replay { blocks: Block[]; fit: Fit; pacing: Pacing; encodeMs: number }

const quantile = (xs: number[], q: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const stats = (xs: number[]): Stats => ({ n: xs.length, median: quantile(xs, 0.5), p95: quantile(xs, 0.95), max: Math.max(...xs) });

export function repairStart(b: number, k: number, p: Pacing, encodeMs: number): number {
  return b * p.periodMs + p.paceSource * p.periodMs * (k - 1) / k + encodeMs;
}

export function sendTime(b: number, k: number, track: number, n: number, m: number, p: Pacing, encodeMs: number): number {
  return track === 0 ? b * p.periodMs + n * p.paceSource * p.periodMs / k
    : repairStart(b, k, p, encodeMs) + n * p.paceRepair * p.periodMs / m;
}

/** Today's schedule for every counted block of a trace, with each datagram's fate and arrival. */
export function replay(trace: Trace, pace: Omit<Pacing, "periodMs">): Replay {
  const { header } = trace;
  const pacing: Pacing = { periodMs: header.blockSeconds * 1000, ...pace };
  const fracs = header.rungFractions;
  const at = new Map<string, number>();
  for (const d of trace.datagrams) at.set(`${d.block},${d.track},${d.index}`, d.at);
  const blocks: Block[] = trace.blocks.map(({ block, status, sent }) => {
    const k = sent[0], starts = rungSlices(k, fracs).map((s) => s.start), syms: Sym[] = [];
    header.tracks.forEach((name, track) => {
      for (let n = 0; n < sent[track]; n++) {
        const a = at.get(`${block},${name},${n}`);
        syms.push({ block, track, index: n, global: track ? starts[track - 1] + n : n, t: sendTime(block, k, track, n, sent[track], pacing, 0),
          lost: a === undefined, at: a });
      }
    });
    return { block, k, sent, status, syms };
  });
  const fit = fitArrivals(blocks, pacing);
  for (const b of blocks) for (const s of b.syms) if (s.track) s.t += fit.encodeMs;
  return { blocks, fit, pacing, encodeMs: fit.encodeMs };
}

/** Arrival = send + offset + drift·send + jitter: offset and drift from each block's median source delay, E from the repair. */
export function fitArrivals(blocks: Block[], p: Pacing): Fit {
  const pts: [number, number][] = [];
  for (const b of blocks) {
    const d = b.syms.filter((s) => s.track === 0 && !s.lost).map((s) => s.at! - s.t);
    if (d.length) pts.push([b.block * p.periodMs, quantile(d, 0.5)]);
  }
  const n = pts.length, mx = pts.reduce((s, [x]) => s + x, 0) / n, my = pts.reduce((s, [, y]) => s + y, 0) / n;
  const sxx = pts.reduce((s, [x]) => s + (x - mx) ** 2, 0);
  const slope = sxx ? pts.reduce((s, [x, y]) => s + (x - mx) * (y - my), 0) / sxx : 0;
  const off = (t: number) => my + slope * (t - mx);
  const encodeMs = quantile(blocks.flatMap((b) => b.syms.filter((s) => s.track && !s.lost).map((s) => s.at! - off(s.t) - s.t)), 0.5) || 0;
  const res = (src: boolean) => blocks.flatMap((b) => b.syms.filter((s) => !s.lost && (s.track === 0) === src)
    .map((s) => Math.abs(s.at! - off(s.t) - s.t - (src ? 0 : encodeMs))));
  return { offsetMs: off(0), driftPpm: slope * 1e6, encodeMs, residual: { src: stats(res(true)), repair: stats(res(false)) } };
}

export type Outcome = "intact" | "recovered" | "lost";

/** recoverSymbols' rule over the datagrams that arrived. */
export function decode(k: number, syms: { track: number; global: number; lost: boolean }[]): Outcome {
  const e = syms.filter((s) => s.track === 0 && !s.lost).length;
  const missing = k - e;
  if (missing <= 0) return "intact";
  const rows = syms.filter((s) => s.track && !s.lost).map((s) => s.global).sort((x, y) => x - y);
  return rows.length >= missing && k + rows[missing - 1] <= 255 ? "recovered" : "lost";
}

/** Today's fates by send time: the nearest datagram's, a same-track one on a tie. */
export class LossProcess {
  private readonly t: number[];
  private readonly s: Sym[];
  constructor(blocks: Block[]) {
    this.s = blocks.flatMap((b) => b.syms).sort((x, y) => x.t - y.t);
    this.t = this.s.map((x) => x.t);
  }
  lostAt(t: number, track: number): boolean {
    let lo = 0, hi = this.t.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.t[m] < t) lo = m + 1; else hi = m; }
    const cands = [lo - 1, lo].filter((i) => i >= 0 && i < this.t.length);
    const best = Math.min(...cands.map((i) => Math.abs(this.t[i] - t)));
    const ties: Sym[] = [];
    for (let i = cands[0]; i >= 0 && Math.abs(this.t[i] - t) === best; i--) ties.push(this.s[i]);
    for (let i = cands[0] + 1; i < this.t.length && Math.abs(this.t[i] - t) === best; i++) ties.push(this.s[i]);
    return (ties.find((x) => x.track === track) ?? ties[0]).lost;
  }
}

export interface Moved { block: number; track: number; global: number; t: number; lost: boolean }

export interface ScheduleResult {
  name: string;
  outcomes: Map<number, Outcome>;
  /** Datagrams sent over today's. */
  datagrams: number;
  /** Blocks short of source, and for those recovered, how long after today's end of their repair. */
  waits?: number[];
  waiting?: number;
}

const blockOutcomes = (r: Replay, moved: Moved[]) => {
  const by = new Map<number, Moved[]>();
  for (const m of moved) (by.get(m.block) ?? by.set(m.block, []).get(m.block)!).push(m);
  const k = new Map(r.blocks.map((b) => [b.block, b.k]));
  return new Map([...by].map(([b, ms]) => [b, decode(k.get(b)!, ms)]));
};

export function baseline(r: Replay): Moved[] {
  return r.blocks.flatMap((b) => b.syms.map((s) => ({ block: b.block, track: s.track, global: s.global, t: s.t, lost: s.lost })));
}

/**
 * Full interleave of depth n: blocks in groups of n (from the first counted block + `phase`), each
 * group's datagrams sent round-robin over the group's n slots, in the places of today's datagrams.
 * Blocks of an incomplete group at either end are left out.
 */
export function fullInterleave(r: Replay, n: number, phase: number): Moved[] {
  const first = r.blocks[0].block, out: Moved[] = [];
  const groups = new Map<number, Block[]>();
  for (const b of r.blocks) {
    const g = Math.floor((b.block - first - phase) / n);
    (groups.get(g) ?? groups.set(g, []).get(g)!).push(b);
  }
  for (const bs of groups.values()) {
    if (bs.length < n) continue;
    const lists = bs.map((b) => [...b.syms].sort((x, y) => x.t - y.t));
    const places = lists.flat().sort((x, y) => x.t - y.t);
    const order: Sym[] = [];
    for (let i = 0; order.length < places.length; i++) for (const l of lists) if (i < l.length) order.push(l[i]);
    order.forEach((s, i) => out.push({ block: s.block, track: s.track, global: s.global, t: places[i].t, lost: places[i].lost }));
  }
  return out;
}

/**
 * Repair-only interleave of depth n: source as today; block b's i-th repair datagram (today's order)
 * goes to slot b + i mod n. Each slot sends the repair it holds evenly over today's repair window.
 */
export function repairInterleave(r: Replay, n: number, loss: LossProcess): Moved[] {
  const out: Moved[] = [], slots = new Map<number, [number, number, Sym][]>();
  const kOf = new Map(r.blocks.map((b) => [b.block, b.k]));
  for (const b of r.blocks) {
    const rep = b.syms.filter((s) => s.track).sort((x, y) => x.t - y.t || x.track - y.track);
    rep.forEach((s, i) => {
      const slot = b.block + (i % n);
      (slots.get(slot) ?? slots.set(slot, []).get(slot)!).push([Math.floor(i / n), b.block, s]);
    });
    for (const s of b.syms) if (!s.track) out.push({ block: b.block, track: 0, global: s.global, t: s.t, lost: s.lost });
  }
  const meanK = r.blocks.reduce((s, b) => s + b.k, 0) / r.blocks.length;
  for (const [slot, list] of slots) {
    list.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const t0 = repairStart(slot, kOf.get(slot) ?? meanK, r.pacing, r.encodeMs), span = r.pacing.paceRepair * r.pacing.periodMs;
    list.forEach(([, block, s], q) => {
      const t = t0 + q * span / list.length;
      out.push({ block, track: s.track, global: s.global, t, lost: loss.lostAt(t, s.track) });
    });
  }
  return out;
}

/** More repair, no interleave: each rung at `frac` of k, over today's repair window. */
export function moreRepair(r: Replay, frac: number, loss: LossProcess): Moved[] {
  const out: Moved[] = [];
  const rungs = r.blocks[0].sent.length - 1;
  for (const b of r.blocks) {
    for (const s of b.syms) if (!s.track) out.push({ block: b.block, track: 0, global: s.global, t: s.t, lost: s.lost });
    rungSlices(b.k, Array(rungs).fill(frac)).forEach((sl, i) => {
      const m = sl.stop - sl.start;
      for (let n = 0; n < m; n++) {
        const t = sendTime(b.block, b.k, i + 1, n, m, r.pacing, r.encodeMs);
        out.push({ block: b.block, track: i + 1, global: sl.start + n, t, lost: loss.lostAt(t, i + 1) });
      }
    });
  }
  return out;
}

/** When a block short of source can decode: the send time of the repair datagram that completes it. */
function recoveryTimes(r: Replay, moved: Moved[]): Map<number, number | null> {
  const by = new Map<number, Moved[]>();
  for (const m of moved) (by.get(m.block) ?? by.set(m.block, []).get(m.block)!).push(m);
  const out = new Map<number, number | null>();
  for (const b of r.blocks) {
    const ms = by.get(b.block);
    if (!ms) continue;
    const missing = b.k - ms.filter((m) => !m.track && !m.lost).length;
    if (missing <= 0) continue;
    const rep = ms.filter((m) => m.track && !m.lost).sort((x, y) => x.t - y.t);
    out.set(b.block, decode(b.k, ms) === "lost" ? null : Math.max(...rep.slice(0, missing).map((m) => m.t)));
  }
  return out;
}

export interface Row { schedule: string; lost: number; lostMin: number; lostMax: number; always: number; waiting: number;
  waitRecovered: number; waitMeanMs: number; waitMaxMs: number; extraBandwidth: number }

export const SCHEDULES = { full: [2, 3, 4, 6], repairOnly: [2, 4, 6], moreRepair: [0.2, 0.25] };

/** Every schedule over one replay, on the blocks `margin` inside the counted ones. */
export function simulate(r: Replay, margin = 5): { rows: Row[]; baselineMismatch: number[]; evaluated: number } {
  const first = r.blocks[0].block, last = r.blocks.at(-1)!.block;
  const keep = (b: number) => b >= first + margin && b <= last - margin;
  const loss = new LossProcess(r.blocks);
  const base = baseline(r);
  const baseOut = blockOutcomes(r, base);
  const baselineMismatch = r.blocks.filter((b) => {
    const want = b.status === "missing" ? "lost" : b.status;
    return baseOut.get(b.block) !== want;
  }).map((b) => b.block);
  const sentToday = (bs: (b: number) => boolean) => base.filter((m) => bs(m.block)).length;
  const lostIn = (o: Map<number, Outcome>) => [...o].filter(([b, s]) => keep(b) && s === "lost").length;
  const endToday = new Map(r.blocks.map((b) => [b.block, repairStart(b.block, b.k, r.pacing, r.encodeMs) + r.pacing.paceRepair * r.pacing.periodMs]));
  const waitRow = (moved: Moved[]) => {
    const rec = [...recoveryTimes(r, moved)].filter(([b]) => keep(b));
    const waits = rec.filter(([, t]) => t !== null).map(([b, t]) => Math.max(0, t! - endToday.get(b)!));
    return { waiting: rec.length, waitRecovered: waits.length, waitMeanMs: waits.length ? waits.reduce((s, x) => s + x, 0) / waits.length : 0,
      waitMaxMs: waits.length ? Math.max(...waits) : 0 };
  };
  const rows: Row[] = [];
  const nKeep = r.blocks.filter((b) => keep(b.block)).length;
  rows.push({ schedule: "baseline", lost: lostIn(baseOut), lostMin: lostIn(baseOut), lostMax: lostIn(baseOut), always: 0,
    ...waitRow(base), extraBandwidth: 0 });
  for (const n of SCHEDULES.full) {
    const per = Array.from({ length: n }, (_, ph) => lostIn(blockOutcomes(r, fullInterleave(r, n, ph))));
    rows.push({ schedule: `full interleave N=${n}`, lost: per.reduce((s, x) => s + x, 0) / n, lostMin: Math.min(...per),
      lostMax: Math.max(...per), always: (n - 1) * r.pacing.periodMs, waiting: nKeep, waitRecovered: 0, waitMeanMs: 0, waitMaxMs: 0, extraBandwidth: 0 });
  }
  for (const n of SCHEDULES.repairOnly) {
    const moved = repairInterleave(r, n, loss), l = lostIn(blockOutcomes(r, moved));
    rows.push({ schedule: `repair interleave N=${n}`, lost: l, lostMin: l, lostMax: l, always: 0, ...waitRow(moved),
      extraBandwidth: moved.filter((m) => keep(m.block)).length / sentToday(keep) - 1 });
  }
  for (const f of SCHEDULES.moreRepair) {
    const moved = moreRepair(r, f, loss), l = lostIn(blockOutcomes(r, moved));
    rows.push({ schedule: `more repair ${r.blocks[0].sent.length - 1}×${f * 100} %`, lost: l, lostMin: l, lostMax: l, always: 0,
      ...waitRow(moved), extraBandwidth: moved.filter((m) => keep(m.block)).length / sentToday(keep) - 1 });
  }
  return { rows, baselineMismatch, evaluated: nKeep };
}

export function table(rows: Row[], blocks: number): string {
  const base = rows[0].lost;
  const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(0)} %`;
  const lines = ["| Schedule | Blocks lost of " + blocks + " (range) | Change | Added latency, every block | Blocks short of source; their wait past today's repair end, mean / max | Extra bandwidth |",
    "|---|---|---|---|---|---|"];
  for (const r of rows) {
    const lost = r.lostMin === r.lostMax ? `${r.lost}` : `${r.lost.toFixed(1)} (${r.lostMin} to ${r.lostMax})`;
    const change = r === rows[0] ? "n/a" : base ? pct(r.lost / base - 1) : r.lost ? "from 0" : "0";
    const wait = r.always ? "n/a" : `${r.waiting}; ${r.waitRecovered ? `${r.waitMeanMs.toFixed(0)} / ${r.waitMaxMs.toFixed(0)} ms` : "none recovered"}`;
    lines.push(`| ${r.schedule} | ${lost} | ${change} | ${r.always} ms | ${wait} | ${pct(r.extraBandwidth)} |`);
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const { values: a, positionals: files } = parseArgs({ allowPositionals: true, options: {
    "pace-source": { type: "string", default: "0.5" }, "pace-repair": { type: "string", default: "0.4" },
    margin: { type: "string", default: "5" }, json: { type: "boolean", default: false },
  } });
  if (!files.length) {
    console.error("usage: node scripts/interleave-sim.ts TRACE... [--pace-source 0.5] [--pace-repair 0.4] [--margin 5] [--json]");
    process.exit(2);
  }
  const pace = { paceSource: Number(a["pace-source"]), paceRepair: Number(a["pace-repair"]) };
  const all: Row[][] = [];
  let total = 0, mismatches = 0;
  const json: unknown[] = [];
  for (const f of files) {
    const r = replay(parseTrace(readFileSync(f, "utf8")), pace);
    const s = simulate(r, Number(a.margin));
    all.push(s.rows);
    total += s.evaluated;
    mismatches += s.baselineMismatch.length;
    const { fit } = r, rs = fit.residual;
    const counts = r.blocks.reduce((c, b) => ({ ...c, [b.status]: (c[b.status] ?? 0) + 1 }), {} as Record<string, number>);
    if (a.json) { json.push({ file: f, fit, counts, baselineMismatch: s.baselineMismatch, evaluated: s.evaluated, rows: s.rows }); continue; }
    console.log(`## ${f}\n`);
    console.log(`Blocks counted ${r.blocks.length} (${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")}), compared ${s.evaluated}. `
      + `Baseline replay vs subscribe-check: ${s.baselineMismatch.length ? `${s.baselineMismatch.length} block(s) differ: ${s.baselineMismatch.slice(0, 10).join(", ")}` : "identical"}.`);
    console.log(`Schedule fit: offset ${fit.offsetMs.toFixed(1)} ms, drift ${fit.driftPpm.toFixed(0)} ppm, encoding E ${fit.encodeMs.toFixed(1)} ms; `
      + `|residual| median / p95 / max: source ${rs.src.median.toFixed(1)} / ${rs.src.p95.toFixed(1)} / ${rs.src.max.toFixed(1)} ms, `
      + `repair ${rs.repair.median.toFixed(1)} / ${rs.repair.p95.toFixed(1)} / ${rs.repair.max.toFixed(1)} ms.\n`);
    console.log(table(s.rows, s.evaluated) + "\n");
  }
  if (a.json) console.log(JSON.stringify(json, null, 1));
  else if (files.length > 1) {
    const sum = all[0].map((row, i) => {
      const rs = all.map((x) => x[i]);
      const recovered = rs.reduce((s, x) => s + x.waitRecovered, 0);
      return { ...row, lost: rs.reduce((s, x) => s + x.lost, 0), lostMin: rs.reduce((s, x) => s + x.lostMin, 0),
        lostMax: rs.reduce((s, x) => s + x.lostMax, 0), waiting: rs.reduce((s, x) => s + x.waiting, 0), waitRecovered: recovered,
        waitMeanMs: recovered ? rs.reduce((s, x) => s + x.waitMeanMs * x.waitRecovered, 0) / recovered : 0,
        waitMaxMs: Math.max(...rs.map((x) => x.waitMaxMs)),
        extraBandwidth: rs.reduce((s, x) => s + x.extraBandwidth, 0) / rs.length };
    });
    console.log(`## All ${files.length} traces\n`);
    console.log("The range of a full interleave is the sum of each trace's minimum and maximum over the group alignments.\n");
    console.log(table(sum, total));
  }
  if (mismatches) process.exitCode = 1;
}
