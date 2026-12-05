import { describe, expect, it } from "bun:test";
import { waitForDatabase, type Db } from "./broker/db.ts";

/** A Db whose `select 1` fails with each of `errors` in turn, then answers. */
function flaky(errors: { code: string }[]): Db & { tries: number } {
  const db = {
    tries: 0,
    async query() {
      const error = errors[db.tries++];
      if (error) throw Object.assign(new Error(error.code), error);
      return { rows: [] };
    },
  };
  return db as unknown as Db & { tries: number };
}

describe("waiting for Postgres at startup", () => {
  it("tries again with a growing delay while Postgres is not reachable, then goes on", async () => {
    const db = flaky([{ code: "ECONNREFUSED" }, { code: "57P03" }, { code: "ENOTFOUND" }, { code: "ECONNREFUSED" }, { code: "ECONNREFUSED" }]);
    const delays: number[] = [];
    await waitForDatabase(db, 60_000, () => {}, async (ms) => void delays.push(ms));
    expect(db.tries).toBe(6);
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000]);
  });

  it("gives up after the bound, with the last error", async () => {
    const db = flaky(Array.from({ length: 1000 }, () => ({ code: "ECONNREFUSED" })));
    let slept = 0;
    const started = Date.now();
    const error = await waitForDatabase(db, 300, () => {}, async (ms) => {
      slept += ms;
      await Bun.sleep(ms);
    }).catch((e: { code: string }) => e);
    expect((error as { code: string }).code).toBe("ECONNREFUSED");
    expect(slept).toBeLessThanOrEqual(300);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("fails at once on anything but an unreachable server: a wrong password waits for nothing", async () => {
    const db = flaky([{ code: "28P01" }]);
    let retries = 0;
    const error = await waitForDatabase(db, 60_000, () => void retries++).catch((e: { code: string }) => e);
    expect((error as { code: string }).code).toBe("28P01");
    expect(retries).toBe(0);
  });

  it("with no wait, fails on the first unreachable try", async () => {
    const error = await waitForDatabase(flaky([{ code: "ECONNREFUSED" }]), 0).catch((e: { code: string }) => e);
    expect((error as { code: string }).code).toBe("ECONNREFUSED");
  });
});
