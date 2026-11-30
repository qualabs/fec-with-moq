# tests

Run with `python -m pytest tests/ -q` from the repository root. Tests that need the optional zfec coder skip when it isn't installed.

| File | What it checks |
|---|---|
| `test_roundtrip.py` | Lose whole source objects, reconstruct them from repair |
| `test_codec_backends.py` | The coder properties the protection ladder relies on: any k of k + m symbols decode, repair symbols don't depend on how many were made |
| `test_block_schedule.py` | The block schedule: incremental encoding equals a batch encode, and repair waits for its source |
| `test_media_fec.py` | Real-media blocks survive the symbol path |
| `test_media_timeline.py` | Blocks cut the media timeline independently of frame types |
| `test_fetch_objects.py` | Repair by FETCH, the publisher's side |
| `test_fetch_server.py` | FETCH answered by the publisher |
| `test_stream_source_blocks_per_group.py` | Stream source with several FEC blocks in a MoQ group: block q at Objects q × 256 onwards |
| `test_media_schedule.py` | The publisher's media schedule: repair waits for its source whatever the SUBSCRIBE order, and what `--latency-sei` refuses |
| `test_latency_sei.py` | `--latency-sei`: the latency SEI's bytes and place in each frame, its t0, sequence number and frame type, and the clips it refuses |
| `test_pub_stats.py` | `--stats-interval`: the publisher's shed and expired counts per track, kept after a subscription ends, and its `PUB-STATS` line |
| `test_aiomoqt_compat.py` | The aiomoqt internals this code hooks into still have the shape it expects |
| `test_three_track_catalog.py` | The three-track catalog: plain track, FEC source and repair tracks, packagingMetadata |
| `test_ts.py` | MPEG-TS: objects and groups, PAT/PMT copies, reassembly with loss, FEC and FETCH, the publisher's session watchdog |
| `test_arrivals.py` | The subscriber's arrival records read back as they were written |
