"""Fixed rack, continuous replenishment. Only the simulator owns this run's ledger."""

from collections import Counter, defaultdict
from dataclasses import asdict
import json
import math
from .config import rack_homes
from .tasks import RobotJob, TaskManager


def write_json(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, separators=(",", ":")))
    tmp.replace(path)


class Method1A:
    guided_queue = False
    at = TaskManager.at

    def __init__(self, profile, manifest, output):
        self.profile, self.output = profile, output
        timing = manifest.get("timing", {})
        mode = timing.get("workerMode", "manual")
        self.simulated = mode == "simulated"
        self.speed = profile.get("simulation", {}).get("real_time_factor", 1)
        if (
            mode not in ("manual", "simulated")
            or self.speed not in (1, 2, 5, 10)
            or timing.get("speed", 1) != self.speed
            or (not self.simulated and self.speed != 1)
        ):
            raise ValueError("Invalid worker mode or simulation speed")
        if self.simulated:
            self.pick_seconds = timing.get("pickSeconds")
            self.refill_seconds = timing.get("refillSeconds")
            for duration in (self.pick_seconds, self.refill_seconds):
                if (
                    type(duration) not in (int, float)
                    or not math.isfinite(duration)
                    or not 0.02 <= duration <= 3600
                ):
                    raise ValueError("Invalid simulated service time")
        self.inbox = output / "inbox"
        self.inbox.mkdir()
        self.jobs = {s["id"]: RobotJob() for s in profile["starts"]}
        self.homes = rack_homes(profile)
        self.names = {
            rack: f"G{c // 2}_{r // 2}" for rack, (r, c) in self.homes.items()
        }
        self.by_name = {v: k for k, v in self.names.items()}
        self.stations = [(s["row"], s["col"]) for s in profile["stations"]]
        self.meta = {
            k: manifest[k] for k in ("name", "minimumDays", "bufferDays", "excluded")
        }
        self.products = {p["sku"]: p for p in manifest["products"]}
        self.slots = {}
        self.by_sku = defaultdict(list)
        self.by_rack = defaultdict(list)
        self.stock = Counter()
        for item in manifest["slots"]:
            addr, sku = item["address"], item["sku"]
            rack = self.by_name[item["rack"]]
            if addr in self.slots or item["target"] <= 0:
                raise ValueError("Duplicate or invalid fixed slot")
            self.slots[addr] = dict(item, units=item["target"])
            self.by_sku[sku].append(addr)
            self.by_rack[rack].append(addr)
            self.stock[sku] += item["target"]
        if self.stock != {sku: p["target"] for sku, p in self.products.items()}:
            raise ValueError("Fixed slot quantities must cover the saved SKU targets")
        # WS6 has unlimited external supply. Each fixed slot is still limited to its saved target.
        self.meta["reserveMode"] = "unlimited"
        self.refill_requests = self.refill_visits = 0
        self.refills = {}
        self.orders = []
        self.serial = self.ticket = self.completed_orders = self.picked = (
            self.refilled
        ) = 0
        self.states, self.visits, self.owners = {}, {}, {}
        self.pending_robots = set()
        self.events, self.recent = [], []
        self.now = 0
        self.dirty = True
        if manifest["sample"]:
            self.sample_orders()

    def sample_orders(self):
        # One demonstrator per pick bay. WS5 crosses its SKU minimum by one unit.
        used = set()
        for i, (row, col) in enumerate(self.stations[:5]):
            racks = sorted(
                self.homes,
                key=lambda r: abs(self.homes[r][1] - col) + abs(self.homes[r][0] - row),
            )
            for rack in racks:
                if rack in used:
                    continue
                candidates = [self.slots[a]["sku"] for a in self.by_rack[rack]]
                sku = next(
                    (
                        s
                        for s in candidates
                        if len(self.by_sku[s]) == 1
                        and self.stock[s] > self.products[s]["minimum"] > 0
                    ),
                    None,
                )
                if sku:
                    used.add(rack)
                    amount = (
                        self.stock[sku] - self.products[sku]["minimum"] + 1
                        if i == 4
                        else 1
                    )
                    self.order(sku, amount, i)
                    break

    def order(self, sku, amount, station=None):
        self.serial += 1
        self.orders.append(dict(id=self.serial, sku=sku, left=amount, station=station))
        self.dirty = True

    def station_for(self, robot):
        return self

    def station_flows(self):
        return []

    def queue_goal(self, robot):
        return None

    def station_cells(self):
        return self.stations

    def may_enter(self, robot, cell):
        return (
            robot in self.visits
            and self.stations[self.visits[robot]["station"]] == cell
        )

    def navigation_goal(self, robot):
        job = self.jobs[robot]
        if job.phase in ("TO_RACK", "RETURN_HOME"):
            return self.homes[job.rack]
        if job.phase == "TO_STATION":
            return self.stations[self.visits[robot]["station"]]
        return None

    def event(self, robot, kind, **fields):
        job = self.jobs[robot]
        self.events.append(
            dict(
                event=kind,
                robot=robot,
                rack=job.rack,
                job_index=job.index,
                sim_time=self.now,
                **fields,
            )
        )
        self.dirty = True

    def primitive_completed(self, robot, primitive, success, loaded):
        job = self.jobs[robot]
        if (
            not success
            or primitive != job.phase
            or not self.at(robot, self.homes[job.rack])
        ):
            raise ValueError("Invalid lift acknowledgement")
        if (
            primitive == "JACK_UP"
            and loaded
            and self.states[robot]["attached_rack"] == job.rack
        ):
            job.phase = "TO_STATION"
            self.event(robot, "picked_up")
        elif (
            primitive == "JACK_DOWN"
            and not loaded
            and job.processing_finished is not None
        ):
            self.event(robot, "completed")
            del self.owners[job.rack]
            self.jobs[robot] = RobotJob(
                index=job.index + 1, completed=job.completed + 1
            )
        else:
            raise ValueError("Unexpected rack attachment or incomplete service")

    def observe(self, now, states):
        self.now, self.states = now, states
        for robot, job in self.jobs.items():
            if robot in self.pending_robots:
                continue
            if job.phase == "PROCESSING":
                visit = self.visits[robot]
                if states[robot]["attached_rack"] != job.rack or not self.at(
                    robot, self.stations[visit["station"]]
                ):
                    raise ValueError("Rack left the station during simulated service")
                if now + 1e-9 >= visit["finishAt"]:
                    self.confirm(robot)
                continue
            goal = self.navigation_goal(robot)
            if goal is None or not self.at(robot, goal):
                continue
            if job.phase == "TO_RACK":
                job.phase = "JACK_UP"
                self.dirty = True
            elif states[robot]["attached_rack"] != job.rack:
                raise ValueError("Expected the assigned rack at destination")
            elif job.phase == "RETURN_HOME":
                job.phase = "JACK_DOWN"
                self.dirty = True
            else:
                visit = self.visits[robot]
                self.ticket += 1
                visit["ticket"] = self.ticket
                duration = 0
                if self.simulated:
                    duration = (
                        self.refill_seconds
                        if visit["station"] == 5
                        else self.pick_seconds
                    )
                    visit["finishAt"] = now + duration
                    job.phase = "PROCESSING"
                else:
                    job.phase = "AWAIT_CONFIRMATION"
                self.event(
                    robot,
                    "processing_started",
                    station=visit["station"],
                    duration=duration,
                    ticket=self.ticket,
                    lines=visit["lines"],
                )
        # An idle robot can still have a final committed DRAM prefix. Retry
        # pending work once that prefix has cleared, even without a new order.
        available = {
            r
            for r, j in self.jobs.items()
            if j.phase == "IDLE" and r not in self.pending_robots
        }
        if available - getattr(self, "idle", set()) and (self.orders or self.refills):
            self.dirty = True
        self.idle = available
        for file in sorted(self.inbox.glob("*.json")):
            try:
                response = self.command(json.loads(file.read_text()))
            except ValueError as error:
                response = {"error": str(error)}
            file.unlink(missing_ok=True)
            self.dispatch()
            self.publish()
            write_json(self.output / file.name, response)
        if self.dirty:
            self.dispatch()
            self.publish()

    def command(self, cmd):
        action = cmd.get("action")
        if action == "confirm":
            if self.simulated:
                raise ValueError("Simulated workers complete visits automatically")
            ticket = cmd.get("ticket")
            robot = next(
                (
                    r
                    for r, v in self.visits.items()
                    if type(ticket) is int and v.get("ticket") == ticket
                ),
                None,
            )
            if robot is None:
                raise ValueError("Stale or already confirmed station task")
            visit = self.visits[robot]
            job = self.jobs[robot]
            if (
                job.phase != "AWAIT_CONFIRMATION"
                or robot in self.pending_robots
                or self.states[robot]["attached_rack"] != job.rack
                or not self.at(robot, self.stations[visit["station"]])
            ):
                raise ValueError("Rack is not ready for confirmation")
            self.confirm(robot)
            return {"confirmed": ticket}
        sku = cmd.get("sku")
        if not isinstance(sku, str) or sku not in self.products:
            raise ValueError("SKU is not assigned in this run")
        if action == "lookup":
            return {
                **self.products[sku],
                "available": self.stock[sku],
                "reserveMode": "unlimited",
                "slots": [self.slots[a] for a in self.by_sku[sku]],
            }
        amount = cmd.get("quantity")
        if type(amount) is not int or not 1 <= amount <= 10**9:
            raise ValueError("Enter a positive whole number of units")
        if action == "order":
            self.order(sku, amount)
            return {"order": self.serial}
        if action == "receive":
            raise ValueError("WS6 has unlimited supply. Reserve receipts are disabled.")
        raise ValueError("Unknown station command")

    def confirm(self, robot):
        job = self.jobs[robot]
        visit = self.visits.pop(robot)
        refill = visit["station"] == 5
        if refill:
            self.refill_visits += 1
        for line in visit["lines"]:
            slot = self.slots[line["address"]]
            sku, qty = slot["sku"], line["quantity"]
            if refill:
                self.refilled += qty
            else:
                order = next(o for o in self.orders if o["id"] == line["order"])
                order["left"] -= qty
                if order["left"] == 0:
                    self.orders.remove(order)
                    self.completed_orders += 1
                self.picked += qty
            delta = qty if refill else -qty
            slot["units"] += delta
            self.stock[sku] += delta
            assert 0 <= slot["units"] <= slot["target"]
            if (
                self.stock[sku] < self.products[sku]["minimum"]
                and sku not in self.refills
            ):
                self.refills[sku] = self.now
                self.refill_requests += 1
            if self.stock[sku] == self.products[sku]["target"]:
                self.refills.pop(sku, None)
            verb = "Refilled" if refill else "Picked"
            self.recent.append(
                f"WS{visit['station'] + 1} · {verb} {qty} × {sku} · {self.stock[sku]} on racks"
            )
        job.processing_finished = self.now
        self.event(
            robot,
            "processing_finished",
            worker="simulated" if self.simulated else "manual",
            station=visit["station"],
            ticket=visit["ticket"],
            lines=visit["lines"],
        )
        job.phase = "RETURN_HOME"
        # Chain a ready station visit before returning home, without releasing rack ownership.
        self.dispatch(robot)

    def dispatch(self, carrying=None):
        locked = {v["station"] for v in self.visits.values()}
        demand = Counter()
        for o in self.orders:
            demand[o["sku"]] += o["left"]
        allocated = Counter()
        for v in self.visits.values():
            for line in v["lines"]:
                if "order" in line:
                    allocated[line["order"]] += line["quantity"]
        robots = (
            [carrying]
            if carrying
            else [
                r
                for r, j in self.jobs.items()
                if j.phase == "IDLE" and r not in self.pending_robots
            ]
        )
        if not robots:
            return

        # In a chained visit only the currently carried rack is eligible.
        def free(rack):
            return self.owners.get(rack) == carrying

        def assign(rack, station, lines):
            row, col = self.homes[rack]
            robot = min(
                robots,
                key=lambda r: (
                    abs(self.states[r]["x"] - col) + abs(self.states[r]["y"] + row)
                ),
            )
            robots.remove(robot)
            job = self.jobs[robot]
            if not carrying:
                job.rack = rack
                self.owners[rack] = robot
                self.event(robot, "assigned", station=station)
            self.visits[robot] = dict(station=station, lines=lines)
            locked.add(station)
            job.phase = "TO_STATION" if carrying else "TO_RACK"
            job.processing_finished = None
            self.dirty = True

        def refill_visit(urgent):
            if 5 in locked or not robots:
                return
            for sku, since in self.refills.items():
                if urgent and demand[sku] <= self.stock[sku] and self.now - since < 120:
                    continue
                for addr in self.by_sku[sku]:
                    rack = self.by_name[self.slots[addr]["rack"]]
                    if (
                        not free(rack)
                        or self.slots[addr]["units"] == self.slots[addr]["target"]
                    ):
                        continue
                    lines = []
                    for a in self.by_rack[rack]:
                        slot = self.slots[a]
                        s = slot["sku"]
                        missing = slot["target"] - slot["units"]
                        if s in self.refills and missing:
                            lines.append(dict(address=a, quantity=missing))
                    if lines:
                        assign(rack, 5, lines)
                        return

        refill_visit(True)
        for order in self.orders:
            if not robots:
                break
            sku = order["sku"]
            left = order["left"] - allocated[order["id"]]
            if left <= 0:
                continue
            for addr in self.by_sku[sku]:
                slot = self.slots[addr]
                rack = self.by_name[slot["rack"]]
                if not free(rack) or not slot["units"]:
                    continue
                choices = [
                    i
                    for i in range(5)
                    if i not in locked and order["station"] in (None, i)
                ]
                if not choices:
                    break
                station = min(
                    choices,
                    key=lambda i: abs(self.homes[rack][1] - self.stations[i][1]),
                )
                qty = min(slot["units"], left)
                assign(
                    rack, station, [dict(order=order["id"], address=addr, quantity=qty)]
                )
                left -= qty
                if not left or not robots:
                    break
        refill_visit(False)

    def lines(self, visit):
        for line in visit["lines"]:
            slot = self.slots[line["address"]]
            sku = slot["sku"]
            delta = line["quantity"] if visit["station"] == 5 else -line["quantity"]
            yield {
                **line,
                **self.products[sku],
                "before": slot["units"],
                "after": slot["units"] + delta,
                "available": self.stock[sku],
                "reserveMode": "unlimited",
            }

    def publish(self):
        stations = [None] * 6
        robots = []
        for robot, job in self.jobs.items():
            visit = self.visits.get(robot)
            desc = dict(
                robot=robot,
                rack=self.names.get(job.rack, ""),
                phase=job.phase,
                station=visit["station"] if visit else None,
            )
            robots.append(desc)
            if visit:
                stations[visit["station"]] = {
                    **desc,
                    "ticket": None if self.simulated else visit.get("ticket"),
                    "finishAt": visit.get("finishAt"),
                    "lines": list(self.lines(visit)),
                }
        write_json(
            self.output / "work.json",
            dict(
                **self.meta,
                stations=stations,
                robots=robots,
                picked=self.picked,
                refilled=self.refilled,
                completedOrders=self.completed_orders,
                pendingOrders=len(self.orders),
                pendingRefills=len(self.refills),
                refillRequests=self.refill_requests,
                refillVisits=self.refill_visits,
                recent=self.recent[-6:],
            ),
        )
        self.dirty = False

    def snapshot(self):
        return dict(
            jobs={r: asdict(j) for r, j in self.jobs.items()},
            slots=self.slots,
            reserveMode="unlimited",
            refillRequests=self.refill_requests,
            refillVisits=self.refill_visits,
            orders=self.orders,
            refills=self.refills,
            visits=self.visits,
        )
