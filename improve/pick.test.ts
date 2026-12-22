import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDb } from "../telemetry/db.ts";
import { WINDOW_DAYS, pick, statements, summarize } from "./pick.mts";

const DAY = 86_400_000;
const now = 200 * DAY;
const cutoff = now - WINDOW_DAYS * DAY;

function run(rows: [number, string | null, string, number, boolean?][]) {
  const db = openDb(":memory:");
  const pr = db.prepare(
    `insert into prs (repo, number, title, url, session, created_at, state, updated_at)
     values ('a/b', ?, '', '', ?, ?, ?, 0)`,
  );
  const scored = db.prepare(
    `insert into scored (repo, number, session, scored_at) values ('a/b', ?, 's', 0)`,
  );
  rows.forEach(([number, session, state, created_at, isScored]) => {
    pr.run(number, session, created_at, state);
    if (isScored) scored.run(number);
  });
  const results = statements(now).map((sql) => ({
    sql,
    rows: db.prepare(sql).all() as Record<string, unknown>[],
  }));
  db.close();
  return summarize(results);
}

describe("improve/pick.mts", () => {
  it("picks every unscored finished run inside the window, oldest first", () => {
    const inWindow = Array.from(
      { length: 40 },
      (_, i) =>
        [100 + i, `s${i}`, "merged", cutoff + (i + 1) * 1000] as [number, string, string, number],
    );
    const out = run([
      ...inWindow,
      [1, "x", "closed", cutoff], // on the cutoff: inside
      [2, "x", "merged", cutoff + 1, true], // scored
      [3, "x", "open", cutoff + 2], // not finished
      [4, null, "merged", cutoff + 3], // no session
      [5, "y", "merged", cutoff - 1], // aged out this week
      [6, "y", "closed", cutoff - 7 * DAY], // aged out, still this week
      [7, "y", "merged", cutoff - 7 * DAY - 1], // aged out before this week
    ]);
    assert.deepEqual(
      out.runs.map((r) => r.number),
      [1, ...inWindow.map(([n]) => n)],
    );
    assert.equal(out.aged_out, 2);
    assert.equal(out.say, `2 runs aged out of the ${WINDOW_DAYS}-day window unscored this week.`);
  });

  it("spans each run from its session's previous PR to its next", () => {
    const out = run([
      [1, "x", "merged", cutoff - DAY, true],
      [2, "x", "merged", cutoff + 10],
      [3, "x", "closed", cutoff + 20, true],
      [4, "z", "merged", cutoff + 30],
    ]);
    assert.deepEqual(
      out.runs.map((r) => [r.number, r.span_from, r.span_to]),
      [
        [2, cutoff - DAY, cutoff + 20],
        [4, null, null],
      ],
    );
    assert.equal(out.say, "No run aged out unscored this week.");
  });

  it("refuses a truncated pick rather than drop runs", () => {
    assert.throws(
      () =>
        summarize([
          { sql: "", rows: [], truncated: true },
          { sql: "", rows: [{ aged_out: 0 }] },
        ]),
      /More unscored runs/,
    );
  });

  describe("pick", () => {
    const none = "No run aged out unscored this week.";
    async function picking(sync: () => Response | Promise<Response>) {
      const calls: string[] = [];
      let synced = false;
      const fake = (async (url: URL, init: RequestInit) => {
        const { authorization } = init.headers as Record<string, string>;
        calls.push(`${init.method} ${url.pathname} ${authorization}`);
        if (url.pathname === "/sync") {
          await new Promise((resolve) => setTimeout(resolve, 10));
          synced = true;
          return sync();
        }
        assert.ok(synced, "a query ran before the sync ended");
        const { sql } = JSON.parse(init.body as string);
        const rows = sql.includes("count(*)") ? [{ aged_out: 0 }] : [{ number: 7 }];
        return Response.json({ rows, truncated: false });
      }) as unknown as typeof fetch;
      const out = await pick("http://collector", "t", now, fake);
      assert.deepEqual(calls, ["POST /sync Bearer t", ...Array(2).fill("POST /query Bearer t")]);
      assert.deepEqual(out.runs, [{ number: 7 }]);
      return out.say;
    }

    it("waits for the collector's sync before it queries", async () => {
      const repos = [{ repo: "a/b", synced_at: now, fresh: true }];
      assert.equal(await picking(() => Response.json({ repos })), none);
    });

    it("names each repo whose list is not fresh, and still picks", async () => {
      const repos = [
        { repo: "a/b", synced_at: now, fresh: true },
        { repo: "a/c", synced_at: 0, fresh: false },
        { repo: "a/d", synced_at: null, fresh: false },
      ];
      assert.equal(
        await picking(() => Response.json({ repos })),
        `${none} The collector's PR list is not fresh for a/c (last synced 1970-01-01T00:00:00.000Z), a/d (never synced), so finished runs may be missing from this pick.`,
      );
    });

    it("says when the sync request itself fails, and still picks", async () => {
      const say = (why: string) =>
        `${none} The collector's PR sync did not finish (${why}), so finished runs may be missing from this pick.`;
      assert.equal(
        await picking(() => new Response("cut off", { status: 502 })),
        say("502: cut off"),
      );
      assert.equal(await picking(() => Promise.reject(new Error("no route"))), say("no route"));
    });
  });
});
