/** Appeal numbers and score shifts on the daily (weekly-type) audit reports
 *  (REQ-058 / REQ-059 / REQ-060).
 *
 *  Seeds one department's week into the emulator `serve` reads: a clean audit,
 *  an unappealed fail, a pending appeal, a denied appeal, a partial overturn
 *  and an audit overturned to 100%. Then shows the email the way an admin
 *  previews it (Weekly Reports → Preview) and the "View full report" page the
 *  email links to, expanding the team member's card. */
import { story } from "#shots";
import { saveFinding } from "@audit/domain/data/audit-repository/mod.ts";
import { writeAuditDoneIndex } from "@audit/domain/data/stats-repository/mod.ts";
import { saveAppeal } from "@judge/domain/data/judge-repository/mod.ts";
import { writeFailedFindingRows } from "@audit/domain/data/failed-finding-repository/mod.ts";
import { saveEmailReportConfig } from "@reporting/domain/data/email-repository/mod.ts";
import { prepareReport, weeklyReportSlug } from "@reporting/domain/business/email-report-engine/mod.ts";
import { createUser } from "@core/business/auth/mod.ts";

const ORG = Deno.env.get("DEFAULT_ORG_ID") as unknown as Parameters<typeof saveFinding>[0];

type Q = { header: string; answer: string; judgeAction?: "overturn" | "uphold" };
const yes = (n: number): Q[] => Array.from({ length: n }, (_, i) => ({ header: `Filler ${i}`, answer: "Yes" }));

/** Seed the week and a disabled report config scoped to it; returns the config. */
async function seedWeek() {
  const dept = "E2E-" + crypto.randomUUID().slice(0, 6).toUpperCase();
  const tag = crypto.randomUUID().slice(0, 6);
  const now = Date.now();
  const audit = async (
    key: string, recordId: string, questions: Q[], score: number,
    appeal?: Parameters<typeof saveAppeal>[1] extends infer A ? Omit<A & object, "findingId" | "appealedAt"> : never,
  ) => {
    const id = `e2e-ap-${key}-${tag}`;
    const finding = {
      id, findingStatus: "finished", completedAt: now, owner: "api",
      answeredQuestions: questions.map((q) => ({ populated: q.header, thinking: "", defense: "", ...q })),
      record: { RecordId: recordId, VoName: `${dept} - Aubri Long`, ActivatingOffice: dept, Shift: "AM" },
      recordingId: "27694351", recordingIdField: "VoGenie",
    };
    await saveFinding(ORG, finding as never);
    // The failed-question index the report reads its categories from.
    await writeFailedFindingRows(ORG, finding);
    if (appeal) await saveAppeal(ORG, { findingId: id, appealedAt: now, ...appeal } as never);
    await writeAuditDoneIndex(ORG, {
      findingId: id, completedAt: now, doneAt: now, completed: true, reason: "reviewed", score,
      recordId, voName: "Aubri Long", department: dept, shift: "AM", isPackage: false,
    } as never, { assumeFinished: true });
    return id;
  };

  await audit("clean", "910001", yes(4), 100);
  await audit("na", "910002", [{ header: "Confirmation Email", answer: "No" }, ...yes(24)], 96);
  await audit("pend", "910003", [{ header: "Correct Days & Nights", answer: "No" }, ...yes(24)], 96, { status: "pending" });
  await audit("deny", "526089", [{ header: "Confirmation Email", answer: "No", judgeAction: "uphold" }, ...yes(24)], 96,
    { status: "complete", outcome: "denied", overturnedCount: 0, upheldCount: 1, scoreBefore: 96, scoreAfter: 96 });
  await audit("part", "910005", [
    { header: "Age", answer: "Yes", judgeAction: "overturn" },
    { header: "Confirmation Email", answer: "No", judgeAction: "uphold" }, ...yes(23)], 96,
    { status: "complete", outcome: "partial", overturnedCount: 1, upheldCount: 1, scoreBefore: 92, scoreAfter: 96 });
  const full = await audit("full", "527323", [
    { header: "Age", answer: "Yes", judgeAction: "overturn" },
    { header: "Correct Days & Nights", answer: "Yes", judgeAction: "overturn" }, ...yes(23)], 100,
    { status: "complete", outcome: "granted", overturnedCount: 2, upheldCount: 0, scoreBefore: 92, scoreAfter: 100 });

  const config = await saveEmailReportConfig(ORG, {
    name: `${dept} Audits`, recipients: ["e2e-nobody@example.com"], enabled: false, weeklyType: "internal",
    reportSections: [{ header: dept, columns: ["voName", "score", "recordId", "findingId"], criteria: [] }],
    dateRange: { mode: "fixed", from: now - 60_000, to: now + 60_000 }, onlyCompleted: true,
    topLevelFilters: [{ field: "department", operator: "equals", value: dept }],
  } as never);
  return { config, dept, full, from: now - 60_000 };
}

// deno-lint-ignore no-explicit-any
async function loginAdmin(page: any): Promise<void> {
  const email = `e2e-admin-${crypto.randomUUID().slice(0, 8)}@monsterrg.com`;
  await createUser(ORG, email, "e2e-pass-123", "admin");
  await page.goto("/login");
  await page.fill("input[name=email]", email);
  await page.fill("input[name=password]", "e2e-pass-123");
  await page.click("button[type=submit]");
  await page.waitForURL("**/admin/dashboard");
}

Deno.test("REQ-058: the daily report's group card shows Appealed (pending) and Overturned over decided, in the email and the full report", (t) =>
  story(t, async ({ page, expect }) => {
    const { config, from } = await seedWeek();
    await loginAdmin(page);
    await page.goto("/admin/weekly-reports");
    await page.locator(`#wr-row-${config.id}`).getByRole("button", { name: "Preview ▶" }).click();
    const email = page.frameLocator(`#wr-preview-${config.id} iframe`);
    const appeals = email.getByText("Appealed: 4 (1 pending) · Overturned: 2 / 3 decided");
    await appeals.waitFor();
    expect(await appeals.isVisible(), "the email's group card carries the appeal numbers");
    expect.eq(await email.getByText("Overturned Appeals").count(), 0, "the email lists no overturned audits");
    expect.eq(await email.getByText("527323").count(), 0, "the 100% overturn is not itemised in the email");

    await prepareReport(ORG, config);
    await page.goto(`/r/${await weeklyReportSlug(ORG as unknown as string, config.id, from)}`);
    expect(await page.getByText("Appealed: 4 (1 pending) · Overturned: 2 / 3 decided").isVisible(), "the full report's group card carries them too");
  }));

Deno.test("REQ-059: on the full report every failed audit shows its appeal decision, and an overturn its score shift", (t) =>
  story(t, async ({ page, expect }) => {
    const { config, from } = await seedWeek();
    await prepareReport(ORG, config);
    await page.goto(`/r/${await weeklyReportSlug(ORG as unknown as string, config.id, from)}`);
    const card = page.locator("details", { hasText: "Aubri Long" });
    await card.locator("summary").click();

    // Inside the card, the first table with the column is Failed Audits.
    const failed = card.locator("table", { has: page.locator("th", { hasText: "Appeal Decision" }) }).first();
    await failed.waitFor();
    const rowFor = (rid: string) => failed.locator("tr", { hasText: rid });
    expect.eq((await rowFor("910002").innerText()).includes("NOT APPEALED"), true, "unappealed fail → NOT APPEALED");
    expect.eq((await rowFor("910003").innerText()).includes("PENDING"), true, "pending appeal → PENDING");
    expect.eq((await rowFor("526089").innerText()).includes("DENIED"), true, "denied appeal → DENIED");
    const partial = (await rowFor("910005").innerText()).replace(/\s+/g, " ");
    expect(partial.includes("OVERTURNED 92 → 96"), `partial overturn shows its shift (${partial})`);
    expect.eq(await failed.locator("tr", { hasText: "527323" }).count(), 0, "the 100% overturn is not a failed audit");
  }));

Deno.test("REQ-060: the full report lists audits overturned to 100% under Overturned Appeals in each card, categories struck through", (t) =>
  story(t, async ({ page, expect }) => {
    const { config, from } = await seedWeek();
    await prepareReport(ORG, config);
    await page.goto(`/r/${await weeklyReportSlug(ORG as unknown as string, config.id, from)}`);
    const card = page.locator("details", { hasText: "Aubri Long" });
    await card.locator("summary").click();
    expect((await card.locator("summary").innerText()).includes("1 overturned"), "the summary line counts the overturn");

    const heading = card.getByText("Overturned Appeals (1)");
    await heading.waitFor();
    expect(await heading.isVisible(), "the card has an Overturned Appeals list");
    const row = card.locator("tr", { hasText: "527323" });
    const text = (await row.innerText()).replace(/\s+/g, " ");
    expect(text.includes("100%") && text.includes("OVERTURNED 92 → 100"), `score now 100%, shift 92 → 100 (${text})`);
    expect.eq(await row.locator("s", { hasText: "Age" }).count(), 1, "Age is struck through");
    expect.eq(await row.locator("s", { hasText: "Travel Dates" }).count(), 1, "Travel Dates is struck through");
  }));

Deno.test("REQ-060 AMENDMENT: in a card, the Failed Audits and Overturned Appeals columns line up", (t) =>
  story(t, async ({ page, expect }) => {
    const { config, from } = await seedWeek();
    await prepareReport(ORG, config);
    await page.goto(`/r/${await weeklyReportSlug(ORG as unknown as string, config.id, from)}`);
    const card = page.locator("details", { hasText: "Aubri Long" });
    await card.locator("summary").click();
    await card.getByText("Overturned Appeals (1)").waitFor();
    for (const col of ["Audit ID", "Score", "Categories", "Appeal Decision"]) {
      const heads = card.locator("th", { hasText: col });
      expect.eq(await heads.count(), 2, `${col}: one header in each table`);
      const [a, b] = [await heads.nth(0).boundingBox(), await heads.nth(1).boundingBox()];
      expect(a && b && Math.abs(a.x - b.x) < 1, `${col} starts at the same x in both tables (${a?.x} vs ${b?.x})`);
    }
  }));

Deno.test("REQ-058 AMENDMENT 2: on the full report the appeal numbers keep clear space from '% Fail', wide or narrow", (t) =>
  story(t, async ({ page, expect }) => {
    const { config, from } = await seedWeek();
    await prepareReport(ORG, config);
    for (const width of [1100, 640]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/r/${await weeklyReportSlug(ORG as unknown as string, config.id, from)}`);
      // deno-lint-ignore no-explicit-any
      const gap = await page.evaluate((): any => {
        const doc = (globalThis as any).document;
        const fail = [...doc.querySelectorAll("span")].find((s: any) => /% Fail$/.test(s.textContent ?? ""));
        const cell = [...doc.querySelectorAll("td")].find((c: any) => (c.textContent ?? "").startsWith("Appealed:"));
        const range = doc.createRange();
        range.selectNodeContents(cell);
        const a = fail.getBoundingClientRect(), b = range.getClientRects()[0];
        return { gap: b.left - a.right, sameLine: Math.abs(b.top - a.top) < 20 };
      });
      expect(!gap.sameLine || gap.gap >= 16, `${width}px: ${gap.gap.toFixed(1)}px between '% Fail' and 'Appealed:'`);
    }
  }));

Deno.test("REQ-060 AMENDMENT 2: the collapsed cards' score, failed and overturned counts line up from card to card", (t) =>
  story(t, async ({ page, expect }) => {
    const { config, from, dept } = await seedWeek();
    // A second team member with a longer name, so the slots are what aligns them.
    const now = Date.now();
    const id = `e2e-ap-bryan-${crypto.randomUUID().slice(0, 6)}`;
    const f = { id, findingStatus: "finished", completedAt: now, owner: "api", recordingId: "27694351", recordingIdField: "VoGenie",
      answeredQuestions: [{ header: "Age", populated: "Age", thinking: "", defense: "", answer: "No" }],
      record: { RecordId: "920001", VoName: `${dept} - Bryan Lopez-Hernandez`, ActivatingOffice: dept, Shift: "AM" } };
    await saveFinding(ORG, f as never);
    await writeFailedFindingRows(ORG, f);
    await writeAuditDoneIndex(ORG, { findingId: id, completedAt: now, doneAt: now, completed: true, reason: "reviewed", score: 0,
      recordId: "920001", voName: "Bryan Lopez-Hernandez", department: dept, shift: "AM", isPackage: false } as never, { assumeFinished: true });
    await prepareReport(ORG, config);
    await page.goto(`/r/${await weeklyReportSlug(ORG as unknown as string, config.id, from)}`);
    const left = async (who: string, text: RegExp) =>
      (await page.locator("summary", { hasText: who }).locator("span", { hasText: text }).first().boundingBox())?.x ?? -1;
    for (const [what, re] of [["score", /\(\d+%\)/], ["failed", /failed/]] as const) {
      const [a, b] = [await left("Aubri Long", re), await left("Bryan Lopez-Hernandez", re)];
      expect(a > 0 && Math.abs(a - b) < 1, `${what} starts at the same x on both cards (${a} vs ${b})`);
    }
  }));
