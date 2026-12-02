/** Nullify an audit (REQ-065) — what the admin dashboard's Delete does.
 *
 *  The audit document and its transcript stay in Firestore, stamped
 *  `nullifiedAt` / `nullifiedBy`, so it can still be researched. Everything
 *  that makes it COUNT goes: its audit-history row (which audit history,
 *  record search, the email reports and weekly sheets read), its completed
 *  stat, its chargeback and wire-deduction (payroll) entries, its question-
 *  failure counts, its failed-audits rows, and every review / judge / manager
 *  queue entry. It is also hidden, so any read that filters hidden audits
 *  drops it, and marked nullified, so no later write can index it again.
 *
 *  Its report link — already sent out in emails — keeps working and shows the
 *  audit under a NULLIFIED banner (REQ-066).
 *
 *  Order matters: the nullified marker goes down FIRST, so a review, flip or
 *  backfill racing this call cannot re-index the audit after its rows go. */
import type { OrgId } from "@core/data/deno-kv/mod.ts";
import { getFinding, saveFinding } from "@audit/domain/data/audit-repository/mod.ts";
import {
  deleteAllIndexRowsForFinding,
  forgetRecordSearch,
  markFindingHidden,
  markFindingNullified,
} from "@audit/domain/data/stats-repository/mod.ts";
import { decrementForFinding, hasBeenCounted, markCounted } from "@audit/domain/data/question-stats-repository/mod.ts";
import { deleteFailedFindingRows } from "@audit/domain/data/failed-finding-repository/mod.ts";
import { cleanupFindingFromIndices } from "@judge/domain/data/judge-repository/mod.ts";
import { releaseLocksForFinding } from "@audit/domain/business/dedup-records/mod.ts";

export interface NullifyResult {
  findingId: string;
  nullifiedAt: number;
  indexRowsRemoved: number;
}

export async function nullifyFinding(orgId: OrgId, findingId: string, by: string): Promise<NullifyResult> {
  const finding = await getFinding(orgId, findingId);
  if (!finding) throw new Error(`audit not found: ${findingId}`);
  const nullifiedAt = Number(finding.nullifiedAt) || Date.now();
  const nullifiedBy = String(finding.nullifiedBy ?? "") || by;

  await markFindingNullified(orgId, { findingId, nullifiedAt, nullifiedBy });
  await markFindingHidden(orgId, findingId, nullifiedBy, "nullified");
  await saveFinding(orgId, { ...finding, nullifiedAt, nullifiedBy });

  await cleanupFindingFromIndices(orgId, findingId);
  const indexRowsRemoved = await deleteAllIndexRowsForFinding(orgId, findingId);
  // Only take back a failure count this audit actually added — decrementing an
  // uncounted audit would subtract another audit's failure. Either way it ends
  // marked counted, so a stats backfill never counts it again.
  if (await hasBeenCounted(orgId, findingId)) await decrementForFinding(orgId, finding);
  await markCounted(orgId, findingId, nullifiedAt);
  await deleteFailedFindingRows(orgId, findingId);
  await releaseLocksForFinding(orgId, findingId);

  const recordId = (finding.record as Record<string, unknown> | undefined)?.RecordId;
  if (recordId != null) forgetRecordSearch(orgId, String(recordId));

  console.log(`[NULLIFY] 🚫 ${findingId} by ${nullifiedBy}: kept in Firestore, ${indexRowsRemoved} index row(s) swept, out of every report`);
  return { findingId, nullifiedAt, indexRowsRemoved };
}
