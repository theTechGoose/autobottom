/** What the review queue's "load the next audit" fragment does with a claim.
 *
 *  Prod: finishing an audit's last question with the Y/N keys swapped out the
 *  panel holding the reviewer's email, typing YES cleared the other copy, and
 *  Next Audit asked for `reviewer=` (blank). The API refused that with
 *  `{ error }`, and the fragment drew that refusal as "All caught up" while
 *  the queue still held audits. */
import { assert, assertEquals } from "@std/assert";
import { nextErrorPanel, nextOutcome, resolveReviewer } from "../../lib/review-next.ts";

Deno.test("REQ-063: a blank reviewer falls back to the logged-in user", () => {
  assertEquals(resolveReviewer("", "tm@monsterrg.com"), "tm@monsterrg.com");
  assertEquals(resolveReviewer("   ", "tm@monsterrg.com"), "tm@monsterrg.com");
  assertEquals(resolveReviewer(null, "tm@monsterrg.com"), "tm@monsterrg.com");
  assertEquals(resolveReviewer("other@monsterrg.com", "tm@monsterrg.com"), "other@monsterrg.com", "an explicit reviewer is kept");
  assertEquals(resolveReviewer("", undefined), "", "no param and no session: nothing to invent");
});

Deno.test("REQ-064: a server error is an error, not an empty queue", () => {
  assertEquals(nextOutcome({ error: "reviewer query param required" }), "error");
  assertEquals(nextOutcome({ buffer: [], remaining: 0, retry: true }), "retry");
  assertEquals(nextOutcome({ buffer: [], remaining: 0 }), "empty", "only a real empty claim is 'All caught up'");
  assertEquals(nextOutcome({ buffer: [{ findingId: "f" }], remaining: 0 }), "item");

  const html = nextErrorPanel("reviewer query param required", "/api/review/next-fragment?reviewer=a&types=package&retry=0");
  assert(!html.includes("All caught up"), "the error panel never claims the queue is empty");
  assert(html.includes("reviewer query param required"), "it shows what went wrong");
  assert(html.includes('hx-get="/api/review/next-fragment?reviewer=a&amp;types=package&amp;retry=0"'), "it offers a retry");
  assert(html.includes('href="/review/dashboard"'), "and a way back to the dashboard");
});
