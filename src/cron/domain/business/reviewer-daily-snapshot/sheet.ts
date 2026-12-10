/** Post the nightly reviewer snapshot to the `audits_completed` tab (REQ-070).
 *
 *  The hourly tick freezes yesterday (REQ-069), then appends that day's frozen
 *  rows — never a fresh query — to the spreadsheet in AUDITS_COMPLETED_SHEET_ID.
 *  A failed post is retried every hour for the rest of the Eastern day; at the
 *  next midnight the day is given up and logged once. The snapshot stays in
 *  Firestore either way.
 *
 *  At most one post per day: a `posted` marker is written on success, a short
 *  lease stops two isolates posting at once, and rows already on the tab
 *  (Date + Team Member) are dropped before appending. */

import type { OrgId } from "@core/data/deno-kv/mod.ts";
import { deleteStored, getStored, setStored, setStoredIfAbsent } from "@core/data/firestore/mod.ts";
import { appendSheetRows, loadSheetsCredentials, readSheetColumns } from "@core/data/google-sheets/mod.ts";
import { postedKeys, rowKey } from "@cron/domain/business/weekly-sheets/mod.ts";
import { getReviewerDailySnapshot, takeReviewerDailySnapshot, type ReviewerDailySnapshot } from "./mod.ts";
import { etDayWindow, previousEtDay, sheetRows } from "./rows.ts";

export const AUDITS_COMPLETED_TAB = "audits_completed";
export const AUDITS_COMPLETED_SHEET_ENV = "AUDITS_COMPLETED_SHEET_ID";

/** Final state of a day's post. Permanent, like the snapshot. */
const DONE = "reviewer-snapshot-sheet";
/** Pre-work lease; expires so a run that dies mid-post doesn't burn the day. */
const LEASE = "reviewer-snapshot-sheet-lease";
const LEASE_MS = 10 * 60 * 1000;
/** Date + Team Member identify a row. */
const KEY_IDX = [0, 1];

interface PostMarker {
  date: string;
  status: "posted" | "gave-up";
  at: number;
  appended?: number;
}

export interface PostResult {
  status: "posted" | "already-posted" | "busy" | "failed";
  appended?: number;
  duplicates?: number;
  error?: string;
}

/** Append one frozen snapshot to the tab, unless it is already posted. */
export async function postReviewerSnapshot(orgId: OrgId, snapshot: ReviewerDailySnapshot, now: number): Promise<PostResult> {
  const { date } = snapshot;
  if (await getStored<PostMarker>(DONE, orgId, date)) return { status: "already-posted" };

  // setStoredIfAbsent keys on physical existence; getStored honours expiry.
  // A dead lease must be cleared or it would block the day forever.
  if (await getStored(LEASE, orgId, date)) return { status: "busy" };
  await deleteStored(LEASE, orgId, date).catch(() => {});
  if (!await setStoredIfAbsent(LEASE, orgId, [date], { date, at: now }, { expireInMs: LEASE_MS })) {
    return { status: "busy" };
  }

  try {
    const creds = await loadSheetsCredentials(AUDITS_COMPLETED_SHEET_ENV);
    if (!creds) {
      throw new Error(`Sheets not configured — set SHEETS_SA_S3_KEY + ${AUDITS_COMPLETED_SHEET_ENV}`);
    }
    const rows = sheetRows(snapshot);
    let fresh = rows;
    if (rows.length) {
      const cols = await readSheetColumns(creds, AUDITS_COMPLETED_TAB, ["A", "B"]);
      const onSheet = postedKeys(cols);
      fresh = rows.filter((r) => !onSheet.has(rowKey(r, KEY_IDX)));
    }
    const { appended } = await appendSheetRows(creds, AUDITS_COMPLETED_TAB, fresh);
    await setStored(DONE, orgId, [date], { date, status: "posted", at: now, appended } satisfies PostMarker);
    console.log(`📊 [REVIEWER-SNAPSHOT] ${date}: posted ${appended} row(s) to ${AUDITS_COMPLETED_TAB}${rows.length - fresh.length ? ` (${rows.length - fresh.length} already there)` : ""}`);
    return { status: "posted", appended, duplicates: rows.length - fresh.length };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`❌ [REVIEWER-SNAPSHOT] ${date}: post to ${AUDITS_COMPLETED_TAB} failed — retrying next hour: ${error}`);
    return { status: "failed", error };
  } finally {
    await deleteStored(LEASE, orgId, date).catch(() => {});
  }
}

/** The day before yesterday left unposted is out of its 24h window: mark it
 *  given up, log once, and return its date. */
async function giveUpStale(orgId: OrgId, yesterday: string, now: number): Promise<string | undefined> {
  const stale = previousEtDay(etDayWindow(yesterday).from);
  if (!await getReviewerDailySnapshot(orgId, stale)) return undefined;
  if (await getStored<PostMarker>(DONE, orgId, stale)) return undefined;
  const marked = await setStoredIfAbsent(DONE, orgId, [stale], { date: stale, status: "gave-up", at: now } satisfies PostMarker);
  if (!marked) return undefined;
  console.error(`❌ [REVIEWER-SNAPSHOT] ${stale}: never reached ${AUDITS_COMPLETED_TAB} in 24h — giving up. The snapshot is still in Firestore.`);
  return stale;
}

/** The hourly cron body: freeze yesterday, post it, give up on the day before. */
export async function runReviewerSnapshotTick(
  orgId: OrgId,
  now: number,
): Promise<{ snapshot: ReviewerDailySnapshot; created: boolean; post: PostResult; gaveUp?: string }> {
  const { snapshot, created } = await takeReviewerDailySnapshot(orgId, now);
  const gaveUp = await giveUpStale(orgId, snapshot.date, now);
  const post = await postReviewerSnapshot(orgId, snapshot, now);
  return { snapshot, created, post, ...(gaveUp ? { gaveUp } : {}) };
}
