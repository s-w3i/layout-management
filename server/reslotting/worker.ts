import type {
  Inventory,
  Frequency,
  Policy,
  System,
} from "../../shared/reslotting.js";
import { baseline, validate } from "./data.js";
import { history, suggest, type Workload } from "./planner.js";
import { replayPeriod } from "./replay.js";

export type Work = {
  root: string;
  system: System;
  stock: Inventory;
  start: string;
  end: string;
} & (
  | {
      kind: "plan";
      manual: boolean;
      policy: Policy;
      frequency: Frequency;
      activity?: Workload;
    }
  | { kind: "replay" | "compare" | "validate" }
);

process.once("message", (work: Work) => {
  try {
    const { root, system, stock, start, end } = work,
      b = baseline(root, system);
    let result;
    if (work.kind === "plan") {
      const input = work.activity ?? history(root, b, start, work.frequency);
      if (input.cutoff !== start) throw new Error("History changed");
      result = suggest(b, stock, input, work.policy, work.manual);
    } else if (work.kind === "validate") {
      validate(b, stock);
      result = true;
    } else {
      result = replayPeriod(root, b, stock, start, end);
    }
    process.send!({ result });
  } catch (error) {
    process.send!({ error: (error as Error).message });
  }
});
