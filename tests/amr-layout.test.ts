import { amrTiming } from "../shared/amr.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { native } from "./fixtures.js";
import { methodLayout } from "../server/amr-layout.js";

test("Method 1A keeps the six bays, lane direction, SKU minimum and rounded target from saved stock", () => {
  const project = JSON.parse(readFileSync("resources/map/amr/AMR-326.grid.json", "utf8"));
  const geometry = native({ command: "geometry", project });
  const settings = { minimum_stock_days: 2, buffer_stock_days: 5 };
  const row = {
    ...settings,
    sku: "known",
    minimum_stock_ea: 7,
    total_required_ea: 23,
    total_slotted_ea: 24,
  };
  const workspace = {
    project,
    settings,
    stock: [row],
    name: "test",
    result: {
      validation: { passed: true },
      assignments: [
        {
          sku: "known",
          assignment_status: "ASSIGNED",
          quantity_ea: 24,
          rack_id: "G15_8",
          occupied_handling_units: [{ storage_location_address: "Z15/A02/B-G15_8/L02/S03" }],
        },
        { sku: "missing", assignment_status: "UNASSIGNED_UNVERIFIED_DIMENSIONS" },
      ],
    },
  };
  const { profile, model, nativeProfile } = methodLayout(workspace, geometry, {}, false);
  assert.equal(profile.layout.join("").split("x").length - 1, 326);
  assert.equal(profile.layout[16][30], "x");
  assert.equal(nativeProfile.lanes[40][5], "<");
  assert.deepEqual(
    profile.stations?.map((s) => s.col),
    [4, 16, 26, 38, 50, 60],
  );
  assert.deepEqual(
    profile.stations?.map((s) => s.role),
    [...Array(5).fill("pick"), "refill"],
  );
  assert.equal(model.reserveMode, "unlimited");
  assert.deepEqual(model.products, [{ sku: "known", minimum: 7, target: 24 }]);
  assert.deepEqual(model.excluded, ["missing"]);
  row.minimum_stock_ea = 12;
  assert.equal(methodLayout(workspace, geometry, {}, false).model.products[0].minimum, 12);
  row.total_slotted_ea = 27;
  assert.throws(() => methodLayout(workspace, geometry, {}, false), /Stock target/);
  settings.buffer_stock_days = 1;
  assert.throws(() => methodLayout(workspace, geometry, {}, false), /Recalculate/);
});

test("AMR defaults to manual 1× and validates simulated service times and acceleration", () => {
  assert.deepEqual(amrTiming({}), { workerMode: "manual", speed: 1 });
  assert.throws(() => amrTiming({ speed: 5 }), /simulated/);
  for (const speed of [1, 2, 5, 10]) {
    const input = { workerMode: "simulated", speed, pickSeconds: 3.5, refillSeconds: 12 };
    assert.deepEqual(amrTiming(input), input);
  }
  for (const bad of [0, -1, 0.001, null, 3601, true, "2", NaN, Infinity]) {
    assert.throws(() => amrTiming({ workerMode: "simulated", pickSeconds: bad }));
    assert.throws(() => amrTiming({ workerMode: "simulated", refillSeconds: bad }));
  }
  for (const speed of [0, 3, 50, "10", null])
    assert.throws(() => amrTiming({ workerMode: "simulated", speed }));
});
