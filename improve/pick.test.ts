import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PER_WEEK, statements, summarize } from "./pick.mts";

describe("improve/pick.mts", () => {
  it("picks the oldest unscored runs inside the window", () => {
    const now = 100 * 86_400_000;
    const [pick, counts] = statements(now);
    const cutoff = 40 * 86_400_000;
    assert.match(pick, new RegExp(`p\\.created_at >= ${cutoff}\\n`));
    assert.match(pick, new RegExp(`order by p\\.created_at limit ${PER_WEEK}$`));
    assert.match(counts, new RegExp(`p\\.created_at < ${cutoff} then 1 end\\) as aged_out`));
  });

  it("tells the backlog in every case", () => {
    const run = { repo: "a/b", number: 1 };
    const cases: [number, number, number, string][] = [
      [1, 1, 0, "0 unscored runs wait for next week, 0 aged out unscored."],
      [1, 3, 0, "2 unscored runs wait for next week, 0 aged out unscored: 30 a week is too few."],
      [1, 1, 4, "0 unscored runs wait for next week, 4 aged out unscored: 30 a week is too few."],
      [0, 0, 0, "0 unscored runs wait for next week, 0 aged out unscored."],
    ];
    for (const [picked, unscored, aged_out, say] of cases) {
      const out = summarize([
        { rows: Array(picked).fill(run) },
        { rows: [{ unscored, aged_out }] },
      ]);
      assert.equal(out.runs.length, picked);
      assert.deepEqual(out.backlog, { waiting: unscored - picked, aged_out, say });
    }
  });
});
