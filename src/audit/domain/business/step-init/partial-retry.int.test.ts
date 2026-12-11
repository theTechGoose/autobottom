/** REQ-071: a multi-genie audit retries EVERY genie it couldn't download, not
 *  only when all of them failed.
 *
 *  Incident: appeal re-audit p3Sc2R9vvJsM81xvDgezx listed genies 27752151 and
 *  27752441; the second download came back null once, step-init skipped it and
 *  audited the original call alone — same 92, one audio on the report.
 *
 *  World: a stubbed Genie that has a recording for GOOD and nothing for
 *  MISSING; the S3 stand-in is real, so a genie "already downloaded on an
 *  earlier attempt" is one whose recordings/<job>/<genie>.mp3 is in S3. QStash
 *  enqueues are captured, not sent. */

import { assert, assertEquals } from "#assert";
import { stepInit } from "./mod.ts";
import { getFinding, saveFinding } from "@audit/domain/data/audit-repository/mod.ts";
import { S3Ref } from "@core/data/s3/mod.ts";
import type { OrgId } from "@core/data/deno-kv/mod.ts";

const kvOpts = { sanitizeResources: false, sanitizeOps: false };

const GOOD = "27752151";
const MISSING = "27752441";

function uniqueIds(tag: string): { orgId: OrgId; findingId: string; jobId: string } {
  const t = crypto.randomUUID().slice(0, 8);
  return {
    orgId: (`test-pr-${tag}-${t}`) as unknown as OrgId,
    findingId: `f-pr-${tag}-${t}`,
    jobId: `job-pr-${tag}-${t}`,
  };
}

function setupEnv(): void {
  Deno.env.set("QSTASH_TOKEN", "test-stub-token");
  Deno.env.set("LOCAL_QUEUE", "");
}

type Enqueued = { step: string; body: Record<string, unknown> };

/** A valid-looking MP3 (ID3 magic, over Genie's 50 KB floor). */
const GOOD_AUDIO = (() => {
  const b = new Uint8Array(60_000);
  b.set([0x49, 0x44, 0x33]);
  return b;
})();

/** Pass Firestore/S3/token through, capture queue enqueues, serve GOOD's
 *  recording from Genie and miss everything else, and record every Genie call. */
function installStubs(): { restore: () => void; enqueued: Enqueued[]; genieCalls: string[] } {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const enqueued: Enqueued[] = [];
  const genieCalls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input instanceof URL ? input.toString() : input.url);
    if ([":8099", ":9001", ":9003"].some((port) => url.includes(port))) return originalFetch(input, init);
    const m = url.match(/\/audit\/step\/([a-z-]+)/);
    if (m) {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(String(init?.body ?? "{}")); } catch { /* not json */ }
      enqueued.push({ step: m[1], body });
      return new Response(JSON.stringify({ messageId: "stub" }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    genieCalls.push(`${url} ${String(init?.body ?? "")}`);
    if (url.includes("judge_search.wr") && url.includes(`filter_contract=${GOOD}`)) {
      return new Response(JSON.stringify({ data: [{ contract: GOOD, src: `https://genie.test/rec/${GOOD}.mp3` }] }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    if (url === `https://genie.test/rec/${GOOD}.mp3`) {
      return new Response(GOOD_AUDIO, { status: 200, headers: { "content-type": "audio/mpeg" } });
    }
    return new Response("", { status: 500 });
  }) as typeof globalThis.fetch;
  // deno-lint-ignore no-explicit-any
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, _ms?: number, ...args: unknown[]) =>
    originalSetTimeout(fn, 0, ...args)) as any;
  return {
    restore: () => { globalThis.fetch = originalFetch; globalThis.setTimeout = originalSetTimeout; },
    enqueued,
    genieCalls,
  };
}

function reqWith(body: Record<string, unknown>): Request {
  return new Request("https://test.local/audit/step/init", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

function bucket(): string {
  return Deno.env.get("S3_BUCKET") ?? "";
}

async function seedRecording(jobId: string, genie: string, bytes: Uint8Array): Promise<void> {
  await new S3Ref(bucket(), `recordings/${jobId}/${genie}.mp3`).save(bytes);
}

async function seedFinding(orgId: OrgId, findingId: string, jobId: string, extra: Record<string, unknown> = {}) {
  await saveFinding(orgId, {
    id: findingId,
    findingStatus: "pending",
    recordingId: GOOD,
    genieIds: [GOOD, MISSING],
    record: { RecordId: "536347" },
    auditJobId: jobId,
    ...extra,
  });
}

Deno.test({ name: "REQ-071: one genie downloaded and one missing → the audit retries instead of auditing the one it has", ...kvOpts, fn: async () => {
  setupEnv();
  const { orgId, findingId, jobId } = uniqueIds("partial");
  await seedFinding(orgId, findingId, jobId);
  const stub = installStubs();
  try {
    await stepInit(reqWith({ findingId, orgId }));

    const after = (await getFinding(orgId, findingId))!;
    assertEquals(after.genieAttempts, 1, "first retry attempt recorded");
    assert(typeof after.genieRetryAt === "number" && after.genieRetryAt > Date.now(), "retry scheduled in the future");
    const steps = stub.enqueued.map((e) => e.step);
    assert(steps.includes("init"), "re-enqueues init for the delayed retry");
    assert(!steps.includes("transcribe"), "must NOT transcribe with a genie still missing");
    assert(!steps.includes("finalize"), "must NOT finalize while retries remain");
    const saved = await new S3Ref(bucket(), `recordings/${jobId}/${GOOD}.mp3`).get();
    assertEquals(saved?.byteLength, GOOD_AUDIO.byteLength, "the genie that did download is kept in S3 for the retry");
  } finally {
    stub.restore();
  }
}});

Deno.test({ name: "REQ-071: a retry only re-asks Genie for the genies still missing", ...kvOpts, fn: async () => {
  setupEnv();
  const { orgId, findingId, jobId } = uniqueIds("refetch");
  await seedRecording(jobId, GOOD, new Uint8Array([1, 2, 3]));
  await seedFinding(orgId, findingId, jobId, { genieAttempts: 1 });
  const stub = installStubs();
  try {
    await stepInit(reqWith({ findingId, orgId }));
    const askedGood = stub.genieCalls.some((c) => c.includes(`filter_contract=${GOOD}`));
    assert(stub.genieCalls.some((c) => c.includes(`filter_contract=${MISSING}`)), `Genie is asked for ${MISSING} again`);
    assert(!askedGood, `Genie must not be asked for ${GOOD} again — it is already in S3`);
  } finally {
    stub.restore();
  }
}});

Deno.test({ name: "REQ-071: once every genie is in, the audit goes on with all of them, stitched", ...kvOpts, fn: async () => {
  setupEnv();
  const { orgId, findingId, jobId } = uniqueIds("all");
  await seedRecording(jobId, GOOD, new Uint8Array([1, 2, 3]));
  await seedRecording(jobId, MISSING, new Uint8Array([4, 5]));
  await seedFinding(orgId, findingId, jobId, { genieAttempts: 2 });
  const stub = installStubs();
  try {
    await stepInit(reqWith({ findingId, orgId }));

    const keys = [`recordings/${jobId}/${GOOD}.mp3`, `recordings/${jobId}/${MISSING}.mp3`];
    const transcribe = stub.enqueued.find((e) => e.step === "transcribe");
    assert(transcribe, "hands off to transcribe");
    assertEquals(transcribe.body.s3RecordingKeys, keys, "both recordings, in genie order");
    assertEquals(transcribe.body.recordingPath, `recordings/${jobId}/stitched.mp3`);
    const stitched = await new S3Ref(bucket(), `recordings/${jobId}/stitched.mp3`).get();
    assertEquals(stitched && Array.from(stitched), [1, 2, 3, 4, 5], "stitched in genie order");
    assert(!stub.enqueued.some((e) => e.step === "init"), "no further retry");
  } finally {
    stub.restore();
  }
}});

Deno.test({ name: "REQ-071: when the retries run out with a genie still missing, the audit goes on with what it has (unchanged)", ...kvOpts, fn: async () => {
  setupEnv();
  const { orgId, findingId, jobId } = uniqueIds("exhausted");
  await seedFinding(orgId, findingId, jobId, { genieAttempts: 3 });
  const stub = installStubs();
  try {
    await stepInit(reqWith({ findingId, orgId }));
    const transcribe = stub.enqueued.find((e) => e.step === "transcribe");
    assert(transcribe, "hands off to transcribe after the last attempt");
    assertEquals(transcribe.body.s3RecordingKeys, [`recordings/${jobId}/${GOOD}.mp3`]);
    assert(!stub.enqueued.some((e) => e.step === "init"), "no fifth attempt");
  } finally {
    stub.restore();
  }
}});

Deno.test({ name: "REQ-071: Bulk Genie Retry (skipGenieRetry) still never waits on a missing genie", ...kvOpts, fn: async () => {
  setupEnv();
  const { orgId, findingId, jobId } = uniqueIds("skip");
  await seedFinding(orgId, findingId, jobId, { skipGenieRetry: true });
  const stub = installStubs();
  try {
    await stepInit(reqWith({ findingId, orgId }));
    assert(stub.enqueued.some((e) => e.step === "transcribe"), "goes straight on");
    assert(!stub.enqueued.some((e) => e.step === "init"), "no retry ladder");
  } finally {
    stub.restore();
  }
}});
