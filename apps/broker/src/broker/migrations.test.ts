import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "bun:test";
import { adaptPglite } from "./db.ts";
import { notAdditive } from "./migration-guard.ts";
import { migrate, MIGRATIONS } from "./migrations.ts";

/** The versions from `first` to the newest. */
const from = (first: number) => MIGRATIONS.map((_, index) => index + 1).filter((version) => version >= first);

describe("migrations", () => {
  it("moves a database with the old max_lifetime column to ttl, keeping its environments", async () => {
    const pg = new PGlite();
    const db = adaptPglite(pg);
    await db.query("create table schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
    for (const statement of MIGRATIONS[0]!) await db.query(statement);
    await db.query("insert into schema_migrations (version) values (1)");
    await db.query(
      `insert into environments (env_id, provider_scope, provider, owner, request_id, spec_hash, spec, runtimes, labels, state, created_at, last_active_at, idle_timeout, max_lifetime)
       values ('env-old', 'shared', 'local', 'alice', 'r1', 'h', '{}', '[]', '{}', 'ready', now(), now(), '2h', '7d')`,
    );

    expect(await migrate(db)).toEqual(from(2));
    const { rows } = await db.query<{ env_id: string; idle_timeout: string; ttl: string | null }>("select * from environments");
    expect(rows).toMatchObject([{ env_id: "env-old", idle_timeout: "2h", ttl: null }]);
    expect(Object.keys(rows[0]!)).not.toContain("max_lifetime");
    expect(await migrate(db)).toEqual([]);
    await pg.close();
  });

  it("indexes an existing database's environments for the list: sharing, deletions and reaper deadlines", async () => {
    const pg = new PGlite();
    const db = adaptPglite(pg);
    await db.query("create table schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
    for (const [index, statements] of MIGRATIONS.slice(0, 4).entries()) {
      for (const statement of statements) await db.query(statement);
      await db.query("insert into schema_migrations (version) values ($1)", [index + 1]);
    }
    const insert = (id: string, state: string, labels: object, idle: string | null, ttl: string | null) =>
      db.query(
        `insert into environments (env_id, provider_scope, provider, owner, request_id, spec_hash, spec, runtimes, labels, state, created_at, last_active_at, idle_timeout, ttl)
         values ($1, 'shared', 'local', 'alice', $1, 'h', '{}', '[]', $2, $3, '2026-05-01T09:00:00Z', '2026-05-01T10:00:00Z', $4, $5)`,
        [id, JSON.stringify(labels), state, idle, ttl],
      );
    await insert("env-shared", "ready", { "hangar.dev/share-with": " bob, carol ,bob,, " }, "90m", "7d");
    await insert("env-gone", "deleted", {}, null, null);

    expect(await migrate(db)).toEqual(from(5));
    const { rows } = await db.query<Record<string, unknown>>("select env_id, deleted_at, idle_seconds, ttl_seconds, idle_at, ttl_at from environments order by env_id");
    expect(rows[0]).toMatchObject({ env_id: "env-gone", idle_seconds: null, idle_at: null });
    expect((rows[0]!.deleted_at as Date).toISOString()).toBe("2026-05-01T10:00:00.000Z");
    expect(rows[1]).toMatchObject({ env_id: "env-shared", idle_seconds: 5400, ttl_seconds: 604800, deleted_at: null });
    // The share-with label became a column (5), then shares with roles (24): what it gave short of deleting, `user`.
    const shares = await db.query("select env_id, kind, subject, role, granted_by from shares order by subject");
    expect(shares.rows).toEqual(["bob", "carol"].map((subject) => ({ env_id: "env-shared", kind: "user", subject, role: "user", granted_by: "alice" })));
    expect((rows[1]!.idle_at as Date).toISOString()).toBe("2026-05-01T11:30:00.000Z");
    expect((rows[1]!.ttl_at as Date).toISOString()).toBe("2026-05-08T10:00:00.000Z");
    await pg.close();
  });

  it("moves stopped environments and stop snapshots to paused and pause", async () => {
    const pg = new PGlite();
    const db = adaptPglite(pg);
    await db.query("create table schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
    for (const [index, statements] of MIGRATIONS.slice(0, 9).entries()) {
      for (const statement of statements) await db.query(statement);
      await db.query("insert into schema_migrations (version) values ($1)", [index + 1]);
    }
    await db.query(
      `insert into environments (env_id, provider_scope, provider, owner, request_id, spec_hash, spec, runtimes, labels, state, desired_state, created_at, last_active_at)
       values ('env-a', 'shared', 'local', 'alice', 'r1', 'h', '{}', '[]', '{}', 'stopped', 'stopped', now(), now()),
              ('env-b', 'shared', 'local', 'alice', 'r2', 'h', '{}', '[]', '{}', 'stopping', 'stopped', now(), now())`,
    );
    await db.query("insert into snapshots (id, env_id, owner, key, size, reason, created_at) values ('snap-1', 'env-a', 'alice', 'k', 1, 'stop', now())");

    expect(await migrate(db)).toEqual(from(10));
    const { rows } = await db.query<{ env_id: string; state: string; desired_state: string }>("select env_id, state, desired_state from environments order by env_id");
    expect(rows).toEqual([
      { env_id: "env-a", state: "paused", desired_state: "paused" },
      { env_id: "env-b", state: "pausing", desired_state: "paused" },
    ]);
    expect((await db.query<{ reason: string }>("select reason from snapshots")).rows).toEqual([{ reason: "pause" }]);
    await expect(db.query("update environments set desired_state = 'stopped'")).rejects.toThrow();
    // Environments from before names get one each, so the name is never empty.
    const names = (await db.query<{ name: string }>("select name from environments order by env_id")).rows.map((r) => r.name);
    expect(names).toEqual([expect.stringMatching(/^environment-[0-9a-f]{8}$/), expect.stringMatching(/^environment-[0-9a-f]{8}$/)]);
    expect(new Set(names).size).toBe(2);
    await pg.close();
  });

  it("exposes the forwardPorts of environments from before ports, privately, as create would", async () => {
    const pg = new PGlite();
    const db = adaptPglite(pg);
    await db.query("create table schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
    for (const [index, statements] of MIGRATIONS.slice(0, 17).entries()) {
      for (const statement of statements) await db.query(statement);
      await db.query("insert into schema_migrations (version) values ($1)", [index + 1]);
    }
    const insert = (id: string, state: string, spec: object) =>
      db.query(
        `insert into environments (env_id, name, provider_scope, provider, owner, request_id, spec_hash, spec, runtimes, labels, state, created_at, last_active_at)
         values ($1, $1, 'shared', 'local', 'alice', $1, 'h', $2, '[]', '{}', $3, now(), now())`,
        [id, JSON.stringify(spec), state],
      );
    await insert("env-live", "ready", { forwardPorts: [5173, "localhost:8080", "127.0.0.1:9000", "5173", "db:5432", 7022, 70000, { port: 1 }, "x"] });
    await insert("env-none", "ready", {});
    await insert("env-odd", "ready", { forwardPorts: "3000" });
    await insert("env-gone", "deleted", { forwardPorts: [3000] });

    expect(await migrate(db)).toEqual(from(18));
    const { rows } = await db.query<{ env_id: string; port: number; visibility: string; source: string; created_by: string }>("select env_id, port, visibility, source, created_by from env_ports order by env_id, port");
    expect(rows).toEqual([5173, 8080, 9000].map((port) => ({ env_id: "env-live", port, visibility: "private", source: "forwardPorts", created_by: "alice" })));
    await pg.close();
  });

  it("takes a database at master's ports (18 and 19) on from 20, keeping its ports and links", async () => {
    const pg = new PGlite();
    const db = adaptPglite(pg);
    await db.query("create table schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
    for (const [index, statements] of MIGRATIONS.slice(0, 19).entries()) {
      for (const statement of statements) await db.query(statement);
      await db.query("insert into schema_migrations (version) values ($1)", [index + 1]);
    }
    await db.query(
      `insert into environments (env_id, name, provider_scope, provider, owner, request_id, spec_hash, spec, runtimes, labels, state, created_at, last_active_at)
       values ('env-p', 'env-p', 'shared', 'local', 'alice', 'r', 'h', '{}', '[]', '{}', 'ready', now(), now())`,
    );
    await db.query("insert into env_ports (env_id, port, visibility, source, created_by) values ('env-p', 3000, 'link', 'user', 'alice')");
    await db.query("insert into env_port_links (id, env_id, port, secret_hash, created_by, expires_at) values ('lnk-1', 'env-p', 3000, 'hash', 'alice', now() + interval '1 hour')");

    expect(await migrate(db)).toEqual(from(20));
    expect((await db.query("select env_id, port, visibility from env_ports")).rows).toEqual([{ env_id: "env-p", port: 3000, visibility: "link" }]);
    expect((await db.query("select id from env_port_links")).rows).toEqual([{ id: "lnk-1" }]);
    expect((await db.query<{ owner: string }>("select owner from environments")).rows).toEqual([{ owner: "alice" }]);
    expect(await migrate(db)).toEqual([]);
    await pg.close();
  });

  // Phase 3's migrations come after everything master had when it merged: a database at master's newest (just
  // before them) and one from before ports and sharing both take them on, keeping environments and snapshots.
  const phase3 = MIGRATIONS.findIndex((statements) => statements.some((statement) => statement.includes("create table probe_results")));
  for (const [label, at] of [["master's newest", phase3], ["17, before ports and sharing", 17]] as const) {
    it(`takes a database at ${label} on to named snapshots, disk snapshots and probes`, async () => {
      expect(phase3).toBeGreaterThan(17);
      const pg = new PGlite();
      const db = adaptPglite(pg);
      await db.query("create table schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
      for (const [index, statements] of MIGRATIONS.slice(0, at).entries()) {
        for (const statement of statements) await db.query(statement);
        await db.query("insert into schema_migrations (version) values ($1)", [index + 1]);
      }
      // Who made it is recorded from orgs on; before, there is no such column.
      const madeBy = (await db.query("select 1 from information_schema.columns where table_name = 'environments' and column_name = 'created_by'")).rows.length > 0;
      await db.query(
        `insert into environments (env_id, name, provider_scope, provider, owner, request_id, spec_hash, spec, runtimes, labels, state, created_at, last_active_at, restore_from${madeBy ? ", created_by" : ""})
         values ('env-s', 'app', 'shared', 'local', 'alice', 'r', 'h', '{}', '[]', '{}', 'ready', now(), now(), 'snap-old'${madeBy ? ", 'alice'" : ""})`,
      );
      await db.query("insert into snapshots (id, env_id, owner, key, size, reason, created_at) values ('snap-old', 'env-s', 'alice', 'k', 3, 'pause', now())");

      expect(await migrate(db)).toEqual(from(at + 1));
      const { rows } = await db.query<Record<string, unknown>>("select id, name, kind, store, handle, pending, failed, checked_at from snapshots");
      expect(rows).toEqual([{ id: "snap-old", name: null, kind: "light", store: null, handle: null, pending: false, failed: null, checked_at: null }]);
      expect((await db.query("select restore_from, restored_from from environments")).rows).toEqual([{ restore_from: "snap-old", restored_from: null }]);
      // A named one, and a second of that name refused.
      await db.query("insert into snapshots (id, env_id, owner, key, size, reason, created_at, name) values ('snap-n', 'env-s', 'alice', 'k2', 1, 'manual', now(), 'base')");
      await expect(db.query("insert into snapshots (id, env_id, owner, key, size, reason, created_at, name) values ('snap-m', 'env-s', 'alice', 'k3', 1, 'manual', now(), 'base')")).rejects.toThrow();
      await db.query("insert into probe_results (provider_scope, provider_owner, provider, request_scope, scope, checked_at, results) values ('shared', '', 'local', '{}', '{}', now(), '{}')");
      expect(await migrate(db)).toEqual([]);
      await pg.close();
    });
  }
});

describe("the rename to Islet", () => {
  it("moves stored specs, overrides and template sources from customizations.hangar to customizations.islet", async () => {
    const at = MIGRATIONS.findIndex((statements) => statements.some((s) => s.includes("customizations,islet")));
    expect(at).toBe(44);
    const pg = new PGlite();
    const db = adaptPglite(pg);
    await db.query("create table schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
    for (const [index, statements] of MIGRATIONS.slice(0, at).entries()) {
      for (const statement of statements) await db.query(statement);
      await db.query("insert into schema_migrations (version) values ($1)", [index + 1]);
    }
    const old = { image: "node:22", customizations: { hangar: { network: "open", agents: ["claude-code"] }, vscode: { extensions: ["x"] } } };
    for (const [id, spec] of [["env-old", old], ["env-plain", { image: "node:22" }]] as const) {
      await db.query(
        `insert into environments (env_id, name, provider_scope, provider, owner, created_by, request_id, spec_hash, spec, runtimes, labels, state, created_at, last_active_at)
         values ($1, $1, 'shared', 'local', 'alice', 'alice', $1, 'h', $2, '[]', '{}', 'ready', now(), now())`,
        [id, JSON.stringify(spec)],
      );
    }
    await db.query("insert into overrides (user_id, spec) values ('alice', $1)", [JSON.stringify({ customizations: { hangar: { agents: ["aider"] } } })]);
    const source = '{\n  // a namespace named "hangar" is a value, not the key\n  "customizations": { "hangar" : { "namespace": "hangar" } }\n}';
    await db.query("insert into templates (owner, name, source) values ('alice', 'web', $1)", [source]);

    expect(await migrate(db)).toEqual(from(at + 1));
    const specs = (await db.query<{ env_id: string; spec: unknown }>("select env_id, spec from environments order by env_id")).rows;
    expect(specs).toEqual([
      { env_id: "env-old", spec: { image: "node:22", customizations: { islet: { network: "open", agents: ["claude-code"] }, vscode: { extensions: ["x"] } } } },
      { env_id: "env-plain", spec: { image: "node:22" } },
    ]);
    expect((await db.query("select spec from overrides")).rows).toEqual([{ spec: { customizations: { islet: { agents: ["aider"] } } } }]);
    expect((await db.query("select source from templates")).rows).toEqual([{ source: source.replace('"hangar" :', '"islet" :') }]);
    await pg.close();
  });
});

describe("network ports", () => {
  it("go, once published to an environment, to every network it is in, as each network's own (review S4)", async () => {
    // The migration that made them per network: the one whose statements make network_ports_by_network.
    const at = MIGRATIONS.findIndex((statements) => statements.some((s) => s.includes("create table network_ports_by_network")));
    expect(at).toBeGreaterThan(0);
    const pg = new PGlite();
    const db = adaptPglite(pg);
    await db.query("create table schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
    for (const [index, statements] of MIGRATIONS.slice(0, at).entries()) {
      for (const statement of statements) await db.query(statement);
      await db.query("insert into schema_migrations (version) values ($1)", [index + 1]);
    }
    for (const [id, name] of [["net-1", "one"], ["net-2", "two"]]) await db.query("insert into networks (id, name, owner, created_by) values ($1, $2, 'alice', 'alice')", [id, name]);
    await db.query("insert into network_members (network_id, env_id, added_by) values ('net-1', 'env-r', 'alice'), ('net-2', 'env-r', 'alice'), ('net-1', 'env-q', 'alice')");
    await db.query("insert into network_ports (env_id, port, created_by) values ('env-r', 5432, 'alice'), ('env-q', 80, 'alice'), ('env-gone', 22, 'alice')");

    expect(await migrate(db)).toEqual(from(at + 1));
    const { rows } = await db.query("select network_id, env_id, port from network_ports order by network_id, env_id");
    expect(rows).toEqual([
      { network_id: "net-1", env_id: "env-q", port: 80 },
      { network_id: "net-1", env_id: "env-r", port: 5432 },
      { network_id: "net-2", env_id: "env-r", port: 5432 },
    ]);
    // A network's ports go with it.
    await db.query("delete from networks where id = 'net-2'");
    expect((await db.query("select count(*)::int as n from network_ports")).rows).toEqual([{ n: 2 }]);
    await pg.close();
  });
});

/**
 * Replicas roll one at a time (the Helm chart's Deployment, docs/operations/kubernetes.md): the first new broker
 * migrates at startup while the old ones keep serving on the new schema. That holds only while a migration adds
 * and never takes away or tightens what older code reads or writes. There is no migration Job to fall back on, so
 * this is the guard (migration-guard.ts): from version 50 on, every statement must be one of the additive forms.
 */
describe("migrations stay additive for rolling updates", () => {
  /** The versions released before the chart existed, when brokers were stopped for an upgrade. */
  const BEFORE_ROLLING = 49;

  it("refuses statements that take away or tighten, however they are spelled", () => {
    for (const statement of [
      "alter table environments drop column ttl",
      "alter table environments rename column a to b",
      "alter table environments rename to envs",
      "alter table environments alter column name set not null",
      "alter table environments add column due text not null",
      "drop table shares",
      "truncate snapshots",
      "delete from snapshots where reason = 'pause'",
      "update environments set state = 'paused'",
      // The review's six, each missed by keyword patterns.
      "alter table environments add due text not null",
      "alter table environments alter name type varchar(8)",
      "alter table environments alter name set not null",
      "create unique index environments_name_u on environments (owner, name)",
      "alter table environments add constraint ttl_positive check (ttl > 0)",
      "alter table environments add constraint env_owner_fk foreign key (owner) references users (id)",
      // Comments and case do not hide a statement.
      "ALTER  TABLE environments /* harmless */ ADD due TEXT\n NOT NULL -- default 'x'",
      "alter table environments add column a text, drop column b",
      "grant select on environments to someone",
    ]) expect(notAdditive([statement]), statement).not.toEqual([]);
  });

  it("accepts the additive forms", () => {
    for (const migration of [
      ["alter table environments add column due text not null default ''"],
      ["alter table environments add column due_since timestamptz"],
      ["alter table environments add column wake_retry_at timestamptz, add column wake_retries integer not null default 0"],
      ["create index environments_due on environments (due_since)"],
      ["create index concurrently if not exists environments_due on environments (due_since)"],
      ["create table t (id text primary key, owner text not null)", "create unique index t_owner on t (owner)", "alter table t add constraint c check (id <> '')"],
      ["alter table environments add column region text", "update environments set region = 'eu' where region is null"],
      ["create function f() returns int language sql as $$ select 1 $$"],
      ["insert into settings (k, v) values ('a', 'drop table x')"],
      ["comment on table environments is 'drop'"],
    ]) expect(notAdditive(migration), migration.join("; ")).toEqual([]);
  });

  it("lets a migration marked as contracting through, with its reason", () => {
    expect(notAdditive(["-- islet:contracts the previous release stopped reading ttl\nalter table environments drop column ttl"])).toEqual([]);
    // A marker needs a reason a reviewer can read.
    expect(notAdditive(["-- islet:contracts x\nalter table environments drop column ttl"])).not.toEqual([]);
  });

  it("holds for every migration after the chart's first release", () => {
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(BEFORE_ROLLING);
    const found = MIGRATIONS.flatMap((statements, index) => (index + 1 > BEFORE_ROLLING ? notAdditive(statements).map((why) => `migration ${index + 1}: ${why}`) : []));
    expect(found).toEqual([]);
  });
});
