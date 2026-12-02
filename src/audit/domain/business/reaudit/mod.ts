/** Re-audit business module — ports prod main:controller.ts
 *  handleAppealDifferentRecording. Creates a new finding pointing back to the
 *  original (appealSourceFindingId + appealType) and enqueues it through the
 *  normal audit pipeline starting at init. The existing step-init already
 *  handles multi-genie download + stitch, and step-transcribe concatenates the
 *  transcripts, so "additional-recording" just works once `genieIds` is set.
 *
 *  appealType is chosen by whether every original genie stays in the list:
 *    - keeps all originals → "additional-recording" (concat + audit as one call)
 *    - drops any original  → "different-recording" (swap, REQ-008)
 *
 *  A "re-audit-receipt" webhook fires so the agent gets a confirmation email. */

import { nanoid } from "https://deno.land/x/nanoid@v3.0.0/mod.ts";
import type { OrgId } from "@core/data/deno-kv/mod.ts";
import { getFinding, saveFinding, getJob, saveJob } from "@audit/domain/data/audit-repository/mod.ts";
import { enqueueStep } from "@core/data/qstash/mod.ts";
import { cleanupFindingFromIndices } from "@judge/domain/data/judge-repository/mod.ts";
import { assertReviewedBeforeAppeal } from "@review/domain/business/review-queue/mod.ts";
import { fireWebhook } from "@admin/domain/data/admin-repository/mod.ts";
import { decrementForFinding as decrementQuestionFailCounters } from "@audit/domain/data/question-stats-repository/mod.ts";
import { deleteFailedFindingRows } from "@audit/domain/data/failed-finding-repository/mod.ts";

export interface ReauditInput {
  recordingIds: string[];
  comment?: string;
  agentEmail: string;
}

export interface ReauditResult {
  ok: true;
  newFindingId: string;
  reportUrl: string;
  appealType: "different-recording" | "additional-recording";
  agentEmail: string;
}

function selfUrl(): string {
  return Deno.env.get("SELF_URL") ?? "http://localhost:3000";
}

/** Log a step + rethrow with context — narrows down which await failed when
 *  the controller's outer try/catch is the only thing that catches. */
async function step<T>(label: string, fid: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    console.error(`❌ [REAUDIT:${label}] fid=${fid}:`, err);
    throw new Error(`reaudit ${label} failed: ${(err as Error).message}`);
  }
}

export async function startReauditWithGenies(
  orgId: OrgId,
  findingId: string,
  input: ReauditInput,
): Promise<ReauditResult> {
  console.log(`🚀 [REAUDIT] start fid=${findingId} ids=${input.recordingIds.join(",")} agent=${input.agentEmail || "(none)"}`);

  const old = await step("getFinding", findingId, () => getFinding(orgId, findingId));
  if (!old) throw new Error(`finding not found: ${findingId}`);
  if (old.nullifiedAt) throw new Error(`audit ${findingId} was nullified — it can't be re-audited`);
  await assertReviewedBeforeAppeal(orgId, findingId);

  const normalized = input.recordingIds.map((r) => String(r).trim()).filter(Boolean);
  if (!normalized.length) throw new Error("recordingIds must not be empty");
  for (const rid of normalized) {
    if (!/^\d+$/.test(rid)) throw new Error(`invalid recording ID: ${rid}`);
  }

  const originalId = old.recordingId ? String(old.recordingId) : undefined;
  // A multi-recording audit lists every genie in `genieIds`; keeping only the
  // first while dropping another is a swap, not an addition (REQ-008).
  const originalIds = Array.isArray(old.genieIds) && old.genieIds.length
    ? old.genieIds.map((g: unknown) => String(g))
    : originalId ? [originalId] : [];
  const appealType: "different-recording" | "additional-recording" =
    originalIds.length && originalIds.every((g: string) => normalized.includes(g))
      ? "additional-recording"
      : "different-recording";

  // Generate the new finding ID up-front so the old finding doc can carry a
  // `reAuditedTo` pointer. Stale-link UX: anyone landing on the old report
  // gets a one-click jump to the live re-audit, instead of a dead "Re-Audited"
  // pill that goes nowhere.
  const newFindingId = nanoid();

  // Soft-delete old finding: mark reAuditedAt + reAuditedTo and scrub it from
  // every queue/index so the UI stops showing it. Chunks stay so the report
  // page still renders for anyone following a stale link.
  (old as Record<string, unknown>).reAuditedAt = Date.now();
  (old as Record<string, unknown>).reAuditedTo = newFindingId;
  await step("saveFinding(old, reAuditedAt/To)", findingId, () => saveFinding(orgId, old));

  // Flag the manager's remediation row "re-audited" BEFORE the cleanup fires.
  // Submitting new audio is an appeal like any other: the failure the row was
  // queued for may be about to disappear, so the audit leaves the pending queue
  // and shows on the Completed side under its own flag.
  //
  // Ordering matters — the cleanup below is fire-and-forget, so flagging after
  // it would race the delete. Instead the flag lands first and the cleanup is
  // told to leave manager-queue alone. If this re-audit itself fails, the new
  // audit replaces the row anyway when IT lands in the queue.
  try {
    const { markQueueItemAppealed } = await import("@manager/domain/data/manager-repository/mod.ts");
    await markQueueItemAppealed(orgId, findingId, {
      appealState: "re-audited",
      appealedBy: input.agentEmail,
      ...(input.comment ? { appealNote: input.comment } : {}),
    });
  } catch (err) {
    console.warn(`[REAUDIT] ⚠️ ${findingId} manager-queue re-audit flag failed (best-effort):`, err);
  }

  cleanupFindingFromIndices(orgId, findingId, { keepManagerQueue: true }).catch((err) =>
    console.error(`[REAUDIT] ❌ cleanup old fid=${findingId} failed:`, err));
  // Reverse the old finding's contribution to the per-question failure
  // counters. The chargeback/audit-done-idx entries are deleted above so the
  // failure is treated as never-having-happened — the question-fail-stat
  // counters need the same treatment or the "Question Failures" report
  // overcounts. Best-effort; failure doesn't block the re-audit.
  decrementQuestionFailCounters(orgId, old as Record<string, unknown>).catch((err) =>
    console.error(`[REAUDIT] ❌ question-fail counter decrement fid=${findingId} failed:`, err));
  // Drop the old finding's failed-finding-idx rows for the same reason.
  deleteFailedFindingRows(orgId, findingId).catch((err) =>
    console.error(`[REAUDIT] ❌ failed-finding index delete fid=${findingId} failed:`, err));

  // Spin up a fresh job so the new audit appears independent in admin views.
  const oldJobId = old.auditJobId as string | undefined;
  const newJobId = nanoid();
  const newJob: Record<string, unknown> = {
    id: newJobId,
    doneAuditIds: [],
    status: "running",
    timestamp: new Date().toISOString(),
    owner: old.owner ?? "api",
    updateEndpoint: old.updateEndpoint ?? "none",
    recordsToAudit: old.record?.RecordId ? [String(old.record.RecordId)] : [],
  };
  await step("saveJob(new)", findingId, () => saveJob(orgId, newJob));
  if (oldJobId) {
    const existing = await getJob(orgId, oldJobId).catch(() => null);
    if (existing) {
      // Not strictly required — just helps admin see the lineage.
      (existing as Record<string, unknown>).appealedTo = newJobId;
      await saveJob(orgId, existing).catch((err) =>
        console.error(`[REAUDIT] ⚠️  saveJob(old, appealedTo) non-fatal: ${(err as Error).message}`));
    }
  }

  const newFinding: Record<string, unknown> = {
    id: newFindingId,
    auditJobId: newJobId,
    findingStatus: "pending",
    feedback: { heading: "", text: "", viewUrl: "" },
    job: newJob,
    record: old.record,
    recordingIdField: old.recordingIdField,
    recordingId: normalized[0],
    genieIds: normalized,
    owner: old.owner,
    updateEndpoint: old.updateEndpoint,
    qlabConfig: old.qlabConfig,
    appealSourceFindingId: findingId,
    appealType,
    ...(input.comment ? { appealComment: input.comment } : {}),
    startedAt: Date.now(),
  };
  await step("saveFinding(new)", newFindingId, () => saveFinding(orgId, newFinding));

  await step("enqueueStep(init)", newFindingId, () => enqueueStep("init", { findingId: newFindingId, orgId }));

  const reportUrl = `${selfUrl()}/audit/report?id=${newFindingId}`;

  fireWebhook(orgId, "re-audit-receipt", {
    findingId: newFindingId,
    originalFindingId: findingId,
    finding: newFinding,
    appealType,
    genieIds: normalized,
    originalGenieId: originalId ?? "",
    agentEmail: input.agentEmail,
    comment: input.comment ?? "",
    reAuditedAt: Date.now(),
    reportUrl,
    originalReportUrl: `${selfUrl()}/audit/report?id=${findingId}`,
  }).catch((err) => console.error(`[REAUDIT] ❌ re-audit-receipt webhook fid=${newFindingId}:`, err));

  console.log(`📣 [REAUDIT] ${appealType}: old=${findingId} new=${newFindingId} recordings=${normalized.join(",")} agent=${input.agentEmail || "(none)"}`);
  return { ok: true, newFindingId, reportUrl, appealType, agentEmail: input.agentEmail };
}
