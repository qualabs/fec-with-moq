"""Stream source (one stream per group or per object) with several FEC blocks in a MoQ group: block q
of a group holds Objects q * OBJECT_STRIDE onwards, on the live track and in FETCH answers alike.
Runs without an mp4: the media is a synthetic stand-in."""
import asyncio

import pytest

from fecmoq import media
from fecmoq.media import MediaBlockSchedule
from fecmoq.moq import OBJECT_STRIDE, BlockSchedule, ObjectSourceTrack, SourceTrack

N, GOP = 3, 60
BPG = GOP // N


class FakeMedia:
    """Mp4Gops's interface over synthetic frames: GOP frames to a group, keyframe first."""
    codec, width, height, fps = "avc1.42c01f", 640, 360, 30.0

    def __init__(self, path, n, gop=None):
        frames = [(bytes([g, i % 256]) * (40 + 3 * i), i == 0) for g in range(2) for i in range(GOP)]
        self.blocks = [frames[i:i + n] for i in range(0, len(frames), n)]
        self.blocks_per_gop = (gop or n) // n
        self.sizes = [len(p) for p, _ in frames]
        self.largest = max(self.sizes)

    def block(self, i):
        return self.blocks[i % len(self.blocks)]


class _Out:
    def __init__(self):
        self.writes = []

    async def write(self, group_id, object_id, payload, *, extensions=None, group_start=False):
        self.writes.append((group_id, object_id, payload, group_start))


@pytest.fixture(autouse=True)
def _no_encoder_no_transport(monkeypatch):
    monkeypatch.setenv("FECMOQ_ENCODE", "batch")
    monkeypatch.setenv("FECMOQ_REPAIR_AFTER", "queued")


@pytest.fixture
def gop_schedule(monkeypatch):
    monkeypatch.setattr(media, "Mp4Gops", FakeMedia)
    return MediaBlockSchedule(media="fake.mp4", gop_frames=GOP, seed=1, n_blocks=2 * BPG, n_objects=N,
                              gap_s=0.0)


def _source(cls, schedule, n_blocks):
    track = cls.__new__(cls)                 # no session: produce() only needs the schedule
    track.schedule, track.n_blocks, track.n_objects, track.gap_s = schedule, n_blocks, N, schedule.gap_s
    return track


@pytest.mark.parametrize("cls", [ObjectSourceTrack, SourceTrack])
def test_frames_of_a_group_are_written_at_the_block_offsets(gop_schedule, cls):
    out = _Out()
    asyncio.run(_source(cls, gop_schedule, 2 * BPG).produce(out))
    expected = [(b // BPG, (b % BPG) * OBJECT_STRIDE + i, frame, b % BPG == 0 and i == 0)
                for b in range(2 * BPG) for i, frame in enumerate(gop_schedule.block(b))]
    assert out.writes == expected


def test_group_of_twenty_blocks_ends_at_object_4866(gop_schedule):
    out = _Out()
    asyncio.run(_source(ObjectSourceTrack, gop_schedule, BPG).produce(out))
    ids = [o for g, o, _, _ in out.writes if g == 0]
    assert ids[:6] == [0, 1, 2, 256, 257, 258] and ids[-3:] == [4864, 4865, 4866]


@pytest.mark.parametrize("cls", [ObjectSourceTrack, SourceTrack])
def test_one_block_per_group_keeps_block_and_index(cls):
    schedule = BlockSchedule(seed=7, n_blocks=4, n_objects=5, gap_s=0.0)
    out = _Out()
    asyncio.run(_source(cls, schedule, 4).produce(out))
    assert [(g, o, start) for g, o, _, start in out.writes] == [(b, i, i == 0) for b in range(4) for i in range(5)]
