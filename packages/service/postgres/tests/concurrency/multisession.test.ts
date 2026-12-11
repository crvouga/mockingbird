import { test } from "bun:test";
import * as fc from "fast-check";
import pg from "pg";
import { serve } from "../../src/wire/index.ts";

type Step = { session: number; sql: string };
type Outcome =
  | { kind: "blocked" }
  | { kind: "error"; code: string }
  | { kind: "returned"; rows: unknown[]; command: string; count: number | null };
// Include ordinary fsync/scheduler latency before classifying a pending query as blocked.
const quiet = Number(process.env.POSTGRES_MEM_MULTI_QUIET_MS ?? 250);
const runs = Number(process.env.POSTGRES_MEM_MULTI_RUNS ?? 8);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
class DifferentialMismatch extends Error {
  constructor(
    readonly phase: string,
    actual: unknown,
    expected: unknown,
  ) {
    super(`${phase}\nmemory: ${JSON.stringify(actual)}\nPostgreSQL: ${JSON.stringify(expected)}`);
  }
}
function equal(actual: unknown, expected: unknown, phase: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new DifferentialMismatch(phase, actual, expected);
}
const seed = Number(process.env.FC_SEED ?? process.env.POSTGRES_MEM_FUZZ_SEED ?? 0x5a17e0e1);

class Sessions {
  clients: pg.Client[];
  outcomes = new Map<number, Outcome>();
  pending = new Map<number, Promise<void>>();
  notifications: { session: number; channel: string; payload: string }[] = [];
  constructor(url: string, count: number) {
    this.clients = Array.from({ length: count }, (_, session) => {
      const c = new pg.Client({ connectionString: url, query_timeout: 5000 });
      c.on("notification", (n) => this.notifications.push({ session, channel: n.channel, payload: n.payload ?? "" }));
      return c;
    });
  }
  async connect(schema: string) {
    await Promise.all(this.clients.map((c) => c.connect()));
    await this.clients[0]!.query(`CREATE SCHEMA ${schema}`);
    await Promise.all(this.clients.map((c) => c.query(`SET search_path=${schema}`)));
  }
  send(step: Step) {
    if (this.outcomes.get(step.session)?.kind === "blocked")
      throw new Error(`schedule sends to blocked session ${step.session}`);
    this.outcomes.set(step.session, { kind: "blocked" });
    const query = this.clients[step.session]!.query(step.sql).then(
      (r) => {
        this.outcomes.set(step.session, { kind: "returned", rows: r.rows, command: r.command, count: r.rowCount });
      },
      (e) => {
        this.outcomes.set(step.session, { kind: "error", code: e.code ?? String(e) });
      },
    );
    this.pending.set(step.session, query);
  }
  async close(schema: string) {
    // Closing sockets releases locks even for a deliberately incomplete minimized schedule.
    await Promise.all(this.clients.map((c) => c.end().catch(() => {})));
    void schema;
  }
}

interface Scenario {
  variant: number;
  sessions: number;
  commit: boolean;
  key: number;
  strength: number;
}
function schedule(s: Scenario): Step[] {
  const out: Step[] = [];
  const q = (session: number, sql: string) => out.push({ session, sql });
  const finish = s.commit ? "COMMIT" : "ROLLBACK";
  const key = s.key;
  q(0, "CREATE TABLE parent (id serial PRIMARY KEY, label text UNIQUE, n int DEFAULT 0)");
  q(0, "CREATE TABLE child (id serial PRIMARY KEY, pid int REFERENCES parent(id))");
  q(0, "CREATE SEQUENCE sq");
  q(0, `INSERT INTO parent(label,n) VALUES ('initial',${key})`);
  for (let i = 2; i < s.sessions; i++) q(i, "SELECT count(*) FROM parent");
  switch (s.variant) {
    case 0:
      q(0, "BEGIN");
      q(1, "BEGIN");
      q(0, "INSERT INTO parent(label) VALUES ('a') RETURNING id");
      q(1, "INSERT INTO parent(label) VALUES ('b') RETURNING id");
      q(1, "INSERT INTO child(pid) SELECT id FROM parent WHERE label='b' RETURNING pid");
      q(0, finish);
      q(1, "COMMIT");
      break;
    case 1:
      q(0, "BEGIN");
      q(0, "SELECT nextval('sq')");
      q(0, "ROLLBACK");
      q(0, "BEGIN");
      q(1, "BEGIN");
      q(0, "SELECT nextval('sq')");
      q(1, "SELECT nextval('sq')");
      q(0, finish);
      q(1, "COMMIT");
      break;
    case 2:
    case 3:
      q(0, "BEGIN");
      q(1, "BEGIN");
      q(0, "INSERT INTO parent(label,n) VALUES ('race',1)");
      q(
        1,
        s.variant === 2
          ? "INSERT INTO parent(label,n) VALUES ('race',2)"
          : "INSERT INTO parent(label,n) VALUES ('race',1) ON CONFLICT(label) DO UPDATE SET n=parent.n+1 RETURNING n",
      );
      q(0, finish);
      q(1, "COMMIT");
      break;
    case 4:
      q(0, "BEGIN");
      q(1, "BEGIN");
      q(0, "DELETE FROM parent WHERE id=1");
      q(1, "INSERT INTO child(pid) VALUES (1)");
      q(0, finish);
      q(1, "COMMIT");
      break;
    case 5:
      q(0, "BEGIN");
      q(0, "UPDATE parent SET n=n+1 WHERE id=1");
      q(1, "BEGIN");
      q(1, "SELECT n FROM parent WHERE id=1 FOR UPDATE");
      q(0, finish);
      q(1, "COMMIT");
      break;
    case 6: {
      const modes = ["KEY SHARE", "SHARE", "NO KEY UPDATE", "UPDATE"];
      q(0, "BEGIN");
      q(1, "BEGIN");
      q(0, `SELECT id FROM parent WHERE id=1 FOR ${modes[s.strength % 4]}`);
      q(1, `SELECT id FROM parent WHERE id=1 FOR ${modes[Math.floor(s.strength / 4)]}`);
      q(0, finish);
      q(1, "COMMIT");
      break;
    }
    case 7:
      q(0, "LISTEN events");
      q(1, "BEGIN");
      q(1, "NOTIFY events,'same'");
      q(1, "NOTIFY events,'same'");
      q(1, finish);
      q(0, "SELECT 1");
      break;
    case 8:
      q(0, "BEGIN");
      q(0, "SELECT pg_advisory_xact_lock(98765)");
      q(1, "SET lock_timeout='60ms'");
      q(1, "SELECT pg_advisory_lock(98765)");
      // A quiet SQL step lets both timers expire before release.
      q(2 % s.sessions, "SELECT 1");
      q(0, finish);
      break;
    case 9:
      q(0, "BEGIN ISOLATION LEVEL REPEATABLE READ");
      q(0, "SELECT n FROM parent WHERE id=1");
      q(1, "UPDATE parent SET n=n+1 WHERE id=1");
      q(0, "SELECT n FROM parent WHERE id=1");
      q(0, finish);
      break;
    case 10:
      q(0, "BEGIN");
      q(0, "LOCK TABLE parent IN ACCESS EXCLUSIVE MODE");
      q(1, "SELECT n FROM parent WHERE id=1");
      q(0, finish);
      break;
  }
  return out;
}

async function runSchedule(steps: Step[], sessions: number, oracle: string) {
  const server = await serve({ port: 0 });
  const schema = `multi_${server.port}_${Math.floor(Math.random() * 1e8)}`;
  const memory = new Sessions(server.connectionString, sessions),
    native = new Sessions(oracle, sessions);
  try {
    await Promise.all([memory.connect(schema), native.connect(schema)]);
    for (const [i, step] of steps.entries()) {
      memory.send(step);
      native.send(step);
      await delay(quiet);
      // Compare all sessions: releasing a lock changes an earlier pending statement too.
      equal([...memory.outcomes], [...native.outcomes], `step ${i}: ${JSON.stringify(step)}`);
    }
    if ([...memory.outcomes.values(), ...native.outcomes.values()].some((o) => o.kind === "blocked"))
      throw new Error("incomplete schedule leaves pending locks");
    for (const pair of [memory, native])
      await Promise.all(pair.clients.map((c) => c.query("ROLLBACK").catch(() => {})));
    await delay(quiet);
    equal(memory.notifications, native.notifications, "notifications");
    for (const sql of [
      "SELECT * FROM parent ORDER BY id",
      "SELECT * FROM child ORDER BY id",
      "SELECT last_value,is_called FROM sq",
      "SELECT last_value,is_called FROM parent_id_seq",
      "SELECT last_value,is_called FROM child_id_seq",
    ]) {
      equal((await memory.clients[0]!.query(sql)).rows, (await native.clients[0]!.query(sql)).rows, sql);
    }
  } finally {
    await Promise.all([memory.close(schema), native.close(schema)]);
    await server.close();
    const cleanup = new pg.Client({ connectionString: oracle });
    await cleanup.connect();
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await cleanup.end();
    }
  }
}

test(
  `generated deterministic multi-session differential schedules (FC_SEED=${seed})`,
  async () => {
    const oracle = process.env.POSTGRES_MEM_ORACLE_URL;
    if (!oracle) throw new Error("Run test:multisession to start the PostgreSQL 18 oracle");
    const arb = fc.record({
      variant: fc.integer({ min: 0, max: 10 }),
      sessions: fc.integer({ min: 2, max: 4 }),
      commit: fc.boolean(),
      key: fc.integer({ min: 0, max: 100 }),
      strength: fc.integer({ min: 0, max: 15 }),
    });
    const result = await fc.check(
      fc.asyncProperty(arb, (scenario) => runSchedule(schedule(scenario), scenario.sessions, oracle)),
      { seed, numRuns: runs, path: process.env.FC_PATH, verbose: true },
    );
    if (result.failed) {
      const scenario = result.counterexample![0];
      let minimized = schedule(scenario);
      let attempts = 0;
      for (let at = 4; at < minimized.length && attempts < 30; ) {
        const candidate = minimized.filter((_, index) => index !== at);
        attempts++;
        try {
          await runSchedule(candidate, scenario.sessions, oracle);
          at++;
        } catch (error) {
          if (error instanceof DifferentialMismatch) minimized = candidate;
          else at++;
        }
      }
      throw new Error(
        `FC_SEED=${seed} FC_PATH=${result.counterexamplePath}\nMinimized interleaving:\n${JSON.stringify(minimized, null, 2)}\n${result.errorInstance}`,
      );
    }
  },
  Math.max(180000, (runs + 30) * (quiet * 20 + 1000)),
);

for (let variant = 0; variant <= 10; variant++)
  for (const commit of [false, true]) {
    test(`multi-session acceptance ${variant} ${commit ? "commit" : "rollback"}`, async () => {
      const oracle = process.env.POSTGRES_MEM_ORACLE_URL;
      if (!oracle) throw new Error("Run test:multisession to start the PostgreSQL 18 oracle");
      await runSchedule(schedule({ variant, sessions: 3, commit, key: 7, strength: 5 }), 3, oracle);
    }, 30000);
  }
