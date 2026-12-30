"""Minute samples from the workflow clock, independent of telemetry and UI polls."""
import json
from collections import Counter


class UtilizationRecorder:
    def __init__(self, profile, manifest, output):
        self.path = output / "utilization.json"
        self.coords = [(r, c) for r, row in enumerate(profile["layout"])
                       for c, cell in enumerate(row) if cell == "g"]
        self.stations = ([s["id"] for s in profile["stations"]] if profile.get("method1a")
                         else [f"WS_{c}_{r}" for r, c in self.coords])
        self.robots = [s["id"] for s in profile["starts"]]
        # The transport-only reference map has no SKU inventory or shelf dimensions.
        capacities = manifest.get("zoneCapacities", {})
        self.zones = sorted(capacities)
        self.resources = dict(start=0, stations=self.stations, machines=self.robots,
                              zones=self.zones, capacities=[capacities[z] for z in self.zones])
        self.slots = {s["address"]: [s["zone"], s["target"]] for s in manifest.get("slots", [])
                      if capacities}
        self.occupied = Counter(zone for zone, units in self.slots.values() if units)
        self.samples = []
        self.cursor = 0
        self.active = {}
        self.used = [0.0] * (len(self.stations) + len(self.robots))
        self.write()

    def write(self):
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(dict(resources=self.resources, samples=self.samples)))
        tmp.replace(self.path)

    def boundary(self, at):
        for i, start in self.active.items():
            self.used[i] += at - start
            self.active[i] = at
        used = [round(v, 9) for v in self.used] + [self.occupied[z] for z in self.zones]
        self.samples.append(dict(at=at, used=used))
        self.used = [0.0] * len(self.used)

    def event(self, event):
        kind, at = event["event"], event["sim_time"]
        if kind in ("assigned", "completed"):
            i = len(self.stations) + self.robots.index(event["robot"])
        elif kind in ("processing_started", "processing_finished"):
            station = event["station"]
            i = station if isinstance(station, int) else self.coords.index(tuple(station))
        else:
            return
        if kind in ("assigned", "processing_started"):
            self.active[i] = at
            return
        self.used[i] += at - self.active.pop(i)
        if kind == "processing_finished" and self.slots:
            for line in event["lines"]:
                slot = self.slots[line["address"]]
                before = slot[1]
                slot[1] += line["quantity"] * (1 if i == 5 else -1)
                self.occupied[slot[0]] += int(slot[1] > 0) - int(before > 0)

    def update(self, now, events, final=False):
        end = (len(self.samples) + 1) * 60
        if not final and now <= end:
            return
        while end < now or (final and end == now):
            while self.cursor < len(events) and events[self.cursor]["sim_time"] <= end:
                self.event(events[self.cursor])
                self.cursor += 1
            self.boundary(end)
            end += 60
        if final and now > end - 60:
            for event in events[self.cursor:]:
                self.event(event)
            self.boundary(now)
        self.write()
