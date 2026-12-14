/** REQ-072: a Genie recording counts as dead only under 15,000 bytes (~5 s at
 *  Genie's 24 kbps) — one floor, not the old 1,024-byte AND 50,000-byte pair.
 *
 *  Incident: appeal re-audit J_gB8Q8BVZIEjRB7xruPe — genie 27752441 was a real
 *  13.3 s follow-up call (40,168 bytes, "not pet friendly … 120 minute
 *  presentation … Correct?" "Yes.") rejected on every try as
 *  "DEAD_URL: file is 40168 bytes (< 50000 min)".
 *
 *  World: a stubbed Genie whose search finds the contract and serves an MP3
 *  of the size under test; everything else misses. */

import { assert, assertEquals } from "#assert";
import { downloadRecording } from "./mod.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };
const CONTRACT = 27752441;
const SRC = `https://genie.test/rec/${CONTRACT}.mp3`;

function mp3(size: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(size);
  b.set([0x49, 0x44, 0x33]); // ID3
  return b;
}

/** Serve `audio` for CONTRACT from every account; miss everything else.
 *  Sleeps collapse to 0 ms so retry ladders are instant. */
async function download(audio: Uint8Array<ArrayBuffer>): Promise<Uint8Array | null> {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : (input instanceof URL ? input.toString() : input.url);
    if (url.includes("judge_search.wr") && url.includes(`filter_contract=${CONTRACT}`)) {
      return new Response(JSON.stringify({ data: [{ contract: String(CONTRACT), src: SRC }] }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    if (url === SRC) return new Response(audio, { status: 200, headers: { "content-type": "audio/mpeg" } });
    return new Response("", { status: 500 });
  }) as typeof globalThis.fetch;
  // deno-lint-ignore no-explicit-any
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, _ms?: number, ...args: unknown[]) =>
    originalSetTimeout(fn, 0, ...args)) as any;
  try {
    return await downloadRecording(CONTRACT);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  }
}

Deno.test({ name: "REQ-072: the 13-second appeal clip (40,168 bytes) downloads", ...opts, fn: async () => {
  const bytes = await download(mp3(40_168));
  assert(bytes, "a 40,168-byte MP3 is a real call, not a dead URL");
  assertEquals(bytes.byteLength, 40_168);
} });

Deno.test({ name: "REQ-072: exactly 15,000 bytes downloads", ...opts, fn: async () => {
  const bytes = await download(mp3(15_000));
  assert(bytes, "15,000 bytes is at the floor, not under it");
  assertEquals(bytes.byteLength, 15_000);
} });

Deno.test({ name: "REQ-072: 14,999 bytes is rejected as dead", ...opts, fn: async () => {
  assertEquals(await download(mp3(14_999)), null);
} });

Deno.test({ name: "REQ-072: a tiny payload (500 bytes) is still rejected", ...opts, fn: async () => {
  assertEquals(await download(mp3(500)), null);
} });
