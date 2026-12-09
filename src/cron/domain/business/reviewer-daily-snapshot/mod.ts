/** Nightly reviewer snapshot (REQ-069).
 *
 *  At Eastern midnight, freeze each reviewer's stats for the day that just
 *  ended — Count (audits reviewed) and Average Time (mean gap between their
 *  consecutive completions, breaks > 15 min dropped; same math as the Reviewer
 *  Leaderboard's Avg Handle) — into one Firestore document per day.
 *
 *  Written once, never recomputed: the doc is created with setStoredIfAbsent,
 *  so a second tick, a retry or a redeploy reads back the first answer. Anything
 *  downstream (the audits_completed sheet) posts from this doc, never from a
 *  fresh query. Permanent — no TTL; it is the day's record.
 *
 *  Only users whose role is `reviewer` count. Judges never become reviewedBy
 *  (their writes merge over the reviewer's attribution), but an admin
 *  pencil-flip stamps the admin as reviewedBy — those are not reviews. */

import type { OrgId } from "@core/data/deno-kv/mod.ts";
import { getStored, setStoredIfAbsent } from "@core/data/firestore/mod.ts";
import { listUsers } from "@core/business/auth/mod.ts";
import { queryAuditDoneIndexFresh } from "@audit/domain/data/stats-repository/mod.ts";
import { buildSnapshotRows, etDayWindow, previousEtDay, SNAPSHOT_TZ, type SnapshotRow } from "./rows.ts";

const STORE = "reviewer-daily-snapshot";

export interface ReviewerDailySnapshot {
  /** Eastern calendar day, YYYY-MM-DD. */
  date: string;
  tz: string;
  /** Window covered, epoch ms (Eastern 00:00:00.000 → 23:59:59.999). */
  from: number;
  to: number;
  takenAt: number;
  rows: SnapshotRow[];
}

export async function getReviewerDailySnapshot(orgId: OrgId, date: string): Promise<ReviewerDailySnapshot | null> {
  return await getStored<ReviewerDailySnapshot>(STORE, orgId, date);
}

/** Snapshot the Eastern day before `now`, unless it already exists. */
export async function takeReviewerDailySnapshot(
  orgId: OrgId,
  now: number,
): Promise<{ created: boolean; snapshot: ReviewerDailySnapshot }> {
  const date = previousEtDay(now);
  const existing = await getReviewerDailySnapshot(orgId, date);
  if (existing) return { created: false, snapshot: existing };

  const { from, to } = etDayWindow(date);
  const [entries, reviewers] = await Promise.all([
    queryAuditDoneIndexFresh(orgId, from, to),
    listUsers(orgId, "reviewer"),
  ]);
  const snapshot: ReviewerDailySnapshot = {
    date, tz: SNAPSHOT_TZ, from, to, takenAt: now,
    rows: buildSnapshotRows(entries, new Set(reviewers.map((u) => u.email)), { from, to }),
  };
  const created = await setStoredIfAbsent(STORE, orgId, [date], snapshot);
  if (!created) {
    // Another isolate's tick won the race — its doc is the record.
    const winner = await getReviewerDailySnapshot(orgId, date);
    if (winner) return { created: false, snapshot: winner };
  }
  console.log(`📸 [REVIEWER-SNAPSHOT] ${date}: ${created ? "saved" : "exists"} — ${snapshot.rows.length} reviewer(s), ${entries.length} index row(s)`);
  return { created, snapshot };
}
