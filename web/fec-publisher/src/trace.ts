// subscribe-check's per-datagram trace (--trace-out): what arrived and when, and what each counted
// block sent, to count frames lost and frames on time offline. Line 1 is a JSON header; then
// one line per datagram received,
//   d,TRACK,GROUP,OBJECT,BLOCK,INDEX,BYTES,AT
// INDEX the symbol's position in the block's track (a rung's from 0), AT ms on the subscriber's
// performance.now() clock (wall clock = the header's timeOriginMs + AT); and two per counted block,
//   b,BLOCK,STATUS,N1,N2,...
//   o,BLOCK,S1,S2,...
// the datagrams each of the header's tracks sends for the block (k for src, the rung's slice) and
// subscribe-check's outcome (intact, recovered, lost, missing); then the block's source object sizes
// (the SPAN layout's input, fec-decoder layoutBlock), from its datagrams or, when none arrived, the clip.
// Frame i of block b has the LOC timestamp slotRef.slotMs + ((b - slotRef.block) * blockObjects + i)
// * blockSeconds * 1000 / blockObjects (wall-clock ms), the publisher's stamping (media.ts frames).

export interface TraceHeader {
  /** The format version. */
  trace: 2;
  /** Wall-clock ms (Date.now()) at subscribe-check's start. */
  wallMs: number;
  /** performance.now() at the same instant. */
  perfMs: number;
  /** performance.timeOrigin: wall-clock ms of AT 0. */
  timeOriginMs: number;
  /** performance.now() of the last rung's SUBSCRIBE_OK. */
  readyMs: number;
  url: string;
  ns: string;
  blockSeconds: number;
  blocksPerGroup: number;
  /** Frames (source objects) per block. */
  blockObjects: number;
  /** The first decoded block and its first frame's LOC timestamp (wall-clock ms); null if none decoded. */
  slotRef: { block: number; slotMs: number } | null;
  rungFractions: number[];
  /** src, then the taken rungs: the order of a block line's counts. */
  tracks: string[];
}

export interface TraceDatagram { track: string; group: number; object: number; block: number; index: number; bytes: number; at: number }

export interface TraceBlock { block: number; status: string; sent: number[]; sizes: number[] }

export interface Trace { header: TraceHeader; datagrams: TraceDatagram[]; blocks: TraceBlock[] }

export function traceText({ header, datagrams, blocks }: Trace): string {
  const lines = [JSON.stringify(header)];
  for (const d of datagrams) lines.push(`d,${d.track},${d.group},${d.object},${d.block},${d.index},${d.bytes},${d.at.toFixed(3)}`);
  for (const b of blocks) {
    lines.push(`b,${b.block},${b.status},${b.sent.join(",")}`, `o,${b.block},${b.sizes.join(",")}`);
  }
  return lines.join("\n") + "\n";
}

export function parseTrace(text: string): Trace {
  const lines = text.split("\n").filter((l) => l);
  const header = JSON.parse(lines[0]) as TraceHeader;
  if (header.trace !== 2) throw new Error(`trace version ${header.trace}, not 2`);
  const datagrams: TraceDatagram[] = [], blocks: TraceBlock[] = [];
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i].split(",");
    if (f[0] === "d") {
      const [group, object, block, index, bytes, at] = f.slice(2).map(Number);
      datagrams.push({ track: f[1], group, object, block, index, bytes, at });
    } else if (f[0] === "b" && lines[i + 1]?.startsWith(`o,${f[1]},`)) {
      blocks.push({ block: Number(f[1]), status: f[2], sent: f.slice(3).map(Number), sizes: lines[++i].split(",").slice(2).map(Number) });
    } else throw new Error(`bad trace line: ${lines[i].slice(0, 80)}`);
  }
  return { header, datagrams, blocks };
}
