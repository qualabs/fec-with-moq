"""relay_fec.py pub --media: the schedule media_schedule() builds. Runs without an mp4: the media
is a synthetic stand-in."""
import argparse
import asyncio
import importlib.util
import os
import sys
from types import SimpleNamespace

import pytest

import fecmoq.moq as fmoq
from fecmoq import media

N, GOP, GAP = 3, 60, 0.01
RUNGS = [0.15, 0.15, 0.15]


class FakeMedia:
    """Mp4Gops's interface over synthetic frames: GOP frames to a group, keyframe first."""
    codec, width, height, fps = "avc1.42c01f", 640, 360, 30.0

    def __init__(self, path, n, gop=None):
        frames = [(bytes([g, i % 256]) * (400 + 30 * i), i == 0) for g in range(2) for i in range(GOP)]
        self.blocks = [frames[i:i + n] for i in range(0, len(frames), n)]
        self.blocks_per_gop = (gop or n) // n
        self.sizes = [len(p) for p, _ in frames]
        self.largest = max(self.sizes)

    peak_bitrate = media.Mp4Gops.peak_bitrate

    def block(self, i):
        return self.blocks[i % len(self.blocks)]


class _Out:
    lanes = ()

    def __init__(self):
        self.writes = []

    async def write(self, group_id, object_id, payload, *, extensions=None, group_start=False):
        self.writes.append((group_id, object_id))


@pytest.fixture(scope="module")
def relay_fec():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    sys.path[:0] = [os.path.join(root, "src"), os.path.join(root, "vendor", "aiomoqt")]
    spec = importlib.util.spec_from_file_location("relay_fec", os.path.join(root, "scripts", "relay_fec.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(autouse=True)
def fake_media(monkeypatch):
    monkeypatch.setattr(media, "Mp4Gops", FakeMedia)
    monkeypatch.setenv("FECMOQ_CODER", "isal")
    monkeypatch.setenv("FECMOQ_ENCODE", "batch")


def media_args(**overrides):
    args = dict(media="fake.mp4", gop_frames=GOP, seed=7, objects=N, gap=GAP, rungs=RUNGS, plain_track="video",
                source_mapping="object", repair_mapping="datagram", mirror_mapping="none", repair_ids="global",
                repair_group_per_symbol=False)
    args.update(overrides)
    return argparse.Namespace(**args)


def test_repair_waits_for_its_source_when_the_rung_is_subscribed_first(relay_fec):
    schedule, _ = relay_fec.media_schedule(media_args(), total=4)
    rung = fmoq.RepairTrack(SimpleNamespace(), seed=7, n_blocks=4, n_objects=N, gap_s=GAP, rung=1,
                            rung_fracs=RUNGS, schedule=schedule)
    out = _Out()

    async def run():
        production = asyncio.create_task(rung.produce(out))
        await asyncio.sleep(5 * GAP)
        before_any_source = list(out.writes)
        schedule.source_out(0)
        await asyncio.sleep(5 * GAP)
        after_block_0 = list(out.writes)
        production.cancel()
        return before_any_source, after_block_0

    before_any_source, after_block_0 = asyncio.run(run())
    sizes, slices, _ = schedule.repair(0)
    assert before_any_source == []
    assert after_block_0 == [schedule.address(0, j)[:2] for j in slices[0]]
