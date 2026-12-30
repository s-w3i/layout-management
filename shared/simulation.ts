// Finished runs cannot resume. Only these states can be removed from history.
export const finishedRunStates = new Set([
  "completed",
  "completed_with_shortages",
  "stopped",
  "failed",
]);
