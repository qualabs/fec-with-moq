// Which blocks subscribe-check and player-check count after a late join.
//
//   node --test test/collector.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { countedBlocks, leastLastBlock, splitJoinBlock, type Arrival, type StageBlock } from "../src/collector.ts";

const span = (track: string, from: number, to: number, at: number): Arrival[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ track, block: from + i, at }));

test("rungs that start groups after src: counting starts where every track has delivered", () => {
  // src from block 34 (before the last SUBSCRIBE_OK at t=10), the rungs from block 36
  const arrivals = [...span("src", 34, 34, 5), ...span("src", 35, 40, 20), ...span("rep1", 36, 40, 20), ...span("rep2", 37, 40, 20)];
  assert.deepEqual(countedBlocks(arrivals, ["src", "rep1", "rep2"], 10), [37, 38, 39]);
});

test("every track from the same block: after the blocks seen before SUBSCRIBE_OK", () => {
  const arrivals = [...span("src", 10, 11, 5), ...span("rep1", 10, 11, 5), ...span("src", 12, 15, 20), ...span("rep1", 12, 15, 20)];
  assert.deepEqual(countedBlocks(arrivals, ["src", "rep1"], 10), [12, 13, 14]);
});

test("a block missing on one track after the join is still counted", () => {
  const arrivals = [...span("src", 5, 9, 20), ...span("rep1", 5, 6, 20), ...span("rep1", 8, 9, 20)];
  assert.deepEqual(countedBlocks(arrivals, ["src", "rep1"], 10), [6, 7, 8]);
});

test("a track that delivered nothing: no block is counted", () => {
  assert.deepEqual(countedBlocks(span("src", 1, 9, 20), ["src", "rep1"], 10), []);
});

test("leastLastBlock: 32 s at 0.2 s a block from the first block after SUBSCRIBE_OK, less 5 % and 3", () => {
  const arrivals = [...span("src", 10, 11, 5), ...span("src", 12, 200, 20)];
  assert.equal(leastLastBlock(arrivals, 10, 32, 0.2), 12 + 152 - 3);
  assert.equal(leastLastBlock(span("src", 1, 9, 5), 10, 32, 0.2), undefined);
});

const rec = (id: number, outcome: StageBlock["outcome"], k = 18, received = k, repair = 0, atMs = 1000 + id): StageBlock =>
  ({ id, k, received, repair, outcome, atMs });

test("splitJoinBlock: a late player's join block, repair without its source, is reported apart and not counted", () => {
  const log = [rec(41, "abandoned", 18, 0, 9, 5600), rec(42, "whole"), rec(43, "recovered", 18, 16, 3), rec(44, "abandoned", 17, 10, 2), rec(45, "missing", 0, 0)];
  const { join, counted, rest } = splitJoinBlock(log, [0.15, 0.15, 0.15], 3000);
  assert.deepEqual(join, { block: 41, outcome: "abandoned", k: 18, source: "0/18", repair: "9/9", finishedMs: 2600 });
  assert.deepEqual(counted, { blocks: 4, firstBlock: 42, lastBlock: 45, whole: 1, recovered: 1, abandoned: 1, missing: 1, sourceLost: 2 + 7 });
  assert.deepEqual(rest.map((b) => b.id), [42, 43, 44, 45]);
});

test("splitJoinBlock: repair expected from the rungs given, none without rungs; no origin, no time", () => {
  assert.equal(splitJoinBlock([rec(7, "whole", 17)], [0.15]).join!.repair, "0/3");
  assert.deepEqual(splitJoinBlock([rec(7, "abandoned", 17, 1)], []).join, { block: 7, outcome: "abandoned", k: 17, source: "1/17", repair: "0/0", finishedMs: null });
});

test("splitJoinBlock: a log of the join alone counts nothing; a missing join expects no datagram", () => {
  assert.equal(splitJoinBlock([rec(50, "abandoned", 15, 2)], []).counted.blocks, 0);
  assert.equal(splitJoinBlock([rec(60, "missing", 0, 0)], [0.15, 0.15, 0.15]).join!.repair, "0/0");
});

test("splitJoinBlock: an empty log has no join and counts nothing", () => {
  const { join, counted } = splitJoinBlock([], [0.15, 0.15, 0.15]);
  assert.equal(join, null);
  assert.deepEqual(counted, { blocks: 0, firstBlock: null, lastBlock: null, whole: 0, recovered: 0, abandoned: 0, missing: 0, sourceLost: 0 });
});
