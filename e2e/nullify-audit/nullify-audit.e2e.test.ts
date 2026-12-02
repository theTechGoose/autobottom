/** Deleting an audit from the admin dashboard nullifies it (REQ-065/066/067).
 *
 *  Delete takes the audit out of every index (record search here), keeps the
 *  document, and its report link — the one already sent out by email — still
 *  opens, under a NULLIFIED banner. A link to an audit that is gone entirely
 *  answers "not found" instead of crashing the server. */
import { story } from "#shots";
import { createUser } from "@core/business/auth/mod.ts";
import { saveFinding, saveTranscript } from "@audit/domain/data/audit-repository/mod.ts";
import { trackCompleted, writeAuditDoneIndex } from "@audit/domain/data/stats-repository/mod.ts";
import { nullifyFinding } from "@audit/domain/business/nullify/mod.ts";

const ORG = Deno.env.get("DEFAULT_ORG_ID") as unknown as Parameters<typeof saveFinding>[0];
const PASS = "e2e-pass-123";
const tag = () => crypto.randomUUID().slice(0, 6);

/** A finished audit with one failed question, indexed under its own QB record. */
async function finishedAudit(): Promise<{ id: string; recordId: string }> {
  const id = `e2e-nullify-${tag()}`;
  const recordId = String(9_000_000 + Math.floor(Math.random() * 999_999));
  const completedAt = Date.now() - 60_000;
  await saveFinding(ORG, {
    id,
    findingStatus: "finished",
    answeredQuestions: [
      { header: "Greeting", populated: "Greeted the guest?", thinking: "Greeted", defense: "", answer: "Yes" },
      { header: "Matching IDs", populated: "Did the TM match IDs?", thinking: "No ID check heard", defense: "", answer: "No" },
    ],
    completedAt,
    record: { RecordId: recordId, RelatedDestinationId: "D" + recordId, VoName: "E2E - Demo TM" },
    recordingId: "27200000",
    recordingIdField: "RelatedDestinationId",
    owner: "api",
  });
  await saveTranscript(ORG, id, "TEAM MEMBER: hello\nGUEST: hi", "TEAM MEMBER: hello\nGUEST: hi", []);
  await writeAuditDoneIndex(ORG, { findingId: id, completedAt, completed: true, score: 50, recordId } as never, { assumeFinished: true });
  await trackCompleted(ORG, id, { recordId, score: 50 }, { assumeFinished: true });
  return { id, recordId };
}

async function loginAdmin(page: { goto(u: string): Promise<unknown>; fill(s: string, v: string): Promise<void>; click(s: string): Promise<void>; waitForURL(u: string): Promise<void> }) {
  const email = `e2e-admin-${tag()}@monsterrg.com`;
  await createUser(ORG, email, PASS, "admin");
  await page.goto("/login");
  await page.fill("input[name=email]", email);
  await page.fill("input[name=password]", PASS);
  await page.click("button[type=submit]");
  await page.waitForURL("**/admin/dashboard");
}

Deno.test("REQ-065: Delete on the dashboard takes the audit out of record search", (t) =>
  story(t, async ({ page, expect }) => {
    const { id, recordId } = await finishedAudit();
    await loginAdmin(page);

    const search = page.locator("form[hx-get='/api/admin/find-by-record']");
    await search.locator("input[name=recordId]").fill(recordId);
    await search.getByRole("button", { name: "Search" }).click();
    // The row shows the id cut to 14 chars; its report link carries all of it.
    const row = page.locator(`#find-record-result a[href="/audit/report?id=${id}"]`);
    await row.waitFor();
    expect(true, "before Delete, record search lists the audit");

    const find = page.locator("form:has(input[placeholder='Finding ID...'])");
    await find.locator("input[name=id]").fill(id);
    page.once("dialog", (d: { accept(): Promise<void> }) => d.accept());
    await find.getByRole("button", { name: "Delete" }).click();
    await page.locator("#find-result").getByText(/Nullified/).waitFor();
    expect(/still in Firestore/i.test(await page.locator("#find-result").innerText()), "the result says the audit is kept");

    await search.getByRole("button", { name: "Search" }).click();
    await page.locator("#find-record-result").getByText(/no audits/i).waitFor();
    // Frames are taken per action: click the result to stamp the empty search.
    await page.locator("#find-record-result").click();
    expect.eq(await row.count(), 0, "after Delete, record search no longer lists it");
  }));

Deno.test("REQ-066: the emailed report link still opens a deleted audit, marked NULLIFIED", (t) =>
  story(t, async ({ page, expect }) => {
    const { id } = await finishedAudit();
    await nullifyFinding(ORG, id, "admin@monsterrg.com");

    // Logged out, the way a team member arrives from the audit email.
    await page.goto(`/audit/report?id=${encodeURIComponent(id)}`);
    const banner = page.locator("#rpt-nullified");
    await banner.waitFor();
    expect(/NULLIFIED/.test(await banner.innerText()), "the report is marked NULLIFIED");
    expect(await page.getByText("Matching IDs").count() > 0, "the report itself still renders");
    expect.eq(await page.getByRole("button", { name: "Appeal Decision" }).count(), 0, "no appeal buttons on a nullified audit");
  }));

Deno.test("REQ-067: the report link of an audit that no longer exists says so instead of crashing", (t) =>
  story(t, async ({ page, expect }) => {
    const res = await page.goto(`/audit/report?id=e2e-never-existed-${tag()}`);
    expect.eq((res as { status(): number } | null)?.status() ?? 0, 200, "the page answers, not a 5xx");
    await page.getByText(/No audit finding with id/).waitFor();
    expect(true, "it explains the audit was not found");
  }));

Deno.test("REQ-066 AMENDMENT: the NULLIFIED banner is smaller — still a red alert, no taller than 90px", (t) =>
  story(t, async ({ page, expect }) => {
    const { id } = await finishedAudit();
    await nullifyFinding(ORG, id, "admin@monsterrg.com");

    await page.goto(`/audit/report?id=${encodeURIComponent(id)}`);
    const banner = page.locator("#rpt-nullified");
    await banner.waitFor();
    const box = await banner.boundingBox();
    expect(!!box && box.height <= 90, `the banner is at most 90px tall (got ${box?.height}px)`);
    expect(/NULLIFIED/.test(await banner.innerText()), "it still says NULLIFIED");
    expect(/does not count/.test(await banner.innerText()), "and still says why");
  }));
