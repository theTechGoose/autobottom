/** REQ-070 (unit): the frozen reviewer snapshot becomes `audits_completed`
 *  rows — Date | Team Member | Count | Average Time. */
import { assertEquals } from "@std/assert";
import { sheetRows } from "../../../src/cron/domain/business/reviewer-daily-snapshot/rows.ts";

Deno.test("REQ-070: each Team Member's snapshot row becomes Date | Team Member | Count | Average Time", () => {
  assertEquals(
    sheetRows({
      date: "2026-12-08",
      rows: [
        { teamMember: "rev1@x.com", count: 212, avgHandleMs: 94_000, averageTime: "1:34" },
        { teamMember: "rev2@x.com", count: 1, avgHandleMs: null, averageTime: "" },
      ],
    }),
    [
      ["2026-12-08", "rev1@x.com", 212, "1:34"],
      ["2026-12-08", "rev2@x.com", 1, ""],
    ],
  );
});

Deno.test("REQ-070: a day nobody reviewed posts no rows", () => {
  assertEquals(sheetRows({ date: "2026-12-08", rows: [] }), []);
});
