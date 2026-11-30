"""What the publisher dropped while it runs (relay_fec.py pub --stats-interval), so a drop at the
publisher shows in its log as it happens and isn't read as network loss: per track, the objects
aiomoqt shed from a subscriber's send lane that fell behind and the objects it dropped past the
subscriber's delivery timeout (expired), and the blocks whose wait for their source to leave the
send buffer timed out."""


class DropCounts:
    """Cumulative shed and expired counts per served track, read from aiomoqt's send lanes. A lane
    keeps its last counts after it is gone (an ended subscription removes it, and aiomoqt's own
    PublishedTrack.shed with it), so no total ever decreases."""

    def __init__(self):
        self._lanes: dict[str, dict[int, tuple[object, int, int]]] = {}

    def update(self, served: dict) -> None:
        """Reads every lane of every track in `served` (track name -> published track). Each lane is
        held with its counts, so its id can't be reused by a later lane."""
        for name, track in served.items():
            seen = self._lanes.setdefault(name, {})
            for lane in getattr(getattr(track, "_out", None), "lanes", None) or ():
                seen[id(lane)] = (lane, lane.shed, lane.expired)

    def totals(self) -> dict[str, tuple[int, int]]:
        """Track name -> (shed, expired), summed over every lane the track ever had."""
        return {name: (sum(s for _, s, _ in lanes.values()), sum(e for _, _, e in lanes.values()))
                for name, lanes in self._lanes.items()}

    def line(self, elapsed_s: float, source_sent_timeouts: int) -> str:
        parts = [f"PUB-STATS t={elapsed_s:.1f}"]
        parts += [f"{name} shed={shed} expired={expired}" for name, (shed, expired) in sorted(self.totals().items())]
        parts.append(f"source_sent_timeouts={source_sent_timeouts}")
        return " ".join(parts)
