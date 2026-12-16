import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDb } from "../telemetry/db.ts";
import { PER_WEEK, WINDOW_DAYS, statements, summarize } from "./pick.mts";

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
  it("picks the oldest unscored finished runs inside the window, and counts the rest", () => {
    const inWindow = Array.from(
      { length: PER_WEEK + 2 },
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
      [1, ...inWindow.slice(0, PER_WEEK - 1).map(([n]) => n)],
    );
    assert.deepEqual(out.backlog, {
      waiting: 3,
      aged_out: 2,
      say: `3 unscored runs wait for next week, 2 aged out unscored this week: ${PER_WEEK} a week is too few.`,
    });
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
  });

  it("tells the backlog in every case", () => {
    const cases: [number, number, number, string][] = [
      [0, 0, 0, "0 unscored runs wait for next week, 0 aged out unscored this week."],
      [5, 5, 0, "0 unscored runs wait for next week, 0 aged out unscored this week."],
      [PER_WEEK, PER_WEEK, 0, "0 unscored runs wait for next week, 0 aged out unscored this week."],
      [
        PER_WEEK,
        32,
        0,
        "2 unscored runs wait for next week, 0 aged out unscored this week: 30 a week is too few.",
      ],
      [
        1,
        1,
        4,
        "0 unscored runs wait for next week, 4 aged out unscored this week: 30 a week is too few.",
      ],
      [
        PER_WEEK,
        33,
        1,
        "3 unscored runs wait for next week, 1 aged out unscored this week: 30 a week is too few.",
      ],
      [3, 2, 0, "0 unscored runs wait for next week, 0 aged out unscored this week."],
    ];
    for (const [picked, unscored, aged_out, say] of cases) {
      const out = summarize([
        { sql: "", rows: Array(picked).fill({}) },
        { sql: "", rows: [{ unscored, aged_out }] },
      ]);
      assert.equal(out.backlog.say, say, `${picked} ${unscored} ${aged_out}`);
    }
  });
});
