/** REQ-069 (int): at Eastern midnight the app freezes each reviewer's stats for
 *  the day that just ended into Firestore — one document per day, written once,
 *  never recomputed — against the Firestore emulator. */
import { assertEquals } from "#assert";
import { getReviewerDailySnapshot, takeReviewerDailySnapshot } from "./mod.ts";
import { etDayWindow } from "./rows.ts";
import { setStored } from "@core/data/firestore/mod.ts";
import { createUser } from "@core/business/auth/mod.ts";
import { markFindingHidden, queryAuditDoneIndex } from "@audit/domain/data/stats-repository/mod.ts";
import type { OrgId } from "@core/data/deno-kv/mod.ts";

const kvOpts = { sanitizeResources: false, sanitizeOps: false };
const MIN = 60_000;
const DAY = "2026-12-08";
// 2026-12-09 00:00:05 EST — the midnight tick.
const MIDNIGHT = Date.parse("2026-12-09T05:00:05Z");

function newOrg(): OrgId {
  return ("test-req069-" + crypto.randomUUID().slice(0, 8)) as unknown as OrgId;
}

async function seedRow(org: OrgId, fid: string, completedAt: number, reviewedBy?: string): Promise<void> {
  await setStored("audit-done-idx", org, [String(completedAt).padStart(15, "0"), fid], {
    findingId: fid, completedAt, completed: true, score: 100, recordId: "r-" + fid,
    ...(reviewedBy ? { reviewedBy } : {}),
  });
}

async function seedPeople(org: OrgId): Promise<void> {
  await createUser(org, "rev1@x.com", "pw", "reviewer");
  await createUser(org, "rev2@x.com", "pw", "reviewer");
  await createUser(org, "admin@x.com", "pw", "admin");
  await createUser(org, "judge@x.com", "pw", "judge");
}

Deno.test({ name: "REQ-069: the midnight run saves yesterday's per-reviewer Count and Average Time to Firestore", ...kvOpts, fn: async () => {
  const org = newOrg();
  await seedPeople(org);
  const w = etDayWindow(DAY);
  const nine = w.from + 9 * 60 * MIN;
  await seedRow(org, "a1", nine, "rev1@x.com");
  await seedRow(org, "a2", nine + 60_000, "rev1@x.com");
  await seedRow(org, "a3", nine + 180_000, "rev1@x.com");
  await seedRow(org, "b1", nine, "rev2@x.com");
  await seedRow(org, "x1", nine + 5000, "admin@x.com");  // admin pencil-flip
  await seedRow(org, "x2", nine + 6000, "judge@x.com");
  await seedRow(org, "x3", nine + 7000);                  // never reviewed
  await seedRow(org, "early", w.from - 1, "rev1@x.com");  // Dec 7, 23:59:59.999 ET
  await seedRow(org, "late", w.to + 1, "rev1@x.com");     // Dec 9, 00:00 ET

  const { created, snapshot } = await takeReviewerDailySnapshot(org, MIDNIGHT);
  assertEquals(created, true);
  assertEquals(snapshot.date, DAY);
  assertEquals(snapshot.rows, [
    { teamMember: "rev1@x.com", count: 3, avgHandleMs: 90_000, averageTime: "1:30" },
    { teamMember: "rev2@x.com", count: 1, avgHandleMs: null, averageTime: "" },
  ]);

  const stored = await getReviewerDailySnapshot(org, DAY);
  assertEquals(stored?.rows, snapshot.rows);
  assertEquals(stored?.from, w.from);
  assertEquals(stored?.to, w.to);
  assertEquals(stored?.takenAt, MIDNIGHT);
}});

Deno.test({ name: "REQ-069: a snapshot is written once — later runs never recompute or overwrite it", ...kvOpts, fn: async () => {
  const org = newOrg();
  await seedPeople(org);
  const w = etDayWindow(DAY);
  await seedRow(org, "a1", w.from + 60 * MIN, "rev1@x.com");
  const first = await takeReviewerDailySnapshot(org, MIDNIGHT);

  // Later that night an audit gets re-keyed into the day (e.g. a late write).
  await seedRow(org, "a2", w.from + 61 * MIN, "rev1@x.com");
  const again = await takeReviewerDailySnapshot(org, MIDNIGHT + 60 * MIN);
  assertEquals(again.created, false);
  assertEquals(again.snapshot, first.snapshot);
  assertEquals((await getReviewerDailySnapshot(org, DAY))?.rows[0].count, 1);
}});

Deno.test({ name: "REQ-069: the snapshot reads the index fresh, not the dashboard's 30s cache", ...kvOpts, fn: async () => {
  const org = newOrg();
  await seedPeople(org);
  const w = etDayWindow(DAY);
  await seedRow(org, "a1", w.from + 60 * MIN, "rev1@x.com");
  await queryAuditDoneIndex(org, w.from, w.to); // warm the cache for this exact window
  await seedRow(org, "a2", w.from + 62 * MIN, "rev1@x.com");
  const { snapshot } = await takeReviewerDailySnapshot(org, MIDNIGHT);
  assertEquals(snapshot.rows[0].count, 2);
}});

Deno.test({ name: "REQ-069: deleted (nullified) and duplicate-hidden audits are not counted", ...kvOpts, fn: async () => {
  const org = newOrg();
  await seedPeople(org);
  const w = etDayWindow(DAY);
  await seedRow(org, "keep", w.from + 60 * MIN, "rev1@x.com");
  await seedRow(org, "gone", w.from + 61 * MIN, "rev1@x.com");
  await markFindingHidden(org, "gone", "admin@x.com", "nullified");
  const { snapshot } = await takeReviewerDailySnapshot(org, MIDNIGHT);
  assertEquals(snapshot.rows, [{ teamMember: "rev1@x.com", count: 1, avgHandleMs: null, averageTime: "" }]);
}});

Deno.test({ name: "REQ-069: a day nobody reviewed still gets a snapshot, with no rows", ...kvOpts, fn: async () => {
  const org = newOrg();
  await seedPeople(org);
  const { created, snapshot } = await takeReviewerDailySnapshot(org, MIDNIGHT);
  assertEquals(created, true);
  assertEquals(snapshot.rows, []);
  assertEquals((await getReviewerDailySnapshot(org, DAY))?.rows, []);
}});
