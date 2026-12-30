"""Run with .venv/bin/python -m unittest warehouse.test_method1a."""

from pathlib import Path
import unittest
import json

from .audit import audit_inventory
from tempfile import TemporaryDirectory

from .method1a import Method1A


class FixedRackTests(unittest.TestCase):
    def make(self, minimum=4, timing=None):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        profile = {
            "layout": ["x.x", "..."],
            "cell_pitch": 1,
            "starts": [{"id": "agv_0"}],
            "stations": [{"row": 3, "col": i} for i in range(6)],
            "robot": dict(
                position_tolerance=0.015,
                speed_tolerance=0.02,
                angular_speed_tolerance=0.03,
            ),
        }
        manifest = dict(
            sample=False,
            reserveMode="unlimited",
            minimumDays=2,
            bufferDays=3,
            excluded=[],
            name="test",
            products=[
                dict(sku="A", minimum=minimum, target=10),
                dict(sku="B", minimum=3, target=8),
            ],
            slots=[
                dict(sku="A", rack="G0_0", address="a1", target=7),
                dict(sku="A", rack="G1_0", address="a2", target=3),
                dict(sku="B", rack="G0_0", address="b1", target=8),
            ],
        )
        if timing:
            manifest["timing"] = timing
            profile["simulation"] = {"real_time_factor": timing["speed"]}
        self.m = Method1A(profile, manifest, Path(tmp.name))
        (self.m.output / "manifest.json").write_text(json.dumps(manifest))
        self.robot = "agv_0"
        self.pose = dict(x=0, y=0, vx=0, vy=0, w=0, attached_rack=None)

    def step(self, now=1):
        self.m.observe(now, {self.robot: self.pose})

    def arrive(self):
        m, r = self.m, self.robot
        job = m.jobs[r]
        if job.phase == "IDLE":
            self.step()
        if job.phase == "TO_RACK":
            row, col = m.navigation_goal(r)
            self.pose.update(x=col, y=-row)
            self.step()
            self.pose.update(attached_rack=job.rack)
            m.primitive_completed(r, "JACK_UP", True, True)
        row, col = m.navigation_goal(r)
        self.pose.update(x=col, y=-row)
        self.step()
        return m.visits[r]

    def confirm(self, v):
        return self.m.command(dict(action="confirm", ticket=v["ticket"]))

    def test_worker_gate_strict_minimum_and_changed_requirements(self):
        for threshold in [4, 5]:
            self.make(threshold)
            m = self.m
            m.order("A", 6)
            self.step()
            with self.assertRaises(ValueError):
                m.command(dict(action="confirm", ticket=1))
            pick = self.arrive()
            self.step(600)
            self.assertEqual(m.stock["A"], 10)
            self.assertEqual(m.refill_requests, 0)
            self.confirm(pick)
            self.assertEqual(m.stock["A"], 4)
            with self.assertRaises(ValueError):
                self.confirm(pick)
            if threshold == 4:
                self.assertEqual(m.refills, {})
                self.assertEqual(m.jobs[self.robot].phase, "RETURN_HOME")
            else:
                refill = self.arrive()
                self.assertEqual(refill["station"], 5)
                self.assertEqual(refill["lines"], [dict(address="a1", quantity=6)])
                self.step(700)
                self.assertEqual((m.stock["A"], m.refill_visits), (4, 0))
                self.confirm(refill)
                self.assertEqual((m.stock["A"], m.refill_visits), (10, 1))
                with self.assertRaises(ValueError):
                    self.confirm(refill)
                self.assertEqual(m.navigation_goal(self.robot), (0, 0))

    def test_same_rack_pending_pick_then_batched_refill(self):
        self.make()
        m = self.m
        m.order("A", 7)
        first = self.arrive()
        m.order("B", 7)
        self.confirm(first)
        second = self.arrive()
        self.assertLess(second["station"], 5)
        self.assertEqual(second["lines"][0]["address"], "b1")
        self.confirm(second)
        refill = self.arrive()
        self.assertEqual(refill["station"], 5)
        self.assertEqual(len(refill["lines"]), 2)
        self.confirm(refill)
        self.assertEqual(m.stock, {"A": 10, "B": 8})
        self.assertEqual((m.refill_requests, m.refill_visits), (2, 1))
        self.assertEqual(m.refills, {})
        self.assertEqual(sum(e["event"] == "picked_up" for e in m.events), 1)

    def test_urgent_replenishment_precedes_pick(self):
        self.make()
        m = self.m
        m.order("A", 7)
        pick = self.arrive()
        m.order("B", 1)
        m.order("A", 5)
        self.confirm(pick)
        refill = self.arrive()
        self.assertEqual(refill["station"], 5)
        self.confirm(refill)
        self.assertLess(self.arrive()["station"], 5)

    def test_unlimited_supply_repeats_without_receipts_and_preserves_slot_target(self):
        self.make()
        m = self.m
        m.order("B", 26)
        for i in range(3):
            pick = self.arrive()
            self.assertLess(pick["station"], 5)
            self.confirm(pick)
            self.assertEqual(m.stock["B"], 0)
            self.assertEqual(m.refill_requests, i + 1)
            refill = self.arrive()
            self.assertEqual(refill["station"], 5)
            self.assertEqual(refill["lines"], [dict(address="b1", quantity=8)])
            self.confirm(refill)
            self.assertEqual(m.stock["B"], 8)
        self.confirm(self.arrive())
        self.assertEqual((m.picked, m.refilled, m.stock["B"]), (26, 24, 6))
        self.assertEqual((m.completed_orders, m.orders, m.refills), (1, [], {}))
        self.assertEqual(
            m.command(dict(action="lookup", sku="B"))["reserveMode"], "unlimited"
        )
        final = m.snapshot()
        homes = {cell: (rack, []) for rack, cell in m.homes.items()}
        errors = []
        file = m.output / "workflow_final.json"
        file.write_text(json.dumps(final))
        stats = audit_inventory(m.output, m.events, homes, errors)
        self.assertEqual(errors, [])
        self.assertEqual((stats["refill_requests"], stats["refill_visits"]), (3, 3))
        final["refillRequests"] += 1
        file.write_text(json.dumps(final))
        audit_inventory(m.output, m.events, homes, errors)
        self.assertEqual(errors, [{"type": "refill_counter_mismatch"}])

    def test_unassigned_order_and_reserve_receipt_are_rejected(self):
        self.make()
        with self.assertRaises(ValueError):
            self.m.command(dict(action="order", sku="unknown", quantity=1))
        with self.assertRaisesRegex(ValueError, "unlimited"):
            self.m.command(dict(action="receive", sku="A", quantity=7))

    def test_audit_detects_unconfirmed_slot_change(self):
        self.make()
        m = self.m
        m.order("A", 7)
        self.confirm(self.arrive())
        self.arrive()
        final = m.snapshot()
        file = m.output / "workflow_final.json"
        file.write_text(json.dumps(final))
        homes = {cell: (rack, []) for rack, cell in m.homes.items()}
        errors = []
        result = audit_inventory(m.output, m.events, homes, errors)
        self.assertEqual(errors, [])
        self.assertEqual(result["awaiting_confirmation"], 1)
        final["slots"]["a1"]["units"] += 1
        file.write_text(json.dumps(final))
        audit_inventory(m.output, m.events, homes, errors)
        self.assertEqual(errors, [{"type": "stock_replay_mismatch"}])

    def test_multiple_racks_one_trigger_until_all_targets_restored(self):
        self.make()
        m = self.m
        m.order("A", 5)
        self.confirm(self.arrive())
        self.assertEqual(m.stock["A"], 5)
        self.assertFalse(m.refills)
        # Return the first rack and place demand on the second one.
        self.pose.update(x=0, y=0)
        self.step()
        self.pose.update(attached_rack=None)
        m.primitive_completed(self.robot, "JACK_DOWN", True, False)
        m.by_sku["A"].reverse()
        m.order("A", 2)
        self.confirm(self.arrive())
        self.assertEqual(m.stock["A"], 3)
        self.confirm(self.arrive())
        self.assertEqual(m.stock["A"], 5)
        self.assertIn("A", m.refills)
        self.pose.update(x=2, y=0)
        self.step()
        self.pose.update(attached_rack=None)
        m.primitive_completed(self.robot, "JACK_DOWN", True, False)
        self.confirm(self.arrive())
        self.assertEqual(m.stock["A"], 10)
        self.assertFalse(m.refills)
        self.assertEqual((m.refill_requests, m.refill_visits), (1, 2))

    def test_simulated_deadlines_use_sim_seconds_and_keep_manual_commands_out(self):
        for speed in (1, 2, 5, 10):
            self.make(
                timing=dict(
                    workerMode="simulated",
                    speed=speed,
                    pickSeconds=2.5,
                    refillSeconds=6.25,
                )
            )
            m = self.m
            m.order("A", 7)
            visit = self.arrive()
            self.assertEqual(visit["finishAt"], 3.5)
            self.assertEqual(m.jobs[self.robot].phase, "PROCESSING")
            with self.assertRaisesRegex(ValueError, "automatically"):
                self.confirm(visit)
            self.step(3.49)
            self.assertEqual(m.stock["A"], 10)
            self.step(3.5)
            self.assertEqual(m.stock["A"], 3)
            self.assertEqual(m.visits[self.robot]["station"], 5)
            self.step(20)
            self.assertEqual(m.refilled, 0)
            self.pose.update(x=5, y=-3)
            self.step(21)
            self.assertEqual(m.visits[self.robot]["finishAt"], 27.25)
            self.step(27.24)
            self.assertEqual((m.stock["A"], m.refill_visits), (3, 0))
            self.step(27.26)
            self.step(27.28)
            self.assertEqual((m.stock["A"], m.refill_visits), (10, 1))
            self.assertEqual(m.refilled, 7)
            self.assertEqual(m.jobs[self.robot].phase, "RETURN_HOME")
            file = m.output / "workflow_final.json"
            file.write_text(json.dumps(m.snapshot()))
            errors = []
            homes = {cell: (rack, []) for rack, cell in m.homes.items()}
            audit_inventory(m.output, m.events, homes, errors)
            self.assertEqual(errors, [])
            next(e for e in m.events if e["event"] == "processing_started")[
                "duration"
            ] = 0
            audit_inventory(m.output, m.events, homes, errors)
            self.assertEqual(errors[0]["type"], "wrong_service_duration")

    def test_manual_cannot_accelerate_or_use_invalid_durations(self):
        with self.assertRaises(ValueError):
            self.make(timing=dict(workerMode="manual", speed=2))
        for invalid in [0, -1, False, None, "5", float("inf")]:
            with self.assertRaises(ValueError):
                self.make(
                    timing=dict(
                        workerMode="simulated",
                        speed=5,
                        pickSeconds=invalid,
                        refillSeconds=6,
                    )
                )
