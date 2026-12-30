import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from .utilization import UtilizationRecorder


class UtilizationTests(TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.output = Path(folder.name)
        self.profile = dict(method1a=True, layout=["gggggg"], starts=[dict(id="robot")],
                            stations=[dict(id=f"WS{i+1}") for i in range(6)])
        manifest = dict(zoneCapacities={"Z": 3}, slots=[dict(address="a", zone="Z", target=3)])
        self.meter = UtilizationRecorder(self.profile, manifest, self.output)

    def read(self):
        return json.loads(self.meter.path.read_text())["samples"]

    def test_chained_service_and_exact_boundary_pick(self):
        events = [
            dict(event="assigned", sim_time=8, robot="robot"),
            dict(event="processing_started", station=0, sim_time=50),
            dict(event="processing_finished", station=0, sim_time=60,
                 lines=[dict(address="a", quantity=3)]),
            dict(event="processing_started", station=5, sim_time=85),
            dict(event="processing_finished", station=5, sim_time=123,
                 lines=[dict(address="a", quantity=3)]),
            dict(event="completed", sim_time=126, robot="robot"),
        ]
        self.meter.update(63, events[:3])
        self.assertEqual(self.read(), [dict(at=60, used=[10, 0, 0, 0, 0, 0, 52, 0])])
        self.meter.update(130, events, final=True)
        self.assertEqual(self.read()[1:], [
            dict(at=120, used=[0, 0, 0, 0, 0, 35, 60, 0]),
            dict(at=130, used=[0, 0, 0, 0, 0, 3, 6, 1]),
        ])

    def test_short_stop_with_robot_still_in_service(self):
        self.meter.update(13.5, [
            dict(event="assigned", robot="robot", sim_time=2),
            dict(event="processing_started", station=1, sim_time=9),
        ], final=True)
        self.assertEqual(self.read(), [dict(at=13.5, used=[0, 4.5, 0, 0, 0, 0, 11.5, 1])])

    def test_transport_only_map_has_no_stock_metric(self):
        meter = UtilizationRecorder(dict(layout=[".g"], starts=[dict(id="r")]), {}, self.output)
        meter.update(60, [dict(event="assigned", robot="r", sim_time=0),
                          dict(event="processing_started", station=[0, 1], sim_time=44)], final=True)
        self.assertEqual(self.read(), [dict(at=60, used=[16, 60])])
        self.assertEqual(meter.resources["capacities"], [])
