import type { ExecEnv } from "./relation.ts";
export interface TraceSample {
  rows: number;
  loops: number;
  milliseconds: number;
}
export type ExecutionTrace = Map<object, Map<string, TraceSample>>;
export function traceRows(env: ExecEnv, node: object, stage: string, rows: number, milliseconds = 0): void {
  if (!env.executionTrace || env.shapeOnly) return;
  let stages = env.executionTrace.get(node);
  if (!stages) {
    stages = new Map();
    env.executionTrace.set(node, stages);
  }
  const old = stages.get(stage);
  stages.set(stage, {
    rows: (old?.rows ?? 0) + rows,
    loops: (old?.loops ?? 0) + 1,
    milliseconds: (old?.milliseconds ?? 0) + milliseconds,
  });
}
