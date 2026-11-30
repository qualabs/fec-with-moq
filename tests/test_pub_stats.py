"""relay_fec.py pub --stats-interval: the publisher's drop counts, read from aiomoqt's send lanes."""
from types import SimpleNamespace

from fecmoq.pub_stats import DropCounts


def lane(shed=0, expired=0):
    return SimpleNamespace(shed=shed, expired=expired)


def track(*lanes):
    return SimpleNamespace(_out=SimpleNamespace(lanes=list(lanes)))


def test_counts_sum_over_a_tracks_lanes():
    counts = DropCounts()
    counts.update({"src": track(lane(3, 1), lane(2, 0)), "rep1": track(lane(0, 4))})
    assert counts.totals() == {"src": (5, 1), "rep1": (0, 4)}


def test_counts_follow_a_lane_as_it_grows():
    src_lane = lane()
    served = {"src": track(src_lane)}
    counts = DropCounts()
    counts.update(served)
    src_lane.shed, src_lane.expired = 7, 2
    counts.update(served)
    assert counts.totals() == {"src": (7, 2)}


def test_a_lane_that_is_gone_keeps_its_counts():
    ended, joined = lane(5, 1), lane()
    served = {"rep1": track(ended)}
    counts = DropCounts()
    counts.update(served)
    served["rep1"]._out.lanes = [joined]
    counts.update(served)
    assert counts.totals() == {"rep1": (5, 1)}
    joined.shed = 2
    counts.update(served)
    assert counts.totals() == {"rep1": (7, 1)}


def test_a_track_not_producing_yet_counts_zero():
    counts = DropCounts()
    counts.update({"rep2": SimpleNamespace(_out=None)})
    assert counts.totals() == {"rep2": (0, 0)}


def test_the_line_lists_tracks_in_name_order():
    counts = DropCounts()
    counts.update({"src": track(lane(1, 0)), "catalog": track(lane()), "rep1": track(lane(0, 2))})
    assert counts.line(12.04, 3) == ("PUB-STATS t=12.0 catalog shed=0 expired=0 rep1 shed=0 expired=2 "
                                     "src shed=1 expired=0 source_sent_timeouts=3")


def test_the_line_before_any_subscription():
    assert DropCounts().line(1.0, 0) == "PUB-STATS t=1.0 source_sent_timeouts=0"


def test_the_publisher_prints_a_line_every_interval(capsys):
    import asyncio
    import importlib.util
    import os
    import sys
    import time
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    sys.path[:0] = [os.path.join(root, "src"), os.path.join(root, "vendor", "aiomoqt")]
    spec = importlib.util.spec_from_file_location("relay_fec", os.path.join(root, "scripts", "relay_fec.py"))
    relay_fec = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(relay_fec)

    async def run():
        task = asyncio.create_task(relay_fec.print_drop_counts({"src": track(lane(1, 0))}, SimpleNamespace(sent_timeouts=2),
                                                               0.01, time.monotonic()))
        await asyncio.sleep(0.055)
        task.cancel()
    asyncio.run(run())
    lines = [line for line in capsys.readouterr().out.splitlines() if line.startswith("PUB-STATS")]
    assert 3 <= len(lines) <= 6
    assert all(line.endswith(" src shed=1 expired=0 source_sent_timeouts=2") for line in lines)
