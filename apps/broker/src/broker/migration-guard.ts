/**
 * Whether a migration only adds: the rule that lets replicas roll one at a time (the Helm chart's Deployment,
 * docs/operations/kubernetes.md#upgrades). The first new broker migrates at startup while the old ones keep serving
 * on the new schema, so a migration may not take away or tighten anything older code reads or writes.
 *
 * Each statement is matched against the forms known to add, and anything else is refused: an unknown statement is
 * not assumed safe. The additive forms:
 *
 * - `create table`, `create sequence`, `create type`, `create extension`, `create schema`, `create view`,
 *   `create function` (not `or replace`), `comment on`, `insert into`;
 * - `create index` (also `concurrently`); `create unique index` only on a table made in the same migration;
 * - `alter table … add [column] …`, each action, for a column that is nullable or has a default; any change to a
 *   table made in the same migration;
 * - `update` that sets only columns added in the same migration (a backfill).
 *
 * A migration that has to take something away carries `-- islet:contracts <why>` in one of its statements, and
 * ships as the second of two releases: the first stops using the thing, the second removes it. The guard then
 * skips it; a reviewer reads the reason.
 */

export const CONTRACTS_MARKER = /--\s*islet:contracts\s+(\S.{11,})/;

/** Text without comments and string literals, lowercase, on one line. */
function normalize(statement: string): string {
  return statement
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\$\$[\s\S]*?\$\$/g, "$$$$")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/;$/, "");
}

/** `text` split at its top-level commas (not those inside parentheses). */
function topLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    else if (text[i] === "," && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

const NAME = String.raw`(?:"[^"]+"|[a-z_][a-z0-9_$]*)(?:\.(?:"[^"]+"|[a-z_][a-z0-9_$]*))?`;
const unquote = (name: string) => name.replace(/"/g, "").split(".").pop()!;

/** What one migration makes, so later statements in it may change those freely. */
interface Made {
  tables: Set<string>;
  columns: Set<string>;
}

/** Why `statement` is not additive, or undefined when it is one of the additive forms. */
function refusal(statement: string, made: Made): string | undefined {
  const s = normalize(statement);
  let m: RegExpExecArray | null;
  if ((m = new RegExp(`^create (?:temp |temporary |unlogged )?table (?:if not exists )?(${NAME})`).exec(s))) {
    made.tables.add(unquote(m[1]!));
    return undefined;
  }
  if ((m = new RegExp(`^create (unique )?index (?:concurrently )?(?:if not exists )?(?:${NAME} )?on (?:only )?(${NAME})`).exec(s))) {
    if (m[1] && !made.tables.has(unquote(m[2]!))) return "a unique index on an existing table: older replicas' inserts and updates can fail on it";
    return undefined;
  }
  if ((m = new RegExp(`^alter table (?:if exists )?(?:only )?(${NAME}) (.*)$`).exec(s))) {
    const table = unquote(m[1]!);
    if (made.tables.has(table)) return undefined;
    for (const action of topLevel(m[2]!)) {
      const add = new RegExp(`^add (?:column )?(?:if not exists )?(${NAME}) (.*)$`).exec(action);
      if (!add || /^(?:constraint|primary|unique|check|foreign|exclude)$/.test(add[1]!)) return `\`${action.slice(0, 60)}\` changes or constrains what older replicas write; only adding a column is additive`;
      const rest = add[2]!;
      if (/\bnot null\b/.test(rest) && !/\bdefault\b/.test(rest) && !/\bgenerated\b/.test(rest)) return `adds the NOT NULL column ${add[1]} without a default: older replicas' inserts would fail`;
      made.columns.add(`${table}.${unquote(add[1]!)}`);
    }
    return undefined;
  }
  if ((m = new RegExp(`^update (?:only )?(${NAME})(?: (?:as )?[a-z_][a-z0-9_]*)? set (.*?)(?: from | where |$)`).exec(s))) {
    const table = unquote(m[1]!);
    if (made.tables.has(table)) return undefined;
    for (const assignment of topLevel(m[2]!)) {
      const column = /^("?[a-z_][a-z0-9_$]*"?)\s*=/.exec(assignment)?.[1];
      if (!column || !made.columns.has(`${table}.${unquote(column)}`)) return `updates ${table}.${column ?? "?"}, which older replicas read: only a column added in the same migration may be backfilled`;
    }
    return undefined;
  }
  if (/^create (?:sequence|type|extension|schema|view|materialized view|function|procedure|aggregate) /.test(s)) return undefined;
  if (/^(?:comment on|insert into) /.test(s)) return undefined;
  return `\`${s.slice(0, 60)}\` is not one of the additive forms (see migration-guard.ts)`;
}

/**
 * Why each statement of `migration` is not additive (empty: it only adds). A migration marked with
 * CONTRACTS_MARKER is skipped.
 */
export function notAdditive(migration: readonly string[]): string[] {
  if (migration.some((statement) => CONTRACTS_MARKER.test(statement))) return [];
  const made: Made = { tables: new Set(), columns: new Set() };
  return migration.flatMap((statement) => {
    const why = refusal(statement, made);
    return why ? [why] : [];
  });
}
