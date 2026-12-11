import { expect, test } from "bun:test";
import pg from "pg";
import { serve } from "../../src/wire/index.ts";
import { Prng } from "../../src/runtime/prng.ts";
import { checkHistory, type Isolation, type TransactionHistory } from "./history-checker.ts";

const seed = Number(process.env.FC_SEED ?? process.env.POSTGRES_MEM_FUZZ_SEED ?? 0x5a17e0e1);
test(`concurrent list-append histories obey declared isolation (FC_SEED=${seed})`, async () => {
  const server = await serve({ port: 0 });
  const clients = Array.from(
    { length: Number(process.env.POSTGRES_MEM_HISTORY_CLIENTS ?? 8) },
    () => new pg.Client({ connectionString: server.connectionString, query_timeout: 10000 }),
  );
  const count = Number(process.env.POSTGRES_MEM_HISTORY_TRANSACTIONS ?? 2000);
  const history: TransactionHistory[] = [];
  let next = 0;
  let event = 0;
  try {
    await Promise.all(clients.map((c) => c.connect()));
    await clients[0]!.query("CREATE TABLE history_register (k int PRIMARY KEY, v text[] NOT NULL)");
    await clients[0]!.query("INSERT INTO history_register VALUES (0,'{}'),(1,'{}'),(2,'{}'),(3,'{}')");
    await Promise.all(
      clients.map(async (client, clientId) => {
        const rng = new Prng(seed + clientId);
        while (next < count) {
          const id = next++;
          const isolation = (["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"] as Isolation[])[rng.nextInt(0, 2)]!;
          const tx: TransactionHistory = { id, isolation, operations: [], committed: false };
          history.push(tx);
          try {
            await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
            const length = rng.nextInt(1, 5);
            for (let n = 0; n < length; n++) {
              const key = rng.nextInt(0, 3),
                started = ++event;
              if (rng.nextInt(0, 2) === 0) {
                const result = await client.query("SELECT v FROM history_register WHERE k=$1", [key]);
                tx.operations.push({ kind: "read", key, observed: result.rows[0].v, started, finished: ++event });
              } else {
                const value = `t${id}.${n}`;
                const result = await client.query(
                  "UPDATE history_register SET v=v || ARRAY[$1::text] WHERE k=$2 RETURNING v",
                  [value, key],
                );
                tx.operations.push({
                  kind: "append",
                  key,
                  value,
                  observed: result.rows[0].v,
                  started,
                  finished: ++event,
                });
              }
            }
            if (rng.nextInt(0, 9) === 0) await client.query("ROLLBACK");
            else {
              await client.query("COMMIT");
              tx.committed = true;
            }
          } catch (error) {
            tx.error = (error as { code?: string }).code;
            await client.query("ROLLBACK");
            expect(["40001", "40P01"]).toContain(tx.error);
          }
        }
      }),
    );
    const final = new Map<number, string[]>(
      (await clients[0]!.query("SELECT k,v FROM history_register ORDER BY k")).rows.map((r) => [r.k, r.v]),
    );
    const anomalies = checkHistory(history, final);
    if (anomalies.length) {
      const ids = new Set(anomalies[0]!.transactions);
      throw new Error(
        `FC_SEED=${seed}\n${JSON.stringify(anomalies[0], null, 2)}\nminimal witness transactions:\n${JSON.stringify(
          history.filter((t) => ids.has(t.id)),
          null,
          2,
        )}`,
      );
    }
  } finally {
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
    await server.close();
  }
}, 120000);
