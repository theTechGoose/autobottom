/** Overturn Review (REQ-047..051): an appeal a judge overturned anything on
 *  waits on /judge/overturn-review for the team's call. A story seeds a
 *  reviewed, appealed audit into the emulator project `serve` reads, has the
 *  judge decide it through the real decision path, then drives the page as a
 *  judge (or admin, for the off switch). */
import { story } from "#shots";
import { createUser } from "@core/business/auth/mod.ts";
import { getFinding, saveFinding, saveTranscript } from "@audit/domain/data/audit-repository/mod.ts";
import { getAppeal, recordJudgeDecision, saveAppeal } from "@judge/domain/data/judge-repository/mod.ts";
import { getStored, setStored } from "@core/data/firestore/mod.ts";
import { setOverturnReviewEnabled } from "@judge/domain/business/overturn-review/mod.ts";
import { S3Ref } from "@core/data/s3/mod.ts";

const ORG = Deno.env.get("DEFAULT_ORG_ID") as unknown as Parameters<typeof saveFinding>[0];
const PASS = "e2e-pass-123";
const tag = () => crypto.randomUUID().slice(0, 6);

/** A reviewed audit with two failed questions, appealed on both, then judged —
 *  by default the judge overturns Q0 and upholds Q1 (a mixed appeal). */
async function judgedAppeal(judge: string, calls: Array<"overturn" | "uphold"> = ["overturn", "uphold"]): Promise<string> {
  const id = `e2e-ovr-${tag()}`;
  await saveFinding(ORG, {
    id,
    findingStatus: "finished",
    owner: "e2e-tm@monsterrg.com",
    appealComment: "Guest confirmed ownership at 2:10",
    answeredQuestions: [
      { header: "TimeShare Owner", populated: "Does the guest own a timeshare?", thinking: "No mention", defense: "", answer: "No" },
      { header: "Correct Dates", populated: "Dates confirmed?", thinking: "Wrong date read", defense: "", answer: "No" },
      { header: "Correct Location", populated: "Location stated?", thinking: "Stated", defense: "", answer: "Yes" },
    ],
    completedAt: Date.now() - 60_000,
    record: { RecordId: "900300", VoName: "DS MB - Demo Agent" },
    recordingId: "27694351",
    genieIds: ["27694351"],
    recordingIdField: "VoGenie",
  } as unknown as Parameters<typeof saveFinding>[1]);
  const said = "[AGENT]: Do you own a timeshare?\n[CUSTOMER]: Yes, we do.";
  await saveTranscript(ORG, id, said, said);
  await saveAppeal(ORG, { findingId: id, appealedAt: Date.now() - 30_000, status: "pending", auditor: "e2e-tm@monsterrg.com", appealedQuestions: ["0", "1"] });
  for (const i of [0, 1]) {
    await setStored("review-decided", ORG, [id, i], {
      findingId: id, questionIndex: i, header: i ? "Correct Dates" : "TimeShare Owner", answer: "No", thinking: "", defense: "",
      decision: "confirm", reviewer: `e2e-reviewer${i}@monsterrg.com`, decidedAt: Date.now() - 50_000,
    });
    await setStored("judge-pending", ORG, [id, i], {
      findingId: id, questionIndex: i, header: i ? "Correct Dates" : "TimeShare Owner", populated: "", thinking: "", defense: "", answer: "No",
    });
  }
  await setStored("judge-audit-pending", ORG, [id], 2);
  for (const [i, c] of calls.entries()) {
    await recordJudgeDecision(ORG, id, i, c, judge, c === "overturn" ? "error" : "Dates were wrong on the call");
  }
  for (let i = 0; i < 100 && !(await getStored("overturn-review", ORG, id)); i++) await new Promise((r) => setTimeout(r, 100));
  return id;
}

async function login(role: "judge" | "admin"): Promise<string> {
  const email = `e2e-${role}-${tag()}@monsterrg.com`;
  await createUser(ORG, email, PASS, role);
  return email;
}

// deno-lint-ignore no-explicit-any
async function signIn(page: any, email: string, landing: string): Promise<void> {
  await page.goto("/login");
  await page.fill("input[name=email]", email);
  await page.fill("input[name=password]", PASS);
  await page.click("button[type=submit]");
  await page.waitForURL(`**${landing}`);
}

Deno.test("REQ-047: a judge's overturn lands the whole appeal in Overturn Review instead of closing it", (t) =>
  story(t, async ({ page, expect }) => {
    const judge = await login("judge");
    const id = await judgedAppeal(judge);

    expect.eq((await getAppeal(ORG, id))?.status, "pending", "the appeal is not final");
    const answers = ((await getFinding(ORG, id))?.answeredQuestions as Array<Record<string, unknown>>).map((q) => q.answer);
    expect.eq(JSON.stringify(answers), JSON.stringify(["No", "No", "Yes"]), "the score has not moved");

    await signIn(page, judge, "/judge");
    await page.goto("/judge/dashboard");
    await page.getByRole("link", { name: "Overturn Review" }).first().click();
    await page.waitForURL("**/judge/overturn-review");
    await page.goto(`/judge/overturn-review?findingId=${id}`);
    const pills = page.locator("#ovr-panel .failed-q-pill");
    expect(await pills.nth(0).getByText("Overturned").isVisible(), "the overturn is held");
    expect(await pills.nth(1).getByText("Upheld").isVisible(), "and the upheld question rides along with it");
  }));

Deno.test("REQ-048: the Overturn Review page shows the reviewer who failed it, the judge who passed it, and the transcript", (t) =>
  story(t, async ({ page, expect }) => {
    const judge = await login("judge");
    const id = await judgedAppeal(judge);
    await signIn(page, judge, "/judge");
    await page.goto(`/judge/overturn-review?findingId=${id}`);

    const panel = page.locator("#ovr-panel");
    await panel.waitFor();
    expect(await panel.locator(".verdict-meta-chip", { hasText: "e2e-reviewer0@monsterrg.com" }).isVisible(), "the reviewer who confirmed the fail");
    expect(await panel.locator(".verdict-meta-chip", { hasText: judge }).isVisible(), "the judge who overturned it");
    expect(await page.getByText("Guest confirmed ownership at 2:10").isVisible(), "the auditor's appeal comment");
    expect(await page.locator(".queue-right").getByText("we do").isVisible(), "the transcript beside it, like the reviewer queue");
  }));

Deno.test("REQ-048 AMENDMENT: overturned questions sit at the top, and the judge's reason is not shown", (t) =>
  story(t, async ({ page, expect }) => {
    const judge = await login("judge");
    const id = await judgedAppeal(judge, ["uphold", "overturn"]);
    await signIn(page, judge, "/judge");
    await page.goto(`/judge/overturn-review?findingId=${id}`);

    const names = await page.locator("#ovr-panel .failed-q-pill .failed-q-name").allInnerTexts();
    expect.eq(names[0], "Correct Dates", "the overturned question is first even though it is Q2");
    expect.eq(await page.getByText("Bot error").count(), 0, "no judge reason anywhere");
    expect(await page.locator(".verdict-question-header").getByText("Correct Dates").isVisible(), "and it is the question shown");

    await page.locator("#ovr-panel .failed-q-pill").nth(1).locator("button").click();
    await page.locator(".verdict-question-header", { hasText: "TimeShare Owner" }).waitFor();
    expect(await page.locator("#ovr-panel .verdict-footer").getByText("Upheld by the judge").isVisible(), "picking the upheld question shows it, with no call to make");
  }));

Deno.test("REQ-049: a judge reverses an overturn only with a note; the last call makes the appeal final", (t) =>
  story(t, async ({ page, expect }) => {
    const judge = await login("judge");
    const id = await judgedAppeal(judge);
    const team = await login("judge");
    await signIn(page, team, "/judge");
    await page.goto(`/judge/overturn-review?findingId=${id}`);

    const footer = page.locator("#ovr-panel .verdict-footer");
    expect.eq(await footer.locator("button").count(), 2, "two options only");
    expect(await footer.getByRole("button", { name: "Keep Overturn" }).isVisible(), "Keep Overturn");
    await footer.getByRole("button", { name: "Reverse Overturn" }).click();

    const modal = page.locator(".ovr-reverse-modal");
    await modal.waitFor();
    expect(await modal.getByRole("button", { name: "Submit & Reverse" }).isDisabled(), "no comment, no reversal");
    expect.eq((await getAppeal(ORG, id))?.status, "pending", "nothing was decided");

    await modal.locator("textarea").fill("Guest only said they were thinking about one");
    await modal.getByRole("button", { name: "Submit & Reverse" }).click();
    await page.locator("#ovr-toast .toast").getByText(`Appeal ${id} is final`).waitFor();
    expect.eq(await page.locator("#ovr-panel").getByText(`Appeal ${id} is final`).count(), 0, "the confirmation is a toast, not in the info panel");

    const appeal = await getAppeal(ORG, id);
    expect.eq(appeal?.status, "complete", "the appeal closed");
    expect.eq(appeal?.overturnedCount, 0, "the reversed overturn counts as upheld");
    const decided = await getStored<Record<string, unknown>>("judge-decided", ORG, id, 0);
    expect.eq(decided?.reason, "Guest only said they were thinking about one", "the comment is the uphold reason the email shows");
  }));

Deno.test("REQ-049 AMENDMENT: Keep Overturn makes the overturn final", (t) =>
  story(t, async ({ page, expect }) => {
    const judge = await login("judge");
    const id = await judgedAppeal(judge);
    await signIn(page, judge, "/judge");
    await page.goto(`/judge/overturn-review?findingId=${id}`);

    await page.locator("#ovr-panel .verdict-footer").getByRole("button", { name: "Keep Overturn" }).click();
    const toast = page.locator("#ovr-toast .toast");
    await toast.getByText(`Appeal ${id} is final`).waitFor();
    await toast.hover(); // a frame with the toast on screen
    const box = await toast.boundingBox();
    const vp = page.viewportSize();
    expect(!!box && !!vp && box.x + box.width > vp.width * 0.75 && box.y + box.height > vp.height * 0.75, "the confirmation pops up in the bottom-right corner");
    expect.eq(await page.locator("#ovr-panel").getByText(`Appeal ${id} is final`).count(), 0, "the confirmation is a toast, not in the info panel");
    expect.eq((await getAppeal(ORG, id))?.overturnedCount, 1, "the overturn stands");
  }));

Deno.test("REQ-051 AMENDMENT: the on/off switch lives in Data Maintenance, not on the queue", (t) =>
  story(t, async ({ page, expect }) => {
    const admin = await login("admin");
    await signIn(page, admin, "/admin/dashboard");
    try {
      await page.goto("/judge/overturn-review");
      expect.eq(await page.locator(".ovr-toggle").count(), 0, "no switch on the queue page");

      await page.goto("/admin/dashboard");
      await page.locator(".sb-link[data-modal=maintenance-modal]").click();
      await page.locator("#maint-shell").getByRole("button", { name: "Overturn Review" }).click();
      const sw = page.locator("#ovr-switch");
      await sw.getByRole("button", { name: "Turn off" }).click();
      await sw.getByText("Off — overturns close and email right away").waitFor();
      expect(true, "switched off");

      const judge = await login("judge");
      const id = `e2e-ovr-off-${tag()}`;
      await saveFinding(ORG, {
        id, findingStatus: "finished", owner: "e2e-tm@monsterrg.com", completedAt: Date.now(),
        answeredQuestions: [{ header: "TimeShare Owner", answer: "No" }], record: { RecordId: "900301" },
      } as unknown as Parameters<typeof saveFinding>[1]);
      await saveAppeal(ORG, { findingId: id, appealedAt: Date.now(), status: "pending", auditor: "e2e-tm@monsterrg.com", appealedQuestions: ["0"] });
      await setStored("judge-audit-pending", ORG, [id], 1);
      await recordJudgeDecision(ORG, id, 0, "overturn", judge, "error");
      for (let i = 0; i < 100 && (await getAppeal(ORG, id))?.status !== "complete"; i++) await new Promise((r) => setTimeout(r, 100));
      expect.eq((await getAppeal(ORG, id))?.status, "complete", "with the queue off the overturn is final at once");

      await sw.getByRole("button", { name: "Turn on" }).click();
      await sw.getByText("On — overturned appeals wait for the team").waitFor();
      expect(true, "switched back on");
    } finally {
      await setOverturnReviewEnabled(ORG, true);
    }
  }));

/** A 3-second 440 Hz mono WAV — a real clip for the player to decode, draw and play. */
function toneWav(seconds = 3, rate = 8000): Uint8Array {
  const n = seconds * rate;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), true);
  return new Uint8Array(buf);
}

/** Puts a recording in the emulator's S3 and points the finding at it, so the
 *  real /audit/recording endpoint serves it. */
async function withRecording(id: string): Promise<void> {
  const key = `e2e/recordings/${id}.wav`;
  await new S3Ref(Deno.env.get("S3_BUCKET")!, key).save(toneWav());
  const f = await getFinding(ORG, id);
  await saveFinding(ORG, { ...f, recordingPath: key } as unknown as Parameters<typeof saveFinding>[1]);
}

Deno.test("REQ-052: the Overturn Review queue has the same audio player as every other queue, playing the appeal on screen", (t) =>
  story(t, async ({ page, expect }) => {
    const judge = await login("judge");
    const id = await judgedAppeal(judge);
    await withRecording(id);
    await signIn(page, judge, "/judge");
    await page.goto(`/judge/overturn-review?findingId=${id}`);

    const bar = page.locator(".bottom-bar");
    await bar.waitFor();
    expect(await bar.locator(".bb-waveform").isVisible(), "the queue's waveform scrubber");
    expect(await bar.getByRole("button", { name: "⏮ 5s" }).isVisible(), "the back-5s button");
    expect(await bar.getByRole("button", { name: "5s ⏭" }).isVisible(), "the forward-5s button");
    const src = await page.locator(".bottom-bar audio").getAttribute("src");
    expect.eq(src, `/audit/recording?id=${encodeURIComponent(id)}&idx=0`, "it loads the recording of the appeal on screen");

    await bar.locator(".bb-play").click();
    await page.waitForFunction(`(() => { const a = document.querySelector(".bottom-bar audio"); return !!a && !a.paused && a.currentTime > 0; })()`);
    expect(true, "Play plays it");

    await page.keyboard.press("p");
    await page.waitForFunction(`document.querySelector(".bottom-bar audio")?.paused === true`);
    expect(true, "the queue's P hotkey pauses it");
    await page.keyboard.press("ArrowUp");
    await bar.locator(".bb-speed").getByText("1.5×").waitFor();
    expect(true, "the queue's ↑ hotkey speeds it up");
    await bar.locator(".bb-time").hover(); // a frame: paused partway through, at 1.5×
  }));

Deno.test("REQ-052: when the queue moves to the next appeal, the player loads that appeal's recording", (t) =>
  story(t, async ({ page, expect }) => {
    const judge = await login("judge");
    await withRecording(await judgedAppeal(judge)); // another appeal waiting, for the queue to move on to
    const id = await judgedAppeal(judge);
    await withRecording(id);
    await signIn(page, judge, "/judge");
    await page.goto(`/judge/overturn-review?findingId=${id}`);
    await page.locator(".bottom-bar").waitFor();
    expect.eq(await page.locator(".bottom-bar audio").getAttribute("src"), `/audit/recording?id=${encodeURIComponent(id)}&idx=0`, "first appeal's recording");

    await page.locator("#ovr-panel .verdict-footer").getByRole("button", { name: "Keep Overturn" }).click();
    await page.locator("#ovr-toast .toast").getByText(`Appeal ${id} is final`).waitFor();
    const next = await page.locator("#hx-findingId").inputValue();
    expect(next !== id, "the queue moved on to another appeal");
    const want = `/audit/recording?id=${encodeURIComponent(next)}&idx=0`;
    await page.waitForFunction(`document.querySelector(".bottom-bar audio")?.getAttribute("src") === ${JSON.stringify(want)}`);
    expect(true, "the player switched to the next appeal's recording");
    await page.locator(".bottom-bar .bb-play").hover(); // a frame: the next appeal, its recording loaded
  }));

// ── REQ-062: a hold never outlives its overturn ─────────────────────────────

/** The page asked for `id` shows something else: either "All caught up", or a
 *  different appeal that has an overturn to decide. Ends on a frame of it. */
// deno-lint-ignore no-explicit-any
async function showsInsteadOf(page: any, expect: any, id: string): Promise<void> {
  const panel = page.locator("#ovr-panel");
  await panel.waitFor();
  if (await panel.locator(".verdict-caught-up").count()) {
    expect(await panel.getByText("All caught up").isVisible(), `instead of ${id}: All caught up`);
    await panel.locator(".verdict-caught-up h2").hover();
    return;
  }
  const chip = panel.locator(".verdict-meta-chip", { hasText: "Audit" });
  const shown = (await chip.locator("strong").innerText()).trim();
  expect(shown !== id, `instead of ${id}, the page shows a different appeal (${shown})`);
  expect(await panel.locator(".verdict-footer").getByRole("button", { name: "Keep Overturn" }).isVisible(), "one that has an overturn to decide");
  await chip.hover(); // a frame: the appeal on screen, not the upheld one
}

/** Something on the judge queue, so /judge shows an item and its Back key works. */
async function fillerJudgeItem(): Promise<void> {
  const id = `e2e-ovr-fill-${tag()}`;
  await saveFinding(ORG, {
    id, findingStatus: "finished", owner: "e2e-tm@monsterrg.com", completedAt: Date.now(),
    answeredQuestions: [{ header: "Correct Location", populated: "Location stated?", thinking: "", defense: "", answer: "No" }],
    record: { RecordId: "900302" },
  } as unknown as Parameters<typeof saveFinding>[1]);
  await saveAppeal(ORG, { findingId: id, appealedAt: Date.now(), status: "pending", auditor: "e2e-tm@monsterrg.com", appealedQuestions: ["0"] });
  await setStored("judge-pending", ORG, [id, 0], {
    findingId: id, questionIndex: 0, header: "Correct Location", populated: "", thinking: "", defense: "", answer: "No",
  });
  await setStored("judge-audit-pending", ORG, [id], 1);
}

Deno.test("REQ-062: an appeal the judge went Back on and upheld is not in Overturn Review", (t) =>
  story(t, async ({ page, expect }) => {
    const judge = await login("judge");
    const id = await judgedAppeal(judge, ["uphold", "overturn"]); // the overturn is the judge's last call
    expect(!!(await getStored("overturn-review", ORG, id)), "held after the overturn");
    await fillerJudgeItem();

    await signIn(page, judge, "/judge");
    await page.locator("#hx-findingId").waitFor({ state: "attached" });
    await page.keyboard.press("b");
    for (let i = 0; i < 100 && (await getStored("overturn-review", ORG, id)); i++) await new Promise((r) => setTimeout(r, 100));
    expect.eq(await getStored("overturn-review", ORG, id), null, "Back takes the appeal out of Overturn Review");
    expect.eq((await getAppeal(ORG, id))?.status, "pending", "it is open for the judge again");

    await recordJudgeDecision(ORG, id, 1, "uphold", judge, "Dates were wrong on the call");
    for (let i = 0; i < 100 && (await getAppeal(ORG, id))?.status !== "complete"; i++) await new Promise((r) => setTimeout(r, 100));
    expect.eq((await getAppeal(ORG, id))?.status, "complete", "upheld, the appeal closes");

    await page.goto(`/judge/overturn-review?findingId=${id}`);
    await page.locator("#ovr-panel").waitFor();
    expect.eq(await page.getByText(id).count(), 0, "the upheld appeal is nowhere on the Overturn Review page");
    expect.eq(await page.getByText("nothing to decide here").count(), 0, "no item with nothing to decide");
    await showsInsteadOf(page, expect, id);
  }));

Deno.test("REQ-062: a leftover held row with no overturn never shows on the page", (t) =>
  story(t, async ({ page, expect }) => {
    const judge = await login("judge");
    const id = await judgedAppeal(judge, ["uphold", "uphold"]);
    for (let i = 0; i < 100 && (await getAppeal(ORG, id))?.status !== "complete"; i++) await new Promise((r) => setTimeout(r, 100));
    // The prod leftover: a closed, all-uphold appeal still carrying a held row.
    await setStored("overturn-review", ORG, [id], { findingId: id, judge, heldAt: 1, verdicts: {} });
    await saveAppeal(ORG, { ...(await getAppeal(ORG, id))!, overturnReviewHeldAt: 1 });

    await signIn(page, judge, "/judge");
    await page.goto(`/judge/overturn-review?findingId=${id}`);
    await page.locator("#ovr-panel").waitFor();
    expect.eq(await page.getByText(id).count(), 0, "the leftover is not shown, even asked for by id and oldest in the queue");
    expect.eq(await page.getByText("nothing to decide here").count(), 0, "no item with nothing to decide");
    expect.eq(await getStored("overturn-review", ORG, id), null, "and the leftover row is cleared");
    await showsInsteadOf(page, expect, id);
  }));
