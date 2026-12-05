import pg from "pg";
import { IsletError } from "@islet/protocol";
import { SpanKind, SpanStatusCode, withSpan } from "@islet/telemetry";

export type Row = Record<string, unknown>;

/** The one method the store needs, in node-postgres's shape (also satisfied by PGlite). */
export interface Queryable {
  query<R extends Row = Row>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

export interface Db extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /**
   * One short query for checks and gauges (GET /readyz, the gauge refresh), on a pool of its own of at
   * most two connections whose statements the server cancels after PROBE_STATEMENT_TIMEOUT_MS (and lock
   * waits after PROBE_LOCK_TIMEOUT_MS). The caller gives up after `timeoutMs`; a locked table can hold at
   * most two backends, for at most the statement timeout, and never the API's pool.
   */
  probe?<R extends Row = Row>(text: string, timeoutMs: number): Promise<{ rows: R[] }>;
  /**
   * Runs `fn` holding a Postgres advisory lock named `key`, so brokers sharing the database run such work one at a
   * time. The lock is held on a connection of a pool of its own (LOCK_CONNECTIONS), never the API's: `fn`'s queries
   * use the API's pool, which a lock never holds (review 6a r3 B1). Waiting for a lock connection or for the lock
   * itself gives up after LOCK_WAIT_MS with backend_unavailable. Absent for an in-process database (PGlite): one
   * process has it, and serialises in memory.
   */
  lock?<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

/** `db.probe` when the database has one, else the query raced against the timeout. */
export function probe<R extends Row = Row>(db: Db, text: string, timeoutMs: number): Promise<{ rows: R[] }> {
  if (db.probe) return db.probe<R>(text, timeoutMs);
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    db.query<R>(text),
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs))),
  ]).finally(() => clearTimeout(timer));
}

/** Connections the probe pool may hold. */
export const PROBE_CONNECTIONS = 2;
/** Server-side limits on a probe's statement and on its wait for a lock. */
export const PROBE_STATEMENT_TIMEOUT_MS = 2000;
export const PROBE_LOCK_TIMEOUT_MS = 1000;

/** Connections the lock pool may hold: locks held at once, on different keys, by one broker. */
export const LOCK_CONNECTIONS = 16;
/** How long a lock, or a connection to hold one on, is waited for. */
export const LOCK_WAIT_MS = 120_000;

/**
 * How the pool reaches Postgres. `direct` (default): its own connections, so session settings and session locks
 * hold. `transaction`: through a pooler in transaction mode (PgBouncer, Neon's pooled URL), where consecutive
 * statements outside a transaction may run on different server connections and startup parameters are refused:
 * the probe's timeouts become `set local` in a transaction, and a lock is a transaction-level advisory lock held
 * by an open transaction, never a session lock.
 */
export interface PostgresOptions {
  max?: number;
  pooler?: "direct" | "transaction";
  /** Connections the probe and lock pools may hold (defaults PROBE_CONNECTIONS and LOCK_CONNECTIONS). */
  probeConnections?: number;
  lockConnections?: number;
}

export function postgresDb(url: string, options: PostgresOptions = {}): Db {
  const pooled = options.pooler === "transaction";
  const probeConnections = options.probeConnections ?? PROBE_CONNECTIONS;
  const pool = new pg.Pool({ connectionString: url, max: options.max ?? 10, ...(pooled ? { idleTimeoutMillis: 10_000 } : {}) });
  const probePool = new pg.Pool({
    connectionString: url,
    max: probeConnections,
    connectionTimeoutMillis: PROBE_STATEMENT_TIMEOUT_MS,
    // A pooler in transaction mode refuses these as startup parameters: probe() sets them per transaction instead.
    ...(pooled ? {} : { statement_timeout: PROBE_STATEMENT_TIMEOUT_MS, lock_timeout: PROBE_LOCK_TIMEOUT_MS }),
    idleTimeoutMillis: 30_000,
  });
  const lockPool = new pg.Pool({ connectionString: url, max: options.lockConnections ?? LOCK_CONNECTIONS, connectionTimeoutMillis: LOCK_WAIT_MS, ...(pooled ? {} : { lock_timeout: LOCK_WAIT_MS }), idleTimeoutMillis: 30_000 });
  // An idle client losing its connection must not crash the broker; the next query reconnects.
  pool.on("error", () => undefined);
  probePool.on("error", () => undefined);
  lockPool.on("error", () => undefined);
  const busy = () => new IsletError("backend_unavailable", "other work of the same owner is still running; try again shortly");
  let probesRunning = 0;
  return {
    query: <R extends Row>(text: string, params?: unknown[]) => pool.query<R>(text, params),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const out = await fn({ query: <R extends Row>(text: string, params?: unknown[]) => client.query<R>(text, params) });
        await client.query("commit");
        return out;
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async lock(key, fn) {
      const client = await lockPool.connect().catch(() => {
        throw busy();
      });
      // 55P03: lock_timeout, another broker's work on the key went on too long.
      const refused = (error: unknown) => ((error as { code?: string }).code === "55P03" ? busy() : error);
      if (pooled) {
        // A transaction keeps one server connection behind the pooler: the lock lives as long as it does.
        try {
          await client.query("begin");
          await client.query(`set local lock_timeout = ${LOCK_WAIT_MS}`);
          await client.query("select pg_advisory_xact_lock(hashtext($1))", [key]);
        } catch (error) {
          await client.query("rollback").catch(() => undefined);
          client.release(error as Error);
          throw refused(error);
        }
        try {
          return await fn();
        } finally {
          await client.query("commit").then(
            () => client.release(),
            (error: unknown) => client.release(error as Error),
          );
        }
      }
      try {
        await client.query("select pg_advisory_lock(hashtext($1))", [key]);
      } catch (error) {
        client.release(error as Error);
        throw refused(error);
      }
      try {
        return await fn();
      } finally {
        // A failed unlock drops the connection, and the session's locks with it.
        await client.query("select pg_advisory_unlock(hashtext($1))", [key]).then(
          () => client.release(),
          (error: unknown) => client.release(error as Error),
        );
      }
    },
    async close() {
      await Promise.all([pool.end(), probePool.end(), lockPool.end()]);
    },
    probe<R extends Row>(text: string, timeoutMs: number) {
      // Two probes run and two more may wait for them (readyz and a gauge refresh at once); past that, while
      // every probe connection is busy (a locked table), a new probe fails at once instead of queueing.
      if (probesRunning >= 2 * probeConnections) return Promise.reject(new Error("no answer: earlier checks are still waiting on Postgres"));
      probesRunning++;
      const query = (pooled ? pooledProbe<R>(probePool, text) : probePool.query<R>(`/* islet probe */ ${text}`)).finally(() => probesRunning--);
      return new Promise<{ rows: R[] }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
        // The caller stops waiting at its timeout; the server ends the query by its own statement_timeout,
        // and only then is the connection released, so a locked table holds at most PROBE_CONNECTIONS backends.
        query.then(
          (result) => {
            clearTimeout(timer);
            resolve({ rows: result.rows });
          },
          (error: Error) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });
    },
  };
}

/** A probe behind a pooler in transaction mode: its timeouts set for its own transaction. */
async function pooledProbe<R extends Row>(pool: pg.Pool, text: string): Promise<{ rows: R[] }> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(`set local statement_timeout = ${PROBE_STATEMENT_TIMEOUT_MS}`);
    await client.query(`set local lock_timeout = ${PROBE_LOCK_TIMEOUT_MS}`);
    const result = await client.query<R>(`/* islet probe */ ${text}`);
    await client.query("commit");
    client.release();
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    client.release(error as Error);
    throw error;
  }
}

/** Errors that mean Postgres is not reachable or not accepting connections yet, rather than refusing this broker. */
const NOT_YET = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "57P03", "57P01", "53300"]);
export const notReachableYet = (error: unknown): boolean => {
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code === "string" && NOT_YET.has(code)) return true;
  return typeof message === "string" && /Connection terminated|timeout expired|connect ECONNREFUSED/i.test(message);
};

/**
 * Wait for Postgres to answer at startup, trying again after 0.5 s, 1 s, 2 s and so on up to 8 s between tries, for at
 * most `waitMs` in all: a pod started before its database (a first install, a node coming back) waits instead of
 * exiting and being restarted. Anything else (a wrong password, a missing database) fails at once.
 */
export async function waitForDatabase(db: Db, waitMs: number, onRetry: (error: unknown, delayMs: number) => void = () => {}, sleep = (ms: number) => Bun.sleep(ms)): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (let delay = 500; ; delay = Math.min(delay * 2, 8000)) {
    try {
      await db.query("select 1");
      return;
    } catch (error) {
      const left = deadline - Date.now();
      if (!notReachableYet(error) || left <= 0) throw error;
      const wait = Math.min(delay, left);
      onRetry(error, wait);
      await sleep(wait);
    }
  }
}

/**
 * A failed query as its span says it: the SQLSTATE and the constraint, never Postgres's message, whose
 * details carry the row's values (`Key (owner, name)=(ada, thesis)`).
 */
export function postgresFailure(error: unknown): { code: string; message: string } {
  const { code, constraint } = error as { code?: unknown; constraint?: unknown };
  const sqlstate = typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "unknown";
  return { code: `postgres_${sqlstate}`, message: `postgres error ${sqlstate}${typeof constraint === "string" && /^[\w.]{1,63}$/.test(constraint) ? ` on ${constraint}` : ""}` };
}

/** A span per query and per transaction. The query text has placeholders, never values. */
export function tracedDb(db: Db): Db {
  const traced = (q: Queryable): Queryable => ({
    async query<R extends Row = Row>(text: string, params?: unknown[]) {
      const operation = /^\s*(\w+)/.exec(text)?.[1]?.toUpperCase() ?? "QUERY";
      let failure: { error: unknown } | undefined;
      const result = await withSpan(`db ${operation}`, { kind: SpanKind.CLIENT, attributes: { "db.system.name": "postgresql", "db.operation.name": operation, "db.query.text": text.slice(0, 2000) } }, async (span) => {
        try {
          return await q.query<R>(text, params);
        } catch (error) {
          const { code, message } = postgresFailure(error);
          span.setStatus({ code: SpanStatusCode.ERROR, message });
          span.setAttribute("error.type", code);
          failure = { error };
          return undefined;
        }
      });
      if (failure) throw failure.error;
      return result!;
    },
  });
  return {
    ...traced(db),
    transaction: (fn) => withSpan("db transaction", { kind: SpanKind.CLIENT, attributes: { "db.system.name": "postgresql" } }, () => db.transaction((tx) => fn(traced(tx)))),
    close: () => db.close(),
    ...(db.probe ? { probe: db.probe.bind(db) } : {}),
    ...(db.lock ? { lock: db.lock.bind(db) } : {}),
  };
}

/** What `pglite.ts` (tests) and `postgresDb` both adapt to. */
export interface PgliteLike {
  query<R>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
  transaction<T>(fn: (tx: { query<R>(text: string, params?: unknown[]): Promise<{ rows: R[] }> }) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function adaptPglite(db: PgliteLike): Db {
  return {
    query: (text, params) => db.query(text, params),
    transaction: (fn) => db.transaction((tx) => fn({ query: (text, params) => tx.query(text, params) })),
    close: () => db.close(),
  };
}
