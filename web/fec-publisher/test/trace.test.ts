// subscribe-check's --trace-out format: the header line, d, b and o lines, read back.
//
//   node --test test/trace.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTrace, traceText, type Trace } from "../src/trace.ts";

const trace: Trace = {
  header: {
    trace: 2, wallMs: 1767000000000, perfMs: 12.5, timeOriginMs: 1766999999987.5, readyMs: 840.25,
    url: "https://127.0.0.1:4473/moq-relay", ns: "fec-1", blockSeconds: 0.2, blocksPerGroup: 1, blockObjects: 3,
    slotRef: { block: 4, slotMs: 1767000000400 }, rungFractions: [0.15], tracks: ["src", "rep1"],
  },
  datagrams: [
    { track: "src", group: 4, object: 0, block: 4, index: 0, bytes: 1200, at: 905.125 },
    { track: "rep1", group: 4, object: 7, block: 4, index: 0, bytes: 1200, at: 1001.5 },
  ],
  blocks: [
    { block: 4, status: "recovered", sent: [7, 2], sizes: [5000, 1800, 1500] },
    { block: 5, status: "missing", sent: [6, 1], sizes: [4200, 1700, 1400] },
  ],
};

test("traceText: a JSON header, then a d line per datagram and a b and an o line per block", () => {
  const lines = traceText(trace).split("\n");
  assert.deepEqual(JSON.parse(lines[0]), trace.header);
  assert.deepEqual(lines.slice(1), [
    "d,src,4,0,4,0,1200,905.125",
    "d,rep1,4,7,4,0,1200,1001.500",
    "b,4,recovered,7,2",
    "o,4,5000,1800,1500",
    "b,5,missing,6,1",
    "o,5,4200,1700,1400",
    "",
  ]);
});

test("parseTrace reads traceText back", () => {
  assert.deepEqual(parseTrace(traceText(trace)), trace);
});

test("parseTrace refuses another version, an unknown line, a b line without its o line and an o line of another block", () => {
  const text = traceText(trace);
  assert.throws(() => parseTrace(text.replace('"trace":2', '"trace":3')), /version/);
  assert.throws(() => parseTrace(text + "x,1\n"), /bad trace line/);
  assert.throws(() => parseTrace(text.replace("o,5,4200,1700,1400\n", "")), /bad trace line/);
  assert.throws(() => parseTrace(text.replace("o,5,", "o,6,")), /bad trace line/);
});
