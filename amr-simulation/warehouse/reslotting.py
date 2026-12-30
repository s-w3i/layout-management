"""Offline Method 1A event replay. No device commands or physics/traffic simulation."""
from collections import Counter, defaultdict, deque
from datetime import date
from heapq import heappush, heappop
import json
import math
from pathlib import Path
import sys
import tempfile

from .method1a import Method1A
from .traffic import MOVES, permits


def travel_times(profile, points):
    """Directed free-flow times. A carried rack cannot pass through another rack home."""
    grid = profile["layout"]
    edges = {}
    for r, row in enumerate(grid):
        for c, cell in enumerate(row):
            if cell != "#":
                edges[r, c] = [(r + dr, c + dc) for dr, dc in MOVES[1:]
                               if permits(profile, (r, c), (r + dr, c + dc))]
    robot = profile["robot"]
    v = robot["max_speed"]
    ramp = 1 / robot["acceleration"] + 1 / robot["braking"]

    def seconds(d):
        return math.sqrt(2*d*ramp) if d < v*v*ramp/2 else d/v + v*ramp/2

    times = {}
    for loaded in (False, True):
        for src in points:
            distances = {src: 0}
            queue = deque([src])
            while queue:
                u = queue.popleft()
                for dst in edges[u]:
                    if dst in distances:
                        continue
                    distances[dst] = distances[u] + 1
                    if not loaded or grid[dst[0]][dst[1]] != "x":
                        queue.append(dst)
            times[loaded, src] = {d: seconds(n) for d, n in distances.items() if d in points}
    return times


def run(data, path):
    profile = data["profile"]
    sim = Method1A(profile, data["model"], path)
    ids, opening = data["ids"], data["opening"]
    sim.now = opening.get("delay", 0)
    for address, slot in sim.slots.items():
        units = opening["units"][ids[address]]
        if not 0 <= units <= slot["target"]:
            raise ValueError("Invalid opening balance")
        sim.stock[slot["sku"]] += units - slot["units"]
        slot["units"] = units
    coords = {s["id"]: (s["row"], s["col"]) for s in profile["starts"]}
    coords.update({k: tuple(v) for k, v in opening.get("equipment", {}).items()})
    for robot, (r, c) in coords.items():
        sim.states[robot] = dict(x=c, y=-r)
    times = travel_times(profile, set(sim.stations) | set(sim.homes.values()) | set(coords.values()))
    hardware = profile["robot"]
    epoch = date.fromisoformat(data["start"])
    orders = deque()
    for day, time, sku, qty, row in data["orders"]:
        h, m, s = map(float, (time or "00:00:00").split(":"))
        at = (date.fromisoformat(day)-epoch).days * 86400 + h*3600 + m*60 + s
        orders.append((at, sku, qty, row))

    visits = defaultdict(lambda: dict(picks=0, refills=0, units=0))
    flows = defaultdict(lambda: dict(picked=0, inbound=0))
    events, pending, busy = [], set(), Counter()
    picks = 0
    # Bounded dispatch queue keeps Method1A's order scan independent of month size.
    window = 24
    while orders or sim.orders or sim.refills or events or sim.owners:
        while orders and orders[0][0] <= sim.now and len(sim.orders) < window:
            _, sku, qty, row = orders.popleft()
            if sku not in sim.products or not qty:
                continue
            sim.order(sku, qty)
            sim.orders[-1]["id"] = row
        sim.dispatch()
        for robot, job in sim.jobs.items():
            if robot in pending or job.phase == "IDLE":
                continue
            src, home = coords[robot], sim.homes[job.rack]
            returning = job.phase == "RETURN_HOME"
            if returning:
                dest = home
                cost = times[True, src][dest] + hardware["jack_down_seconds"]
            else:
                visit = sim.visits[robot]
                sim.ticket += 1
                visit["ticket"] = sim.ticket
                dest = sim.stations[visit["station"]]
                cost = 0
                if job.phase == "TO_RACK":
                    cost = times[False, src][home] + hardware["jack_up_seconds"]
                    src = home
                cost += times[True, src][dest]
                cost += sim.refill_seconds if visit["station"] == 5 else sim.pick_seconds
            busy[robot] += cost
            pending.add(robot)
            heappush(events, (sim.now + cost, robot, dest, returning))

        if orders and len(sim.orders) < window and (not events or orders[0][0] < events[0][0]):
            sim.now = max(sim.now, orders[0][0])
            continue
        if not events:
            if sim.orders or sim.refills:
                raise ValueError("Pending Method 1A work cannot progress")
            break
        sim.now, robot, dest, returning = heappop(events)
        pending.remove(robot)
        coords[robot] = dest
        sim.states[robot] = dict(x=dest[1], y=-dest[0])
        job = sim.jobs[robot]
        if returning:
            if sim.owners.pop(job.rack) != robot:
                raise ValueError("Lost rack ownership")
            job.phase, job.rack = "IDLE", ""
        else:
            visit = sim.visits[robot]
            refill = visit["station"] == 5
            picks += int(not refill)
            for line in visit["lines"]:
                address, qty = line["address"], line["quantity"]
                flows[sim.slots[address]["sku"]]["inbound" if refill else "picked"] += qty
                # Split one shared visit's credit across its affected compartments.
                v = visits[ids[address]]
                v["refills" if refill else "picks"] += 1/len(visit["lines"])
                if not refill:
                    v["units"] += qty
            sim.confirm(robot)
            sim.events.clear()
            sim.recent.clear()
    if sim.owners or sim.visits or pending:
        raise ValueError("Unreturned rack at period boundary")
    units = {ids[a]: slot["units"] for a, slot in sim.slots.items()}
    return dict(stock=dict(opening, units=units, equipment=coords), visits=visits, flows=flows,
                metrics=dict(lines=len(data["orders"]), ordered=sum(o[3] for o in data["orders"]),
                             fulfilled=sim.completed_orders, picked=sim.picked, inbound=sim.refilled,
                             elapsed=sim.now, busy=sum(busy.values()), perMachine=busy,
                             visits=picks, refills=sim.refill_visits))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as out:
        json.dump(run(json.load(sys.stdin), Path(out)), sys.stdout)
