import type {
  Inventory,
  Slice,
  Frequency,
  Policy,
  System,
} from "../../shared/reslotting.js";
import { importCsv, type Seen } from "./imports.js";
import { baseline, validate } from "./data.js";
import { history, suggest, type Workload } from "./planner.js";
import { replayPeriod } from "./replay.js";

export type Work = {
  root: string;
  system: System;
  stock: Inventory;
  start: string;
  end: string;
  file?: Slice;
} & (
  | {
      kind: "plan";
      manual: boolean;
      policy: Policy;
      frequency: Frequency;
      activity?: Workload;
      seen: Seen;
    }
  | { kind: "import"; name: string; csv: string }
  | { kind: "replay" | "compare" | "validate" }
);

process.once("message", (work: Work) => {
  try {
    const { root, system, stock, start, end } = work,
      b = baseline(root, system);
    let result;
    if (work.kind === "import") {
      result = importCsv(root, b, work.name, work.csv, start);
    } else if (work.kind === "plan") {
      const input =
        work.activity ?? history(root, b, start, work.frequency, work.seen);
      if (input.cutoff !== start) throw new Error("History changed");
      result = suggest(b, stock, input, work.policy, work.manual);
    } else if (work.kind === "validate") {
      validate(b, stock);
      result = true;
    } else {
      result = replayPeriod(root, b, stock, start, end, work.file);
    }
    process.send!({ result });
  } catch (error) {
    process.send!({ error: (error as Error).message });
  }
});
