/** Dependency checking for uniquely tagged list-append histories (Adya G0/G1/G-single/G2). */
export type Isolation = "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE";
export interface MicroOperation {
  kind: "read" | "append";
  key: number;
  observed: string[];
  value?: string;
  started: number;
  finished: number;
}
export interface TransactionHistory {
  id: number;
  isolation: Isolation;
  operations: MicroOperation[];
  committed: boolean;
  error?: string;
}
export interface Dependency {
  from: number;
  to: number;
  kind: "ww" | "wr" | "rw";
  key: number;
}
export interface Anomaly {
  kind: string;
  transactions: number[];
  details: string;
  cycle?: Dependency[];
}

/** Shortest directed cycle, optionally requiring exactly one anti-dependency. */
function shortestCycle(edges: Dependency[], rwCount?: number): Dependency[] | undefined {
  // Prune the acyclic graph first: ordinary valid histories need linear work here.
  const outgoing = new Map<number, Dependency[]>();
  const indegree = new Map<number, number>();
  for (const edge of edges) {
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
    indegree.set(edge.from, indegree.get(edge.from) ?? 0);
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  }
  const roots = [...indegree].filter(([, degree]) => degree === 0).map(([node]) => node);
  const removed = new Set<number>();
  while (roots.length) {
    const node = roots.pop()!;
    removed.add(node);
    for (const edge of outgoing.get(node) ?? []) {
      const degree = indegree.get(edge.to)! - 1;
      indegree.set(edge.to, degree);
      if (degree === 0) roots.push(edge.to);
    }
  }
  edges = edges.filter((e) => !removed.has(e.from) && !removed.has(e.to));
  if (!edges.length) return undefined;
  let best: Dependency[] | undefined;
  for (const first of edges) {
    const queue = [{ node: first.to, path: [first], anti: first.kind === "rw" ? 1 : 0 }];
    const visited = new Set<string>();
    while (queue.length) {
      const current = queue.shift()!;
      if (best && current.path.length >= best.length) continue;
      if (rwCount !== undefined && current.anti > rwCount) continue;
      if (current.node === first.from) {
        if (rwCount === undefined || current.anti === rwCount) best = current.path;
        continue;
      }
      const mark = `${current.node}:${rwCount === undefined ? 0 : current.anti}`;
      if (visited.has(mark)) continue;
      visited.add(mark);
      for (const edge of outgoing.get(current.node) ?? []) {
        queue.push({ node: edge.to, path: [...current.path, edge], anti: current.anti + (edge.kind === "rw" ? 1 : 0) });
      }
    }
  }
  return best;
}

export function checkHistory(history: TransactionHistory[], final: Map<number, string[]>): Anomaly[] {
  const anomalies: Anomaly[] = [];
  const writers = new Map<string, TransactionHistory>();
  for (const tx of history) for (const op of tx.operations) if (op.value !== undefined) writers.set(op.value, tx);
  const edges: Dependency[] = [];
  const edgeKeys = new Set<string>();
  const add = (from: number, to: number, kind: Dependency["kind"], key: number) => {
    const identity = `${from}:${to}:${kind}:${key}`;
    if (from !== to && !edgeKeys.has(identity)) {
      edgeKeys.add(identity);
      edges.push({ from, to, kind, key });
    }
  };
  for (const [key, values] of final) {
    let previous: number | undefined;
    const seen = new Set<string>();
    for (const value of values) {
      const writer = writers.get(value);
      if (!writer) {
        anomalies.push({ kind: "unknown-write", transactions: [], details: `key ${key}: ${value}` });
        continue;
      }
      if (!writer.committed)
        anomalies.push({
          kind: "G0",
          transactions: [writer.id],
          details: `aborted append ${value} persisted on ${key}`,
        });
      if (seen.has(value)) anomalies.push({ kind: "duplicate-write", transactions: [writer.id], details: value });
      seen.add(value);
      if (previous !== undefined) add(previous, writer.id, "ww", key);
      previous = writer.id;
    }
  }
  for (const tx of history) {
    for (const op of tx.operations) {
      if (tx.committed && op.value !== undefined && !(final.get(op.key) ?? []).includes(op.value)) {
        anomalies.push({
          kind: "lost-update/phantom-result",
          transactions: [tx.id],
          details: `committed RETURNING token ${op.value} absent from key ${op.key}`,
        });
      }
      for (const value of op.observed) {
        const writer = writers.get(value);
        if (!writer || writer.id === tx.id) continue;
        if (!writer.committed)
          anomalies.push({
            kind: op.kind === "append" ? "G0" : "G1a",
            transactions: [writer.id, tx.id],
            details: `observed aborted ${value}`,
          });
        if (tx.committed && writer.committed) add(writer.id, tx.id, "wr", op.key);
        const later = writer.operations.filter(
          (o) => o.key === op.key && o.value !== undefined && !op.observed.includes(o.value),
        );
        if (later.some((o) => o.finished < op.finished))
          anomalies.push({
            kind: "G1b",
            transactions: [writer.id, tx.id],
            details: `intermediate version of key ${op.key}`,
          });
      }
      if (!tx.committed) continue;
      const values = final.get(op.key) ?? [];
      const external = op.observed.filter((v) => writers.get(v)?.id !== tx.id);
      const committedExternal = values.filter((v) => writers.get(v)?.id !== tx.id);
      if (external.some((v, i) => committedExternal[i] !== v)) {
        anomalies.push({
          kind: "inconsistent-prefix",
          transactions: [tx.id],
          details: `key ${op.key}: ${JSON.stringify(op.observed)}`,
        });
      }
      const next = committedExternal[external.length];
      if (next !== undefined) {
        const writer = writers.get(next);
        if (writer?.committed) add(tx.id, writer.id, "rw", op.key);
      }
    }
  }
  const byId = new Map(history.map((tx) => [tx.id, tx]));
  for (const [kind, allowed, anti] of [
    ["G0", edges.filter((e) => e.kind === "ww"), undefined],
    ["G1c", edges.filter((e) => e.kind !== "rw"), undefined],
    [
      "G-single",
      edges.filter(
        (e) => byId.get(e.from)?.isolation !== "READ COMMITTED" && byId.get(e.to)?.isolation !== "READ COMMITTED",
      ),
      1,
    ],
    [
      "G2",
      edges.filter(
        (e) => byId.get(e.from)?.isolation === "SERIALIZABLE" && byId.get(e.to)?.isolation === "SERIALIZABLE",
      ),
      undefined,
    ],
  ] as const) {
    const cycle = shortestCycle(allowed, anti);
    if (cycle)
      anomalies.push({
        kind,
        transactions: [...new Set(cycle.flatMap((e) => [e.from, e.to]))],
        details: "dependency cycle",
        cycle,
      });
  }
  return anomalies;
}
