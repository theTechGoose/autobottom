/** REQ-065: deleting an audit from the admin dashboard NULLIFIES it. The audit
 *  stays in Firestore (stamped nullified, for research), but it leaves every
 *  index, report and view, and nothing can index it again.
 *
 *  The old delete erased the audit body yet left its audit-history row behind
 *  whenever the org had more than 1000 index rows: it looked the row's key up
 *  with a capped scan, missed, and deleted a key that never existed. These
 *  tests seed 1000 other rows ahead of the audit's own so a capped lookup can
 *  never reach it. */
import { assert, assertEquals, assertRejects } from "#assert";
import { nullifyFinding } from "./mod.ts";
import { setStored, getStored, listStoredWithKeys } from "@core/data/firestore/mod.ts";
import { getFinding, getTranscript, saveFinding, saveTranscript } from "@audit/domain/data/audit-repository/mod.ts";
import {
  findAuditsByRecordId,
  getHiddenFindingIds,
  inspectRecordIndex,
  repairRecordIndexForFinding,
  restoreHiddenFinding,
  saveChargebackEntry,
  saveWireDeductionEntry,
  trackCompleted,
  writeAuditDoneIndex,
  writeSoleAuditDoneIndex,
} from "@audit/domain/data/stats-repository/mod.ts";
import {
  configKeyForFinding,
  hasBeenCounted,
  incrFailed,
  markCounted,
  normalizeQuestionKey,
  yyyymm,
} from "@audit/domain/data/question-stats-repository/mod.ts";
import { queryFailedFindings, writeFailedFindingRows } from "@audit/domain/data/failed-finding-repository/mod.ts";
import { populateReviewQueue } from "@review/domain/business/review-queue/mod.ts";
import { getManagerQueue } from "@manager/domain/data/manager-repository/mod.ts";
import { fileJudgeAppeal } from "@audit/domain/business/file-appeal/mod.ts";
import { startReauditWithGenies } from "@audit/domain/business/reaudit/mod.ts";
import type { OrgId } from "@core/data/deno-kv/mod.ts";

const kvOpts = { sanitizeResources: false, sanitizeOps: false };
const ADMIN = "admin@monsterrg.com";
const ANSWERED = [
  { header: "Greeting", populated: "Greeted the guest?", thinking: "yes", defense: "", answer: "Yes" },
  { header: "Matching IDs", populated: "Did the TM match IDs?", thinking: "no", defense: "", answer: "No" },
];

function newOrg(): OrgId {
  return ("test-req065-" + crypto.randomUUID().slice(0, 8)) as unknown as OrgId;
}

/** 1000 rows of OTHER audits that sort ahead of every real row — enough to
 *  fill any 1000-row capped scan before it reaches the audit under test. */
async function fillAheadOfCap(org: OrgId): Promise<void> {
  const writes: Array<() => Promise<void>> = [];
  for (let i = 0; i < 1000; i++) {
    const fid = "a-filler-" + String(i).padStart(4, "0");
    writes.push(() => setStored("audit-done-idx", org, [String(i + 1).padStart(15, "0"), fid], {
      findingId: fid, completedAt: i + 1, completed: true, score: 100, recordId: "filler",
    }));
    writes.push(() => setStored("completed-audit-stat", org, [`${String(i + 1).padStart(13, "0")}-${fid}`], {
      findingId: fid, ts: i + 1, recordId: "filler", score: 100,
    }));
  }
  for (let i = 0; i < writes.length; i += 50) await Promise.all(writes.slice(i, i + 50).map((w) => w()));
}

/** A finished, failed audit written into every store a report reads. */
async function seedAudit(org: OrgId, fid: string, recordId: string): Promise<Record<string, unknown>> {
  const completedAt = Date.now() - 60_000;
  const finding = {
    id: fid,
    findingStatus: "finished",
    answeredQuestions: ANSWERED,
    completedAt,
    record: { RecordId: recordId, VoName: "E2E - Demo TM", RelatedDestinationId: "D" + recordId },
    recordingIdField: "RelatedDestinationId",
    owner: "api",
  };
  await saveFinding(org, finding);
  await saveTranscript(org, fid, "TEAM MEMBER: hello", "TEAM MEMBER: hello", []);
  await writeAuditDoneIndex(org, { findingId: fid, completedAt, completed: true, score: 50, recordId } as never, { assumeFinished: true });
  await trackCompleted(org, fid, { recordId, score: 50 }, { assumeFinished: true });
  await saveChargebackEntry(org, {
    findingId: fid, ts: completedAt, voName: "Demo TM", destination: "D", revenue: "0",
    recordId, score: 50, failedQHeaders: ["Matching IDs"],
  });
  await saveWireDeductionEntry(org, {
    findingId: fid, ts: completedAt, score: 50, questionsAudited: 2, totalSuccess: 1,
    recordId, office: "O", excellenceAuditor: "x", guestName: "G",
  });
  await incrFailed(org, configKeyForFinding(finding), "Matching IDs", fid, completedAt);
  await markCounted(org, fid, completedAt);
  await writeFailedFindingRows(org, finding);
  await populateReviewQueue(org, fid, ANSWERED, "RelatedDestinationId", recordId, undefined, completedAt);
  await setStored("manager-queue", org, [fid], { findingId: fid, status: "pending", completedAt });
  return finding;
}

async function failStat(org: OrgId, finding: Record<string, unknown>): Promise<number> {
  const stat = await getStored<{ failed: number }>(
    "question-fail-stat", org, configKeyForFinding(finding), normalizeQuestionKey("Matching IDs"),
    yyyymm(Number(finding.completedAt)),
  );
  return stat?.failed ?? 0;
}

Deno.test({ name: "REQ-065: a deleted audit stays in Firestore, stamped nullified", ...kvOpts, fn: async () => {
  const org = newOrg();
  const fid = "zzz-req065-keep";
  await seedAudit(org, fid, "650001");

  await nullifyFinding(org, fid, ADMIN);

  const finding = await getFinding(org, fid);
  assert(finding, "the audit document must still be in Firestore");
  assertEquals((finding.answeredQuestions as unknown[]).length, 2, "its answers are kept for research");
  assert(typeof finding.nullifiedAt === "number", "it is stamped with when it was nullified");
  assertEquals(finding.nullifiedBy, ADMIN, "and by whom");
  assert(await getTranscript(org, fid), "the transcript is kept too");
}});

Deno.test({ name: "REQ-065: a deleted audit leaves every report index — audit history, record search, stats, payroll, question failures, failed audits, queues", ...kvOpts, fn: async () => {
  const org = newOrg();
  await fillAheadOfCap(org);
  const fid = "zzz-req065-gone";
  const finding = await seedAudit(org, fid, "650002");
  assertEquals(await failStat(org, finding), 1, "precondition: the failure is counted");
  assertEquals((await inspectRecordIndex(org, fid)).doneIdxRows.length, 1, "precondition: audit history has the row");
  for (const type of ["audit-done-idx", "completed-audit-stat"]) {
    const capped = await listStoredWithKeys<{ findingId?: string }>(type, org);
    assert(!capped.some((r) => r.value?.findingId === fid), `precondition: a 1000-row capped scan of ${type} can't see the audit — the old delete's blind spot`);
  }

  await nullifyFinding(org, fid, ADMIN);

  const idx = await inspectRecordIndex(org, fid);
  assertEquals(idx.doneIdxRows, [], "audit history / email reports / weekly sheets row is gone, past the 1000-row cap");
  assertEquals(idx.completedStatRows, [], "completed-audit stat row is gone, past the 1000-row cap");
  assertEquals(await getStored("chargeback-entry", org, fid), null, "chargeback (payroll) entry is gone");
  assertEquals(await getStored("wire-deduction-entry", org, fid), null, "wire deduction (payroll) entry is gone");
  assertEquals(await failStat(org, finding), 0, "question-failure count is reversed");
  assert(await hasBeenCounted(org, fid), "and stays marked counted, so a stats backfill never counts it again");
  const failed = await queryFailedFindings(org, 0, Date.now() + 1);
  assertEquals(failed.filter((r) => r.findingId === fid), [], "failed-audits analytics row is gone");
  assertEquals(await findAuditsByRecordId(org, "650002"), [], "record search finds nothing");
  assert((await getHiddenFindingIds(org)).has(fid), "every hidden-filtered read drops it");
}});

Deno.test({ name: "REQ-065: a deleted audit is hidden from every non-admin view", ...kvOpts, fn: async () => {
  const org = newOrg();
  const fid = "zzz-req065-views";
  await seedAudit(org, fid, "650003");

  await nullifyFinding(org, fid, ADMIN);

  assertEquals((await getManagerQueue(org)).filter((m) => m.findingId === fid), [], "manager remediation queue");
  assertEquals(await getStored("review-pending", org, fid, 1), null, "review queue");
  assertEquals(await getStored("review-audit-pending", org, fid), null, "review queue counter");
  await assertRejects(
    () => fileJudgeAppeal(org, fid, { auditor: "tm@x.com", appealedQuestions: [1] }),
    Error, "nullified", "no one can appeal it",
  );
  await assertRejects(
    () => startReauditWithGenies(org, fid, { recordingIds: ["123"], agentEmail: "tm@x.com" }),
    Error, "nullified", "no one can re-audit it",
  );
}});

Deno.test({ name: "REQ-065: nothing can put a deleted audit back into an index", ...kvOpts, fn: async () => {
  const org = newOrg();
  const fid = "zzz-req065-guard";
  const finding = await seedAudit(org, fid, "650004");
  await nullifyFinding(org, fid, ADMIN);
  const nullified = (await getFinding(org, fid))!;

  const completedAt = Number(finding.completedAt);
  assertEquals(
    await writeAuditDoneIndex(org, { findingId: fid, completedAt, completed: true, score: 50, recordId: "650004" } as never, { assumeFinished: true }),
    false, "audit-history write is refused",
  );
  assertEquals(await writeSoleAuditDoneIndex(org, nullified, { findingId: fid, score: 50, recordId: "650004" } as never), false);
  await trackCompleted(org, fid, { recordId: "650004", score: 50 }, { assumeFinished: true });
  await saveChargebackEntry(org, {
    findingId: fid, ts: completedAt, voName: "x", destination: "D", revenue: "0", recordId: "650004", score: 50, failedQHeaders: ["Matching IDs"],
  });
  await saveWireDeductionEntry(org, {
    findingId: fid, ts: completedAt, score: 50, questionsAudited: 2, totalSuccess: 1, recordId: "650004", office: "O", excellenceAuditor: "x", guestName: "G",
  });
  assertEquals(await writeFailedFindingRows(org, nullified), 0, "failed-audits write is refused");
  await populateReviewQueue(org, fid, ANSWERED, "RelatedDestinationId", "650004", undefined, completedAt);
  assertEquals((await repairRecordIndexForFinding(org, fid)).repaired, false, "index repair is refused");
  await restoreHiddenFinding(org, fid);

  const idx = await inspectRecordIndex(org, fid);
  assertEquals(idx.doneIdxRows, [], "no audit-history row came back");
  assertEquals(idx.completedStatRows, [], "no completed-stat row came back");
  assertEquals(await getStored("chargeback-entry", org, fid), null, "no chargeback came back");
  assertEquals(await getStored("wire-deduction-entry", org, fid), null, "no wire deduction came back");
  assertEquals(await getStored("review-audit-pending", org, fid), null, "it never re-enters the review queue");
  assertEquals(idx.hidden, true, "restoring a hidden duplicate does not un-hide a nullified audit");
}});

Deno.test({ name: "REQ-065: deleting an audit that does not exist says so", ...kvOpts, fn: async () => {
  await assertRejects(() => nullifyFinding(newOrg(), "no-such-audit", ADMIN), Error, "not found");
}});
