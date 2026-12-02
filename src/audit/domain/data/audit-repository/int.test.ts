/** The destination question cache must never outlive its TTL (REQ-068).
 *
 *  The May 6 KV → Firestore migration copied three cache entries (destinations
 *  66, 70, 1302) without `_expiresAt`. A doc with no expiry never expires, so
 *  step-prepare served those May questions for seven months and never asked
 *  QuickBase again. A cache entry with no expiry is now a miss: step-prepare
 *  fetches QuickBase and `cacheQuestions` rewrites it with the 10-minute TTL. */
import { assertEquals } from "#assert";
import { encodeDocId, getDoc, resetFirestoreCredentials, setStoredChunked } from "@core/data/firestore/mod.ts";
import { cacheQuestions, getCachedQuestions } from "./mod.ts";
import type { OrgId } from "@core/data/deno-kv/mod.ts";

const kvOpts = { sanitizeResources: false, sanitizeOps: false };

const seeds = [{
  header: "Understand Reschedule Process",
  unpopulated: "… the $150 will remain on file …",
  populated: "… the $150 will remain on file …",
  autoYesExp: "{{460!0}}=0::Guest didn't purchase WGS",
}];

function freshOrg(): OrgId {
  return ("test-dq-" + crypto.randomUUID().slice(0, 8)) as unknown as OrgId;
}

Deno.test({
  name: "REQ-068: a destination's cached questions with no expiry are a cache miss, so QuickBase is asked again",
  ...kvOpts,
  fn: async () => {
    resetFirestoreCredentials();
    const orgId = freshOrg();
    // Written the way tools/migrate-to-firestore.ts wrote it: no expireInMs.
    await setStoredChunked("destination-questions", orgId, ["66"], seeds);
    const header = await getDoc(encodeDocId("destination-questions", orgId, "66"));
    assertEquals(header?._expiresAt, undefined, "precondition: the stored entry carries no expiry");

    assertEquals(await getCachedQuestions(orgId, "66"), null);
  },
});

Deno.test({
  name: "REQ-068: questions cached by the app (10-minute expiry) are still served from the cache",
  ...kvOpts,
  fn: async () => {
    resetFirestoreCredentials();
    const orgId = freshOrg();
    await cacheQuestions(orgId, "70", seeds);
    assertEquals(await getCachedQuestions(orgId, "70"), seeds);
  },
});

Deno.test({
  name: "REQ-068: re-caching a destination that had no expiry leaves it expiring in 10 minutes and served",
  ...kvOpts,
  fn: async () => {
    resetFirestoreCredentials();
    const orgId = freshOrg();
    await setStoredChunked("destination-questions", orgId, ["1302"], seeds);
    const fresh = [{ ...seeds[0], unpopulated: "… the $200 …", populated: "… the $200 …" }];

    await cacheQuestions(orgId, "1302", fresh);

    const header = await getDoc(encodeDocId("destination-questions", orgId, "1302"));
    assertEquals(typeof header?._expiresAt, "number");
    assertEquals((header!._expiresAt as number) - (header!._updatedAt as number), 10 * 60 * 1000);
    assertEquals(await getCachedQuestions(orgId, "1302"), fresh);
  },
});
