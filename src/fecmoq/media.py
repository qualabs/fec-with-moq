"""Real media as FEC source objects (Shaka phase 2, option 1).

The source block is a GOP of LOC video frames from an mp4 (twelve per block, keyframe first), each
serialized as one source object:

    props_len:u16 | LOC properties | frame payload

The properties are the bytes a LOC object would carry in its MoQ object-properties block, already in
the draft-18 encoding (delta-coded types, vi64), because they ride opaquely inside our symbols and
the browser's LOC parser reads them with its draft-18 codec whatever draft the publisher speaks to
the relay. AV1 needs only the timestamp property (0x10): its config OBUs travel in-band.

MediaBlockSchedule replaces BlockSchedule.block(b), so every arm-B publisher path (datagram source
symbols, repair rungs, spread emission, incremental ISA-L) runs unchanged on real frames.
"""
from __future__ import annotations

import json
import math
import struct
import time

from aiomoqt.delivery import StreamMapping
from aiomoqt.track import PublishedTrack

from .moq import BlockSchedule

LOC_PROP_TIMESTAMP = 0x10        # vi64, µs since the Unix epoch (no TIMESCALE property)
MAX_OBJECT = 0xFFFF              # the repair header carries sizes as u16


def encode_properties_d18(props: dict) -> bytes:
    """A MoQ properties block (no length) in the draft-18 encoding, via aiomoqt's own encoder."""
    from aiomoqt.messages.base import MOQTMessage
    from aiomoqt.utils.buffer import Buffer
    buf = Buffer(capacity=256, vi64=True)
    MOQTMessage._extensions_encode(buf, props, with_length=False, delta=True)
    return bytes(buf.data[:buf.tell()])


def pack_loc_object(props: bytes, payload: bytes) -> bytes:
    out = struct.pack("!H", len(props)) + props + payload
    if len(out) > MAX_OBJECT:
        raise ValueError(f"LOC object {len(out)} B exceeds {MAX_OBJECT} B (u16 sizes in the repair header)")
    return out


def unpack_loc_object(obj: bytes) -> tuple[bytes, bytes]:
    (n,) = struct.unpack_from("!H", obj)
    return obj[2:2 + n], obj[2 + n:]


# A latency SEI, for measuring end-to-end latency: H.264 user data unregistered whose payload is this
# uuid then t0 in ns, the frame's sequence number and its type's ASCII code as 16, 8 and 2 lowercase
# hex digits. Receivers that measure latency parse exactly this layout, so it must not change.
LATENCY_SEI_UUID = b"benchmark-sei-ts"
H264_NAL_SEI = 6
H264_SLICE_NAL_TYPES = range(1, 6)
SEI_USER_DATA_UNREGISTERED = 5
RBSP_TRAILING_BITS = b"\x80"
NAL_LENGTH = struct.Struct("!I")


def latency_sei_nal(t0_ns: int, frame_seq: int, frame_type: str) -> bytes:
    payload = LATENCY_SEI_UUID + f"{t0_ns:016x}{frame_seq % 2 ** 32:08x}{ord(frame_type):02x}".encode("ascii")
    return bytes([H264_NAL_SEI, SEI_USER_DATA_UNREGISTERED, len(payload)]) + payload + RBSP_TRAILING_BITS


def nal_units(frame: bytes) -> list[bytes]:
    """The NAL units of an H.264 frame in 4-byte length-prefixed form, as an mp4 stores it; raises
    ValueError when the lengths don't walk the frame exactly."""
    units, i = [], 0
    while i < len(frame):
        if i + NAL_LENGTH.size > len(frame):
            raise ValueError(f"frame of {len(frame)} B: truncated NAL length at byte {i}")
        (n,) = NAL_LENGTH.unpack_from(frame, i)
        if n == 0 or i + NAL_LENGTH.size + n > len(frame):
            raise ValueError(f"frame of {len(frame)} B: NAL length {n} at byte {i} doesn't fit; "
                             f"not 4-byte length-prefixed H.264")
        units.append(frame[i + NAL_LENGTH.size:i + NAL_LENGTH.size + n])
        i += NAL_LENGTH.size + n
    return units


def with_latency_sei(frame: bytes, sei: bytes) -> bytes:
    """`frame` with the SEI NAL unit inserted right before its first slice, where an encoder writing
    the same SEI puts it (an access unit delimiter, if any, stays first)."""
    offset = 0
    for unit in nal_units(frame):
        if unit[0] & 0x1F in H264_SLICE_NAL_TYPES:
            return frame[:offset] + NAL_LENGTH.pack(len(sei)) + sei + frame[offset:]
        offset += NAL_LENGTH.size + len(unit)
    raise ValueError(f"frame of {len(frame)} B has no slice NAL unit")


def check_latency_sei(media) -> None:
    """Refuses a clip the latency SEI can't be written into: not H.264, NAL units not 4-byte length
    prefixed, a frame with no slice, or a frame over MAX_OBJECT once stamped and wrapped in LOC
    (which would otherwise stop the publisher mid-run)."""
    if not media.codec.lower().startswith(("avc1", "avc3")):
        raise ValueError(f"the latency SEI is H.264; this clip is {media.codec}")
    sei = latency_sei_nal(0, 0, "I")
    frames = [payload for block in media.blocks for payload, _key in block]
    for payload in frames:
        with_latency_sei(payload, sei)
    props = encode_properties_d18({LOC_PROP_TIMESTAMP: int(time.time() * 1e6)})
    largest = max(len(p) for p in frames)
    stamped = 2 + len(props) + largest + NAL_LENGTH.size + len(sei)
    if stamped > MAX_OBJECT:
        raise ValueError(f"largest frame {largest} B is {stamped} B once stamped and wrapped in LOC, "
                         f"over the {MAX_OBJECT} B object limit")


class Mp4Gops:
    """The video track of an mp4 cut into blocks of `n` frames, `gop` frames to a GOP (default n:
    a block is a GOP). `gop` must be a multiple of n and every GOP must start on a keyframe (encode
    with keyint = gop), so a GOP is exactly `blocks_per_gop` blocks and only a GOP's first block
    starts with a keyframe."""

    def __init__(self, path: str, n: int, gop: int | None = None):
        from aiomoqt.media.sources import Mp4Reader
        gop = gop or n
        if gop % n:
            raise ValueError(f"GOP of {gop} frames is not a whole number of {n}-frame blocks")
        v = Mp4Reader(path).video
        if v is None:
            raise ValueError(f"{path}: no video track")
        samples = [(s.payload, s.key_frame) for s in v.samples()]
        if len(samples) < gop:
            raise ValueError(f"{path}: {len(samples)} frames, fewer than one GOP of {gop}")
        whole = len(samples) // gop * gop
        bad = [i // gop for i in range(0, whole, gop) if not samples[i][1]]
        if bad:
            raise ValueError(f"{path}: GOP {bad[0]} doesn't start on a keyframe; encode with keyint={gop}")
        self.blocks = [samples[i:i + n] for i in range(0, whole, n)]
        self.blocks_per_gop = gop // n
        self.codec, self.width, self.height, self.fps = v.codec_string, v.width, v.height, v.fps
        self.largest = max(len(p) for p, _ in samples)
        self.sizes = [len(p) for p, _ in samples[:whole]]

    def peak_bitrate(self, fps: float) -> int:
        """The largest bit count of any one second of frames (round(fps) frames, the clip looping),
        in bit/s: the catalog's maximum bitrate (MSF bitrate)."""
        w = max(1, round(fps))
        loop = self.sizes + self.sizes[:w - 1]
        cur = best = sum(loop[:w])
        for i in range(w, len(loop)):
            cur += loop[i] - loop[i - w]
            best = max(best, cur)
        return best * 8

    def block(self, i: int) -> list[tuple[bytes, bool]]:
        return self.blocks[i % len(self.blocks)]


class MediaBlockSchedule(BlockSchedule):
    """BlockSchedule whose block b is block b of the (looping) mp4 as serialized LOC objects: GOP b
    when gop_frames is the block size (the default), else one of the GOP's blocks_per_group blocks.
    Frame i of block b is stamped t0 + b * gap + i * gap / n (µs), so the timeline runs at the block
    rate. t0 is the wall clock when production starts (the first slot(), once the gate is open), so
    the stamps don't carry the wait for subscribers. A block built before that (relay_fec.py sizes
    the FETCH window from block 0 at startup) has provisional stamps and is dropped at the start;
    nothing sends it. Blocks are memoised: the source track and the encoder must see the same
    bytes.

    latency_sei: every frame carries the latency SEI (latency_sei_nal), t0 its LOC
    timestamp in ns and frame_seq b * n + i, counting on across loops of the clip. The stamp is
    when the frame is scheduled to leave, so a spread below 1 would send frames before their t0."""

    def __init__(self, *, media: str, gop_frames: int | None = None, latency_sei: bool = False, **kw):
        super().__init__(**kw)
        self.media = Mp4Gops(media, self.n_objects, gop_frames)
        self.blocks_per_group = self.media.blocks_per_gop
        self.latency_sei = latency_sei
        if latency_sei:
            check_latency_sei(self.media)
        self._t0_us = None
        self._started = False
        self._memo: dict[int, list[bytes]] = {}
        self._frames: dict[int, list[tuple[int, bytes]]] = {}

    async def slot(self, b: int) -> None:
        if not self._started:
            self._started = True
            self._t0_us = int(time.time() * 1e6) - int(b * self.gap_s * 1e6)
            self._memo.clear()          # built before the start: provisional stamps, never sent
            self._frames.clear()
        await super().slot(b)

    def frames(self, b: int) -> list[tuple[int, bytes]]:
        """Block b's frames as (LOC timestamp µs, frame payload): the bytes block(b) packs, so the
        plain track (PlainTrack) and the source symbols carry the same frames."""
        if b in self._frames:
            return self._frames[b]
        if self._t0_us is None:
            self._t0_us = int(time.time() * 1e6) - int(b * self.gap_s * 1e6)
        gap_us, frame_us = self.gap_s * 1e6, self.gap_s * 1e6 / self.n_objects
        out = [(self._t0_us + int(b * gap_us + i * frame_us), payload)
               for i, (payload, _key) in enumerate(self.media.block(b))]
        if self.latency_sei:
            out = [(ts, self._stamped(payload, ts, b * self.n_objects + i, key))
                   for i, ((ts, payload), (_, key)) in enumerate(zip(out, self.media.block(b)))]
        self._frames[b] = out
        for old in [k for k in self._frames if k < b - self.KEEP - 2]:
            del self._frames[old]
        return out

    @staticmethod
    def _stamped(frame: bytes, ts_us: int, frame_seq: int, keyframe: bool) -> bytes:
        return with_latency_sei(frame, latency_sei_nal(ts_us * 1000, frame_seq, "I" if keyframe else "P"))

    def block(self, b: int) -> list[bytes]:
        if b in self._memo:
            return self._memo[b]
        objs = [pack_loc_object(encode_properties_d18({LOC_PROP_TIMESTAMP: ts}), payload)
                for ts, payload in self.frames(b)]
        self._memo[b] = objs
        for old in [k for k in self._memo if k < b - self.KEEP - 2]:
            del self._memo[old]
        return objs


class PlainTrack(PublishedTrack):
    """The plain track, for players without FEC: the same frames as the source symbols, as bare
    LOC (the timestamp as an object property, the frame as the payload), a stream per group (GOP),
    one frame per object, object ids 0 .. GOP - 1. Block b is written at its slot, as the source
    track writes it. It joins the schedule at the next GOP, so a late first subscriber doesn't get
    a burst of past blocks, and it never touches the source/repair ordering (has_source)."""
    mapping = StreamMapping.PER_GROUP

    def __init__(self, session, *, name: str, schedule: "MediaBlockSchedule", n_blocks: int, **_):
        from . import moq
        super().__init__(session, moq.NAMESPACE, name, fetch_history_bytes=0)
        self.schedule, self.n_blocks = schedule, n_blocks

    def _first_block(self) -> int:
        sch = self.schedule
        if sch.t_start is None:
            return 0
        b = max(0, math.ceil((time.monotonic() - sch.t_start) / sch.gap_s))
        return -(-b // sch.blocks_per_group) * sch.blocks_per_group

    async def produce(self, out):
        sch, n = self.schedule, self.schedule.n_objects
        for b in range(self._first_block(), self.n_blocks):
            await sch.slot(b)
            g, q = divmod(b, sch.blocks_per_group)
            for i, (ts, payload) in enumerate(sch.frames(b)):
                await out.write(g, q * n + i, payload, extensions={LOC_PROP_TIMESTAMP: ts},
                                group_start=(q == 0 and i == 0))


def catalog_json(media: Mp4Gops, *, n_objects: int, gap_s: float, rungs: list[float],
                 symbol_size: int, source: str = "src", object_stride: int = 256,
                 plain: str | None = "video") -> bytes:
    """The MSF catalog (version draft-02: it uses packagingMetadata, MSF-02 §5.2.5), three kinds
    of track:

    - `plain` (omitted when None): LOC video on a stream per group, for every player;
    - `source`: the frames as FEC source symbols on datagrams, packaging `x-fec-source`;
    - `rep1`..: the repair rungs, packaging `x-fec-repair`, each naming its source and rung.

    The FEC parameters are in packagingMetadata (key=value;...); subscribers ignore keys they
    don't know. `x-fec` repeats them as JSON for the Shaka FEC player, which still reads it."""
    from aiomoqt.media.catalog import Catalog, CatalogTrack
    rung_names = [f"rep{r}" for r in range(1, len(rungs) + 1)]
    fps = round(n_objects / gap_s, 3)
    fec = {"scheme": "rs-cauchy-gf256", "codec": 2, "symbolSize": symbol_size,
           "blockObjects": n_objects, "blockSeconds": gap_s, "rungs": rung_names,
           "rungFractions": list(rungs), "objectFormat": "props_len:u16|properties|payload",
           # A MoQ group is a GOP of blocksPerGroup blocks; symbol j of the group's q-th block is
           # Object q * objectStride + j (source and repair alike).
           "blocksPerGroup": media.blocks_per_gop, "objectStride": object_stride}
    meta = {"scheme": "rs-cauchy-gf256", "symbolSize": symbol_size, "blockObjects": n_objects,
            "blockSeconds": f"{gap_s:g}", "blocksPerGroup": media.blocks_per_gop,
            "objectStride": object_stride, "rungs": len(rungs)}
    if plain:
        meta["plainTrack"] = plain
    tracks = []
    if plain:
        tracks.append(CatalogTrack(name=plain, packaging="loc", isLive=True, role="video",
                                   renderGroup=1, codec=media.codec, width=media.width,
                                   height=media.height, framerate=fps,
                                   bitrate=media.peak_bitrate(fps)))
    tracks.append(CatalogTrack(name=source, packaging="x-fec-source", isLive=True,
                               extra={"packagingMetadata": packaging_metadata(meta), "x-fec": fec}))
    for r, (name, frac) in enumerate(zip(rung_names, rungs), 1):
        tracks.append(CatalogTrack(
            name=name, packaging="x-fec-repair", isLive=True,
            extra={"packagingMetadata": packaging_metadata(
                       {"source": source, "rung": r, "fraction": f"{frac:g}"}),
                   "x-fec": {"source": source, "rung": r}}))
    cat = Catalog(version="draft-02", generatedAt=int(time.time() * 1000), tracks=tracks)
    return cat.to_json().encode()


def packaging_metadata(kv: dict) -> str:
    """MSF-02 §5.2.5: key=value pairs joined by ';' (no whitespace, '=' or ';' in either)."""
    out = []
    for k, v in kv.items():
        k, v = str(k), str(v)
        if any(c in k + v for c in " \t\n=;"):
            raise ValueError(f"packagingMetadata {k}={v}: whitespace, '=' or ';'")
        out.append(f"{k}={v}")
    return ";".join(out)


def parse_packaging_metadata(s: str) -> dict[str, str]:
    """The inverse; the first occurrence of a key wins (MSF-02 §5.2.5)."""
    out: dict[str, str] = {}
    for pair in s.split(";"):
        k, eq, v = pair.partition("=")
        if eq and k and k not in out:
            out[k] = v
    return out


def catalog_dict(blob: bytes) -> dict:
    return json.loads(blob)
