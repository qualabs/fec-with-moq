// subscribe-check's per-datagram trace (--trace-out), for replaying a run's loss under other send
// schedules (scripts/interleave-sim.ts). Line 1 is a JSON header; then one line per datagram received,
//   d,TRACK,GROUP,OBJECT,BLOCK,INDEX,BYTES,AT
// INDEX the symbol's position in the block's track (a rung's from 0), AT ms on the subscriber's
// performance.now() clock (the header's perfMs is wall-clock wallMs); and one per counted block,
//   b,BLOCK,STATUS,N1,N2,...
// the datagrams each of the header's tracks sends for the block (k for src, the rung's slice), and
// subscribe-check's outcome (intact, recovered, lost, missing).

export interface TraceHeader {
  trace: 1;
  wallMs: number;
  perfMs: number;
  /** performance.now() of the last rung's SUBSCRIBE_OK. */
  readyMs: number;
  url: string;
  ns: string;
  blockSeconds: number;
  blocksPerGroup: number;
  rungFractions: number[];
  /** src, then the taken rungs: the order of a block line's counts. */
  tracks: string[];
}

export interface TraceDatagram { track: string; group: number; object: number; block: number; index: number; bytes: number; at: number }

export interface TraceBlock { block: number; status: string; sent: number[] }

export interface Trace { header: TraceHeader; datagrams: TraceDatagram[]; blocks: TraceBlock[] }

export function traceText({ header, datagrams, blocks }: Trace): string {
  const lines = [JSON.stringify(header)];
  for (const d of datagrams) lines.push(`d,${d.track},${d.group},${d.object},${d.block},${d.index},${d.bytes},${d.at.toFixed(3)}`);
  for (const b of blocks) lines.push(`b,${b.block},${b.status},${b.sent.join(",")}`);
  return lines.join("\n") + "\n";
}

export function parseTrace(text: string): Trace {
  const lines = text.split("\n").filter((l) => l);
  const header = JSON.parse(lines[0]) as TraceHeader;
  if (header.trace !== 1) throw new Error(`not a version 1 trace`);
  const datagrams: TraceDatagram[] = [], blocks: TraceBlock[] = [];
  for (const l of lines.slice(1)) {
    const f = l.split(",");
    if (f[0] === "d") {
      const [group, object, block, index, bytes, at] = f.slice(2).map(Number);
      datagrams.push({ track: f[1], group, object, block, index, bytes, at });
    } else if (f[0] === "b") blocks.push({ block: Number(f[1]), status: f[2], sent: f.slice(3).map(Number) });
    else throw new Error(`bad trace line: ${l.slice(0, 80)}`);
  }
  return { header, datagrams, blocks };
}
