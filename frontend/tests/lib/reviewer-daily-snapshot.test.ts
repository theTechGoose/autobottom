/** REQ-069 (unit): the pure half of the nightly reviewer snapshot — the Eastern
 *  day it covers and the rows it freezes. */
import { assertEquals } from "@std/assert";
import {
  buildSnapshotRows,
  etDayKey,
  etDayWindow,
  fmtMinSec,
  previousEtDay,
} from "../../../src/cron/domain/business/reviewer-daily-snapshot/rows.ts";
import { cadence } from "../../../src/review/domain/business/reviewer-cadence/mod.ts";

const MIN = 60_000;

Deno.test("REQ-069: the day runs Eastern midnight to midnight (EST, UTC-5)", () => {
  const w = etDayWindow("2026-12-08");
  assertEquals(new Date(w.from).toISOString(), "2026-12-08T05:00:00.000Z");
  assertEquals(new Date(w.to).toISOString(), "2026-12-09T04:59:59.999Z");
});

Deno.test("REQ-069: the day runs Eastern midnight to midnight (EDT, UTC-4)", () => {
  const w = etDayWindow("2026-07-15");
  assertEquals(new Date(w.from).toISOString(), "2026-07-15T04:00:00.000Z");
  assertEquals(new Date(w.to).toISOString(), "2026-07-16T03:59:59.999Z");
});

Deno.test("REQ-069: DST change days are 23 and 25 hours long", () => {
  const spring = etDayWindow("2026-03-08");
  assertEquals(spring.to + 1 - spring.from, 23 * 60 * MIN);
  const fall = etDayWindow("2026-11-01");
  assertEquals(fall.to + 1 - fall.from, 25 * 60 * MIN);
});

Deno.test("REQ-069: the midnight run snapshots the Eastern day that just ended", () => {
  // 2026-12-09 00:00:30 EST — just after midnight.
  const now = Date.parse("2026-12-09T05:00:30Z");
  assertEquals(previousEtDay(now), "2026-12-08");
  // 2026-12-09 00:30 UTC is still Dec 8 in New York.
  assertEquals(etDayKey(Date.parse("2026-12-09T00:30:00Z")), "2026-12-08");
  // Across a month boundary.
  assertEquals(previousEtDay(Date.parse("2026-12-01T05:00:00Z")), "2026-11-30");
});

Deno.test("REQ-069: Average Time is m:ss", () => {
  assertEquals(fmtMinSec(94_000), "1:34");
  assertEquals(fmtMinSec(26_400), "0:26");
  assertEquals(fmtMinSec(725_000), "12:05");
  assertEquals(fmtMinSec(null), "");
});

Deno.test("REQ-069: per audit — count and mean gap between completions, breaks over 15 min dropped", () => {
  const w = etDayWindow("2026-12-08");
  const t0 = w.from + 9 * 60 * MIN; // 9am ET
  const rows = buildSnapshotRows([
    { reviewedBy: "rev@x.com", completedAt: t0 },
    { reviewedBy: "rev@x.com", completedAt: t0 + 60_000 },        // gap 60s
    { reviewedBy: "rev@x.com", completedAt: t0 + 180_000 },       // gap 120s
    { reviewedBy: "rev@x.com", completedAt: t0 + 180_000 + 40 * MIN }, // break — dropped
  ], new Set(["rev@x.com"]), w);
  assertEquals(rows, [{ teamMember: "rev@x.com", count: 4, avgHandleMs: 90_000, averageTime: "1:30" }]);
});

Deno.test("REQ-069: only reviewers count — judges and admins are left out", () => {
  const w = etDayWindow("2026-12-08");
  const t = w.from + 10 * 60 * MIN;
  const rows = buildSnapshotRows([
    { reviewedBy: "rev@x.com", completedAt: t },
    { reviewedBy: "admin@x.com", completedAt: t + 1000 },
    { reviewedBy: "judge@x.com", completedAt: t + 2000 },
    { completedAt: t + 3000 }, // never reviewed
  ], new Set(["rev@x.com"]), w);
  assertEquals(rows.map((r) => r.teamMember), ["rev@x.com"]);
});

Deno.test("REQ-069: audits outside the Eastern day are not counted", () => {
  const w = etDayWindow("2026-12-08");
  const rows = buildSnapshotRows([
    { reviewedBy: "rev@x.com", completedAt: w.from - 1 },
    { reviewedBy: "rev@x.com", completedAt: w.from },
    { reviewedBy: "rev@x.com", completedAt: w.to },
    { reviewedBy: "rev@x.com", completedAt: w.to + 1 },
  ], new Set(["rev@x.com"]), w);
  assertEquals(rows[0].count, 2);
});

Deno.test("REQ-069: a reviewer with one audit (no gap) has a blank Average Time", () => {
  const w = etDayWindow("2026-12-08");
  const rows = buildSnapshotRows([{ reviewedBy: "rev@x.com", completedAt: w.from + MIN }], new Set(["rev@x.com"]), w);
  assertEquals(rows, [{ teamMember: "rev@x.com", count: 1, avgHandleMs: null, averageTime: "" }]);
});

Deno.test("REQ-069: rows are most audits first, then by email", () => {
  const w = etDayWindow("2026-12-08");
  const t = w.from + MIN;
  const rows = buildSnapshotRows([
    { reviewedBy: "b@x.com", completedAt: t },
    { reviewedBy: "a@x.com", completedAt: t },
    { reviewedBy: "c@x.com", completedAt: t },
    { reviewedBy: "c@x.com", completedAt: t + 1000 },
  ], new Set(["a@x.com", "b@x.com", "c@x.com"]), w);
  assertEquals(rows.map((r) => r.teamMember), ["c@x.com", "a@x.com", "b@x.com"]);
});

Deno.test("REQ-069: cadence matches the leaderboard's Avg Handle math", () => {
  assertEquals(cadence([0, 60_000, 180_000, 180_000 + 16 * MIN]), {
    handled: 2, activeMs: 180_000, avgHandleMs: 90_000, medianHandleMs: 90_000,
  });
  assertEquals(cadence([]), { handled: 0, activeMs: 0, avgHandleMs: 0, medianHandleMs: 0 });
});
