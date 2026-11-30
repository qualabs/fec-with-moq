"""relay_fec.py pub --latency-sei: every H.264 frame carries a latency SEI (user data unregistered, uuid
benchmark-sei-ts), so a receiver that measures latency reads each frame's t0 off it.

The media is a synthetic H.264 stand-in (4-byte length-prefixed NAL units), except for the last
test, which needs FECMOQ_TEST_MP4_GOP (an H.264 mp4 with GOP FECMOQ_TEST_GOP) and ISA-L."""
import os
import random
import struct

import pytest

from fecmoq import media
from fecmoq.codec import Coder
from fecmoq.media import (MediaBlockSchedule, latency_sei_nal, nal_units, unpack_loc_object,
                          with_latency_sei)
from fecmoq.moq import rung_slices
from fecmoq.symbols import SPAN, from_symbols, layout_block, to_symbols

N, GOP, GAP = 3, 60, 0.1
BPG = GOP // N


def nal(header: int, body: bytes) -> bytes:
    return struct.pack("!I", 1 + len(body)) + bytes([header]) + body


AUD = nal(0x09, b"\xf0")
X264_SEI = nal(0x06, bytes([5, 24]) + b"x264-version-sei" + b"core 165")


def idr(g: int) -> bytes:
    return nal(0x65, bytes([0x88, g]) * 150)


def p_slice(g: int, i: int) -> bytes:
    return nal(0x41, bytes([0x9a, g, i]) * 40)


class FakeH264:
    """Mp4Gops's interface over synthetic H.264 frames: GOP frames to a group, keyframe first."""
    codec, width, height, fps = "avc1.42c01f", 640, 360, 30.0
    frames = [(AUD + X264_SEI + idr(g) if i == 0 else p_slice(g, i), i == 0) for g in range(2) for i in range(GOP)]

    def __init__(self, path, n, gop=None):
        self.blocks = [self.frames[i:i + n] for i in range(0, len(self.frames), n)]
        self.blocks_per_gop = (gop or n) // n
        self.sizes = [len(p) for p, _ in self.frames]
        self.largest = max(self.sizes)

    def block(self, i):
        return self.blocks[i % len(self.blocks)]


def read_latency_sei(frame: bytes) -> tuple[int, int, str]:
    """(t0_ns, frame_seq, frame_type) of the frame's one latency SEI: a 42-byte payload, lowercase
    hex digits and the RBSP trailing bits, as an encoder writing the same SEI is checked."""
    found = []
    for unit in nal_units(frame):
        if unit[0] & 0x1F == 6 and unit[1] == 5 and unit[2] == 42 and unit[3:19] == b"benchmark-sei-ts":
            assert len(unit) == 46 and unit[45] == 0x80
            text = unit[19:45].decode("ascii")
            assert text == text.lower()
            found.append((int(text[0:16], 16), int(text[16:24], 16), chr(int(text[24:26], 16))))
    assert len(found) == 1, found
    return found[0]


def without_latency_sei(frame: bytes) -> bytes:
    return b"".join(struct.pack("!I", len(u)) + u for u in nal_units(frame) if u[3:19] != b"benchmark-sei-ts")


def schedule(monkeypatch, fake=FakeH264, latency_sei=True, n_blocks=3 * BPG):
    monkeypatch.setattr(media, "Mp4Gops", fake)
    return MediaBlockSchedule(media="fake.mp4", gop_frames=GOP, seed=7, n_blocks=n_blocks, n_objects=N, gap_s=GAP,
                              latency_sei=latency_sei)


def test_sei_bytes_follow_the_layout():
    sei = latency_sei_nal(0x0123456789ABCDEF, 0x1234ABCD, "I")
    assert sei == bytes.fromhex("06052a") + b"benchmark-sei-ts" + b"0123456789abcdef" + b"1234abcd" + b"49" + b"\x80"
    assert read_latency_sei(struct.pack("!I", len(sei)) + sei + p_slice(0, 1)) == (0x0123456789ABCDEF, 0x1234ABCD, "I")


def test_frame_seq_is_the_low_32_bits():
    assert latency_sei_nal(1, 2 ** 32 + 5, "P")[35:43] == b"00000005"


def test_sei_goes_right_before_the_first_slice():
    sei = latency_sei_nal(1, 2, "I")
    stamped = with_latency_sei(AUD + X264_SEI + idr(0), sei)
    assert nal_units(stamped) == nal_units(AUD) + nal_units(X264_SEI) + [sei] + nal_units(idr(0))
    assert nal_units(with_latency_sei(p_slice(0, 1), sei)) == [sei] + nal_units(p_slice(0, 1))


def test_every_frame_carries_its_t0_seq_and_type_across_loops_of_the_clip(monkeypatch):
    sch = schedule(monkeypatch)
    clip_blocks = len(sch.media.blocks)
    for b in list(range(BPG + 2)) + list(range(clip_blocks - 1, clip_blocks + BPG + 1)):
        for i, (ts, frame) in enumerate(sch.frames(b)):
            keyframe = b % BPG == 0 and i == 0
            assert read_latency_sei(frame) == (ts * 1000, b * N + i, "I" if keyframe else "P"), (b, i)
            assert without_latency_sei(frame) == sch.media.block(b)[i][0]


def test_t0_is_the_scheduled_send_time(monkeypatch):
    sch = schedule(monkeypatch)
    start_us = sch.frames(0)[0][0]
    for b in (0, 1, 7):
        for i, (ts, frame) in enumerate(sch.frames(b)):
            assert ts == start_us + int(b * GAP * 1e6 + i * GAP * 1e6 / N)
            assert read_latency_sei(frame)[0] == ts * 1000


def test_source_objects_carry_the_stamped_frames(monkeypatch):
    sch = schedule(monkeypatch)
    for b in (0, 5, BPG):
        assert [unpack_loc_object(obj)[1] for obj in sch.block(b)] == [frame for _, frame in sch.frames(b)]


def test_without_the_flag_frames_are_the_clips(monkeypatch):
    sch = schedule(monkeypatch, latency_sei=False)
    for b in (0, 5, BPG):
        assert [frame for _, frame in sch.frames(b)] == [payload for payload, _ in sch.media.block(b)]


def refusal(monkeypatch, frames, codec="avc1.42c01f"):
    fake = type("Fake", (FakeH264,), {"frames": frames, "codec": codec})
    with pytest.raises(ValueError) as refused:
        schedule(monkeypatch, fake)
    schedule(monkeypatch, fake, latency_sei=False)
    return str(refused.value)


def test_refuses_a_clip_that_is_not_h264(monkeypatch):
    assert "av01.0.04M.08" in refusal(monkeypatch, FakeH264.frames, codec="av01.0.04M.08")


def test_refuses_frames_that_are_not_length_prefixed(monkeypatch):
    frames = list(FakeH264.frames)
    frames[4] = (b"\x00\x00\x00\x01" + frames[4][0][4:], False)
    assert "length-prefixed" in refusal(monkeypatch, frames)


def test_refuses_a_frame_with_no_slice(monkeypatch):
    frames = list(FakeH264.frames)
    frames[4] = (X264_SEI, False)
    assert "no slice" in refusal(monkeypatch, frames)


def test_refuses_a_frame_that_only_fits_without_the_sei(monkeypatch):
    frames = list(FakeH264.frames)
    frames[4] = (nal(0x41, bytes(65_535 - 2 - 9 - 4 - 1 - 20)), False)
    assert "65535 B object limit" in refusal(monkeypatch, frames)


MP4_GOP = os.environ.get("FECMOQ_TEST_MP4_GOP", "")
MP4_GOP_FRAMES = int(os.environ.get("FECMOQ_TEST_GOP", "120"))


def test_a_rebuilt_frame_carries_the_same_sei():
    if not os.path.exists(MP4_GOP):
        pytest.skip(f"set FECMOQ_TEST_MP4_GOP to an H.264 GOP-{MP4_GOP_FRAMES} mp4")
    try:
        Coder(2, 1, "isal")
    except RuntimeError:
        pytest.skip("ISA-L not available")
    per = MP4_GOP_FRAMES // N
    sch = MediaBlockSchedule(media=MP4_GOP, gop_frames=MP4_GOP_FRAMES, seed=7, n_blocks=2 * per, n_objects=N,
                             gap_s=GAP, latency_sei=True)
    rng = random.Random(11)
    for b in range(2 * per):
        objs = sch.block(b)
        sizes = [len(o) for o in objs]
        lay = layout_block(sizes, SPAN)
        symbols = to_symbols(lay, objs)
        m = rung_slices(lay.k, [0.15] * 3)[-1].stop
        repair = Coder(lay.k, m, "isal").encode(symbols)
        erased = set(rng.sample(range(lay.k), rng.randint(1, m)))
        arrived = {j: s for j, s in enumerate(symbols) if j not in erased}
        arrived.update({lay.k + j: r for j, r in enumerate(repair)})
        rebuilt = from_symbols(lay, Coder(lay.k, m, "isal").decode(arrived))
        assert rebuilt == objs, b
        for i, obj in enumerate(rebuilt):
            ts, frame = sch.frames(b)[i]
            keyframe = sch.media.block(b)[i][1]
            assert read_latency_sei(unpack_loc_object(obj)[1]) == (ts * 1000, b * N + i, "I" if keyframe else "P")
