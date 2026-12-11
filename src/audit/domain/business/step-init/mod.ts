/** STEP 1: Initialize finding, fetch recording, save to S3. */
import { getFinding, saveFinding } from "@audit/domain/data/audit-repository/mod.ts";
import { trackActive, trackError } from "@audit/domain/data/stats-repository/mod.ts";
import { getPipelineConfig } from "@admin/domain/data/admin-repository/mod.ts";
import { enqueueStep } from "@core/data/qstash/mod.ts";
import { downloadRecording } from "@audit/domain/data/genie/mod.ts";
import { uploadAudio } from "@audit/domain/data/assemblyai/mod.ts";
import { S3Ref } from "@core/data/s3/mod.ts";
import { splitGenieIds, firstGenieId } from "@core/business/genie-ids/mod.ts";


function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const MAX_GENIE_RETRIES = 4; // 1 initial + 3 retries, each 10 min apart
const GENIE_RETRY_DELAY_SEC = 600; // 10 minutes

/** True for real Genie IDs: 8 digits starting with 2 or 3.
 *  All-zeros, 7-digit, or other prefixes are fake/placeholder IDs — no point retrying. */
function isRetryableGenie(rid: string): boolean {
  return /^[23]\d{7}$/.test(rid);
}

export async function stepInit(req: Request): Promise<Response> {
  const body = await req.json();
  const { findingId, orgId } = body;

  const pipelineCfg = await getPipelineConfig(orgId);
  console.log(`[STEP-INIT] ${findingId}: Starting... [parallelism=${pipelineCfg.parallelism}]`);

  // First trackActive("init") removed — the step dispatcher in main.ts
  // already does an awaited pre-track on entry, which writes the same
  // active-tracking row. Calling trackActive again here was a redundant
  // get+set per init handler. With cap=8 init concurrent that's 16 wasted
  // FS ops in flight at peak. The metadata trackActive (line 56-ish below)
  // remains — it adds rid + recordingIdField + startedAt that the dispatcher
  // pre-track doesn't have, and is what makes the dashboard's QB Record
  // column populate.

  console.log(`[STEP-INIT] ${findingId}: getFinding begin orgId=${orgId}`);
  const finding = await getFinding(orgId, findingId);
  console.log(`[STEP-INIT] ${findingId}: getFinding done exists=${finding ? "yes" : "no"}`);
  if (!finding) {
    console.warn(`[STEP-INIT] ${findingId}: finding not found in KV under orgId=${orgId} — returning 404`);
    return json({ error: "finding not found", findingId, orgId }, 404);
  }
  console.log(`[STEP-INIT] ${findingId}: record keys=${JSON.stringify(Object.keys(finding.record ?? {}))} values=${JSON.stringify(finding.record ?? {})}`);
  if (finding.findingStatus === "terminated") return json({ ok: true, skipped: true, reason: "terminated" });

  // Record audit start time (used for duration tracking)
  if (!finding.startedAt) {
    finding.startedAt = Date.now();
    await saveFinding(orgId, finding);
  }

  // Update active entry with QB record metadata + audit start time
  const qbRecordId = String(finding.record?.RecordId ?? "");
  trackActive(orgId, findingId, "init", {
    recordId: qbRecordId || undefined,
    isPackage: finding.recordingIdField === "GenieNumber",
    startedAt: finding.startedAt,
  }).catch(() => {});

  finding.findingStatus = "getting-recording";
  await saveFinding(orgId, finding);

  // Bulk Genie Retry sets this so a still-missing recording finalizes on the
  // FIRST miss instead of climbing the 10-min × 4 retry ladder below. That
  // ladder exists for live audits whose recording may not be ingested yet; a
  // bulk re-run happens AFTER the recording DB is healthy, so a miss means the
  // audio genuinely isn't there and 40 minutes of waiting only clogs a slot.
  const skipGenieRetry = (finding as Record<string, unknown>).skipGenieRetry === true;

  // Multi-genie path: download all genies in parallel
  if (finding.genieIds && finding.genieIds.length > 0) {
    const validIds = finding.genieIds
      .flatMap((gid: any) => {
        const ids = splitGenieIds(gid);
        if (ids.length === 0) console.warn(`[STEP-INIT] ${findingId}: Skipping invalid genie ID "${String(gid)}"`);
        return ids;
      })
      .filter((trimmed: string) => {
        if (trimmed === "0" || trimmed.replace(/0/g, "") === "") {
          console.warn(`[STEP-INIT] ${findingId}: Skipping invalid genie ID "${trimmed}"`);
          return false;
        }
        return true;
      });

    // Each genie lands at a fixed key under this job. One already there came
    // down on an earlier attempt: reuse it, and ask Genie only for the rest.
    const bucket = Deno.env.get("S3_BUCKET") ?? "";
    const results = await Promise.all(
      validIds.map(async (trimmed: string) => {
        const key = `recordings/${finding.auditJobId}/${trimmed}.mp3`;
        const ref = new S3Ref(bucket, key);
        const saved = (finding.genieAttempts ?? 0) > 0 ? await ref.get() : null;
        if (saved) {
          console.log(`[STEP-INIT] ${findingId}: Genie ${trimmed} already in S3 from an earlier attempt`);
          return { key, bytes: saved };
        }
        const bytes = await downloadRecording(Number(trimmed), findingId, orgId);
        if (!bytes) {
          console.warn(`[STEP-INIT] ${findingId}: No recording for genie ${trimmed}`);
          return null;
        }
        await ref.save(bytes);
        console.log(`[STEP-INIT] ${findingId}: Genie ${trimmed} saved (${bytes.byteLength} bytes)`);
        return { key, bytes };
      })
    );

    const successful = results.filter((r): r is { key: string; bytes: Uint8Array } => r !== null);
    const keys = successful.map((r) => r.key);
    const missingIds = validIds.filter((_: string, i: number) => results[i] === null);

    // REQ-071: ANY missing genie climbs the retry ladder, not only "all missing"
    // — auditing the recordings that did come down drops the rest of the call
    // without a word (appeal p3Sc2R9vvJsM81xvDgezx scored its original recording
    // alone because the added one missed once).
    const retryableIds = missingIds.filter(isRetryableGenie);
    const attempts = (finding.genieAttempts ?? 0) + 1;
    if (!skipGenieRetry && retryableIds.length > 0 && attempts < MAX_GENIE_RETRIES) {
      const retryAt = Date.now() + GENIE_RETRY_DELAY_SEC * 1000;
      finding.genieAttempts = attempts;
      finding.genieRetryAt = retryAt;
      await saveFinding(orgId, finding);
      await trackActive(orgId, findingId, "genie-retry", {
        recordId: qbRecordId || undefined,
        isPackage: finding.recordingIdField === "GenieNumber",
        startedAt: finding.startedAt,
        genieRetryAt: retryAt,
        genieAttempts: attempts,
      });
      await enqueueStep("init", { findingId, orgId }, GENIE_RETRY_DELAY_SEC);
      console.log(`[STEP-INIT] ${findingId}: ⏳ Multi-genie ${keys.length}/${validIds.length} recordings — retry ${attempts}/${MAX_GENIE_RETRIES - 1} in ${GENIE_RETRY_DELAY_SEC / 60}min (missing: ${retryableIds.join(",")})`);
      return json({ ok: true, retrying: true, attempt: attempts, retryAt, missing: retryableIds });
    }

    if (keys.length === 0) {
      const reason = retryableIds.length > 0 ? "no recordings (retries exhausted)" : "no recordings (none retryable)";
      console.warn(`[STEP-INIT] ${findingId}: Multi-genie ${reason}`);
      finding.rawTranscript = "Invalid Genie";
      finding.findingStatus = "finished";
      await saveFinding(orgId, finding);
      await enqueueStep("finalize", { findingId, orgId });
      return json({ ok: true, skipped: true, reason });
    }
    if (missingIds.length > 0) {
      console.warn(`[STEP-INIT] ${findingId}: Multi-genie going on with ${keys.length}/${validIds.length} recordings — still missing: ${missingIds.join(",")}`);
    }

    finding.s3RecordingKeys = keys;
    finding.s3RecordingKey = keys[0];

    // Stitch multi-genie audio into one continuous MP3 for the review/judge queue
    if (successful.length > 1) {
      const totalBytes = successful.reduce((sum, r) => sum + r.bytes.byteLength, 0);
      const stitched = new Uint8Array(totalBytes);
      let offset = 0;
      for (const r of successful) {
        stitched.set(r.bytes, offset);
        offset += r.bytes.byteLength;
      }
      const stitchedKey = `recordings/${finding.auditJobId}/stitched.mp3`;
      const stitchedRef = new S3Ref(Deno.env.get("S3_BUCKET") ?? "", stitchedKey);
      await stitchedRef.save(stitched);
      finding.recordingPath = stitchedKey;
      console.log(`[STEP-INIT] ${findingId}: 🎵 Stitched ${successful.length} recordings → ${stitchedKey} (${totalBytes} bytes)`);
    } else {
      finding.recordingPath = keys[0];
    }

    await saveFinding(orgId, finding);

    console.log(`[STEP-INIT] ${findingId}: Multi-genie: ${keys.length} recordings saved`);
    // CRITICAL: carry recording fields in the QStash payload. step-transcribe
    // in a fresh isolate isn't guaranteed to see this saveFinding write within
    // the QStash hop. step-transcribe writes findingStatus="transcribing"
    // immediately on entry, which has overwritten the persisted doc with a
    // stale-read snapshot missing s3RecordingKeys/s3RecordingKey/recordingPath —
    // cascading into the "no s3 key" Invalid-Genie skip on audits whose genie
    // downloaded successfully (see LI6JHRl9-N6uvuRoA8ykO incident). Mirror of
    // the step-poll-transcript → step-transcribe-cb payload-carry pattern.
    await enqueueStep("transcribe", {
      findingId,
      orgId,
      s3RecordingKeys: keys,
      s3RecordingKey: keys[0],
      recordingPath: finding.recordingPath,
    });
    return json({ ok: true, s3Keys: keys });
  }

  // Validate genie ID — keep the first run of digits (e.g. "27475188-error" → "27475188")
  const rid = firstGenieId(finding.recordingId);
  if (!rid || rid === "0" || rid === "00000000" || rid.replace(/0/g, "") === "") {
    console.warn(`[STEP-INIT] ${findingId}: Invalid Genie ID: "${rid}"`);
    finding.rawTranscript = "Invalid Genie";
    finding.findingStatus = "finished";
    await saveFinding(orgId, finding);
    // Skip to finalize (will fail all questions)
    await enqueueStep("finalize", { findingId, orgId });
    return json({ ok: true, skipped: true, reason: "invalid genie" });
  }

  // Download recording from Genie
  const bytes = await downloadRecording(Number(rid), findingId, orgId);
  if (!bytes) {
    const attempts = (finding.genieAttempts ?? 0) + 1;
    if (!skipGenieRetry && isRetryableGenie(rid) && attempts < MAX_GENIE_RETRIES) {
      const retryAt = Date.now() + GENIE_RETRY_DELAY_SEC * 1000;
      finding.genieAttempts = attempts;
      finding.genieRetryAt = retryAt;
      await saveFinding(orgId, finding);
      await trackActive(orgId, findingId, "genie-retry", {
        recordId: qbRecordId || undefined,
        isPackage: finding.recordingIdField === "GenieNumber",
        startedAt: finding.startedAt,
        genieRetryAt: retryAt,
        genieAttempts: attempts,
      });
      await enqueueStep("init", { findingId, orgId }, GENIE_RETRY_DELAY_SEC);
      console.log(`[STEP-INIT] ${findingId}: ⏳ Genie ${rid} not found — retry ${attempts}/${MAX_GENIE_RETRIES - 1} in ${GENIE_RETRY_DELAY_SEC / 60}min`);
      return json({ ok: true, retrying: true, attempt: attempts, retryAt });
    }
    const reason = isRetryableGenie(rid) ? "no recording (retries exhausted)" : "no recording (not retryable)";
    console.warn(`[STEP-INIT] ${findingId}: No recording found for Genie ${rid} — ${reason}`);
    finding.rawTranscript = "Invalid Genie";
    finding.findingStatus = "finished";
    await saveFinding(orgId, finding);
    await enqueueStep("finalize", { findingId, orgId });
    return json({ ok: true, skipped: true, reason });
  }

  // Save to S3
  const s3Key = `recordings/${finding.auditJobId}/${rid}.mp3`;
  const ref = new S3Ref(Deno.env.get("S3_BUCKET") ?? "", s3Key);
  await ref.save(bytes);

  finding.s3RecordingKey = s3Key;
  finding.recordingPath = s3Key;
  await saveFinding(orgId, finding);

  console.log(`[STEP-INIT] ${findingId}: Recording saved to S3 (${bytes.byteLength} bytes)`);

  // Pre-upload to AssemblyAI so transcribe step can skip the upload and return immediately
  try {
    const assemblyAiUploadUrl = await uploadAudio(bytes);
    finding.assemblyAiUploadUrl = assemblyAiUploadUrl;
    await saveFinding(orgId, finding);
    console.log(`[STEP-INIT] ${findingId}: Pre-uploaded to AssemblyAI`);
  } catch (err) {
    console.warn(`[STEP-INIT] ${findingId}: AssemblyAI pre-upload failed (transcribe will retry):`, err);
    // Surface to the daily canary report. Transcribe retries the upload, so the
    // finding normally still finishes → tagged `recovered` → visible but
    // non-paging. Never let tracking break the path.
    trackError(orgId, findingId, "init:assemblyai-preupload", String(err)).catch(() => {});
  }

  // Enqueue transcription — carry recording fields so step-transcribe doesn't
  // depend on this isolate's saveFinding write being visible across the
  // QStash hop. See multi-genie path comment above for context.
  await enqueueStep("transcribe", {
    findingId,
    orgId,
    s3RecordingKey: finding.s3RecordingKey,
    recordingPath: finding.recordingPath,
    assemblyAiUploadUrl: finding.assemblyAiUploadUrl,
  });
  return json({ ok: true, s3Key });
}
