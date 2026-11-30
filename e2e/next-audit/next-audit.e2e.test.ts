/** Next Audit after finishing an audit with the keyboard (REQ-063).
 *
 *  Pressing Y on an audit's last question swaps the panel for "All questions
 *  decided"; after YES, Next Audit must still claim the next audit for the
 *  same reviewer — it used to ask for `reviewer=` (blank) and land on "All
 *  caught up" while the queue still held audits.
 *
 *  Each story seeds its own reviewer, filtered to one audit type, and audits
 *  timed years back so they are the oldest of their type in the shared
 *  emulator project `serve` reads. */
import { story } from "#shots";
import { createUser } from "@core/business/auth/mod.ts";
import { saveFinding, saveTranscript } from "@audit/domain/data/audit-repository/mod.ts";
import { populateReviewQueue } from "@review/domain/business/review-queue/mod.ts";
import { saveReviewerConfig } from "@admin/domain/data/admin-repository/mod.ts";

const ORG = Deno.env.get("DEFAULT_ORG_ID") as unknown as Parameters<typeof saveFinding>[0];
const PASS = "e2e-pass-123";
const tag = () => crypto.randomUUID().slice(0, 6);
const ANSWERED = [
  { header: "Matching IDs", populated: "Did the TM match IDs?", thinking: "No ID check heard", defense: "", answer: "No" },
  { header: "Greeting", populated: "Greeted the guest?", thinking: "Greeted", defense: "", answer: "Yes" },
  { header: "Active Bankruptcy", populated: "Asked about bankruptcy?", thinking: "Not asked", defense: "", answer: "No" },
];

type Kind = "package" | "date-leg";

/** A finished audit of `kind` with two failed questions, queued for review. */
async function queuedAudit(kind: Kind, completedAt: number): Promise<string> {
  const id = `e2e-next-${kind}-${tag()}`;
  const field = kind === "package" ? "GenieNumber" : "RelatedDestinationId";
  const record = kind === "package"
    ? { RecordId: "900300", GenieNumber: "2137100", VoName: "E2E - Demo TM" }
    : { RecordId: "900301", RelatedDestinationId: "D900301", VoName: "E2E - Demo TM" };
  await saveFinding(ORG, {
    id,
    findingStatus: "finished",
    answeredQuestions: ANSWERED,
    completedAt,
    record,
    recordingId: "27200000",
    recordingIdField: field,
    owner: "api",
  });
  await saveTranscript(ORG, id, "TEAM MEMBER: hello\nGUEST: hi", "TEAM MEMBER: hello\nGUEST: hi", []);
  await populateReviewQueue(ORG, id, ANSWERED, field, record.RecordId, undefined, completedAt);
  return id;
}

async function reviewer(kind: Kind): Promise<string> {
  const email = `e2e-reviewer-${tag()}@monsterrg.com`;
  await createUser(ORG, email, PASS, "reviewer");
  await saveReviewerConfig(ORG, email, { allowedTypes: [kind] });
  return email;
}

function keyboardFinishThenNext(kind: Kind, label: string) {
  return (t: Deno.TestContext) =>
    story(t, async ({ page, expect }) => {
      // Before the epoch, one second apart: the first is claimed first, the
      // second next. Other stories queue audits with no completedAt, which
      // sorts as 0, so ours must be older than that to never claim theirs;
      // each run goes 10× further back than real time has passed, so a rerun's
      // audits are older than anything an earlier run left queued.
      const base = -Date.UTC(2000, 0, 1) - (Date.now() - Date.UTC(2026, 0, 1)) * 10;
      const first = await queuedAudit(kind, base);
      const second = await queuedAudit(kind, base + 1_000);
      const email = await reviewer(kind);

      await page.goto("/login");
      await page.fill("input[name=email]", email);
      await page.fill("input[name=password]", PASS);
      await page.click("button[type=submit]");
      await page.waitForURL("**/review/dashboard");

      await page.goto("/review");
      expect.eq(await page.locator("#hx-findingId").inputValue(), first, `the oldest ${label} audit is claimed`);

      await page.keyboard.press("y");
      await page.locator(".verdict-final-answer-btn").first().waitFor();
      await page.keyboard.press("y");
      await page.locator(".queue-finalize-pending").waitFor();
      expect(await page.locator("#hx-email").count() === 0, "the keyboard path swapped out the panel holding the email");

      await page.fill(".queue-overlay:not(.completion) input", "YES");
      await page.press(".queue-overlay:not(.completion) input", "Enter");
      await page.locator(".queue-completion-next").waitFor();
      await page.click(".queue-completion-next");

      // Whichever lands: the next audit's panel, or the bogus empty state.
      await page.locator(`#hx-findingId[value="${second}"], .verdict-caught-up`).first().waitFor({ state: "attached" });
      expect.eq(await page.locator(".verdict-caught-up").count(), 0, "no 'All caught up' while the queue has more");
      expect.eq(await page.locator("#hx-findingId").inputValue(), second, `Next Audit opens the next ${label} audit`);
      expect.eq(await page.locator("#hx-email").inputValue(), email, "claimed for the same reviewer");
    });
}

Deno.test(
  "REQ-063: after YES on a package audit finished with the keyboard, Next Audit opens the next package audit",
  keyboardFinishThenNext("package", "package"),
);

Deno.test(
  "REQ-063: after YES on an internal audit finished with the keyboard, Next Audit opens the next internal audit",
  keyboardFinishThenNext("date-leg", "internal"),
);
