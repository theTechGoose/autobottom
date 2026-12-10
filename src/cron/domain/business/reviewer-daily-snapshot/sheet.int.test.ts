/** REQ-070 (int): the hourly tick posts the frozen snapshot to the
 *  `audits_completed` tab — once, retried for the rest of the day, given up
 *  after that — against the Firestore emulator and the Google Sheets fake. */
import { assertEquals } from "#assert";
import { runReviewerSnapshotTick } from "./sheet.ts";
import { etDayWindow } from "./rows.ts";
import { setStored } from "@core/data/firestore/mod.ts";
import { createUser } from "@core/business/auth/mod.ts";
import type { OrgId } from "@core/data/deno-kv/mod.ts";

const kvOpts = { sanitizeResources: false, sanitizeOps: false };
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = "2026-12-08";
// 2026-12-09 00:00:05 EST — the midnight tick.
const MIDNIGHT = Date.parse("2026-12-09T05:00:05Z");
const SHEETS_DIR = new URL("../../../../../fixtures/json/emulator/sheets/", import.meta.url).pathname;

function newOrg(): OrgId {
  return ("test-req070-" + crypto.randomUUID().slice(0, 8)) as unknown as OrgId;
}

/** A fresh spreadsheet in the Sheets fake, wired to the reviewer sheet env. */
async function newSheet(header = true): Promise<string> {
  const id = "req070-" + crypto.randomUUID().slice(0, 8);
  await Deno.mkdir(SHEETS_DIR, { recursive: true });
  await Deno.writeTextFile(`${SHEETS_DIR}${id}.json`, JSON.stringify(header ? [["Date", "Team Member", "Count", "Average Time"]] : []));
  Deno.env.set("SHEETS_SA_S3_KEY", "credentials/firebase-sa.json");
  Deno.env.set("AUDITS_COMPLETED_SHEET_ID", id);
  return id;
}

async function sheet(id: string): Promise<unknown[][]> {
  return JSON.parse(await Deno.readTextFile(`${SHEETS_DIR}${id}.json`));
}

async function dropSheet(id: string): Promise<void> {
  await Deno.remove(`${SHEETS_DIR}${id}.json`).catch(() => {});
}

async function seed(org: OrgId): Promise<void> {
  await createUser(org, "rev1@x.com", "pw", "reviewer");
  await createUser(org, "rev2@x.com", "pw", "reviewer");
  const w = etDayWindow(DAY);
  const nine = w.from + 9 * HOUR;
  const rows: [string, number, string][] = [
    ["a1", nine, "rev1@x.com"], ["a2", nine + 60_000, "rev1@x.com"], ["a3", nine + 180_000, "rev1@x.com"],
    ["b1", nine, "rev2@x.com"],
  ];
  for (const [fid, completedAt, reviewedBy] of rows) {
    await setStored("audit-done-idx", org, [String(completedAt).padStart(15, "0"), fid], {
      findingId: fid, completedAt, completed: true, score: 100, recordId: "r-" + fid, reviewedBy,
    });
  }
}

const HEADER = ["Date", "Team Member", "Count", "Average Time"];
const DAY_ROWS = [
  [DAY, "rev1@x.com", 3, "1:30"],
  [DAY, "rev2@x.com", 1, ""],
];

Deno.test({ name: "REQ-070: the midnight tick appends yesterday's rows to audits_completed", ...kvOpts, fn: async () => {
  const org = newOrg();
  await seed(org);
  const id = await newSheet();
  try {
    const r = await runReviewerSnapshotTick(org, MIDNIGHT);
    assertEquals(r.post.status, "posted");
    assertEquals(r.post.appended, 2);
    assertEquals(await sheet(id), [HEADER, ...DAY_ROWS]);
  } finally {
    await dropSheet(id);
  }
}});

Deno.test({ name: "REQ-070: later ticks the same day never post the day twice", ...kvOpts, fn: async () => {
  const org = newOrg();
  await seed(org);
  const id = await newSheet();
  try {
    await runReviewerSnapshotTick(org, MIDNIGHT);
    const again = await runReviewerSnapshotTick(org, MIDNIGHT + HOUR);
    assertEquals(again.post.status, "already-posted");
    assertEquals(await sheet(id), [HEADER, ...DAY_ROWS]);
  } finally {
    await dropSheet(id);
  }
}});

Deno.test({ name: "REQ-070: rows already on the sheet are not appended again", ...kvOpts, fn: async () => {
  const org = newOrg();
  await seed(org);
  const id = await newSheet();
  try {
    // rev1's row is already there (e.g. typed by hand, or a post whose marker was lost).
    await Deno.writeTextFile(`${SHEETS_DIR}${id}.json`, JSON.stringify([HEADER, ["12/8/2026", "rev1@x.com", "3", "1:30"]]));
    const r = await runReviewerSnapshotTick(org, MIDNIGHT);
    assertEquals(r.post.status, "posted");
    assertEquals(r.post.appended, 1);
    assertEquals(r.post.duplicates, 1);
    assertEquals((await sheet(id)).slice(2), [DAY_ROWS[1]]);
  } finally {
    await dropSheet(id);
  }
}});

Deno.test({ name: "REQ-070: a failed post is retried on the next hourly tick, from the saved snapshot", ...kvOpts, fn: async () => {
  const org = newOrg();
  await seed(org);
  const id = await newSheet();
  try {
    Deno.env.delete("AUDITS_COMPLETED_SHEET_ID"); // midnight: the sheet can't be reached
    const first = await runReviewerSnapshotTick(org, MIDNIGHT);
    assertEquals(first.post.status, "failed");
    assertEquals(await sheet(id), [HEADER]);

    // A late audit lands in the day — the retry must still post the frozen numbers.
    const w = etDayWindow(DAY);
    await setStored("audit-done-idx", org, [String(w.from + 10 * HOUR).padStart(15, "0"), "late"], {
      findingId: "late", completedAt: w.from + 10 * HOUR, completed: true, score: 100, recordId: "r-late", reviewedBy: "rev2@x.com",
    });
    Deno.env.set("AUDITS_COMPLETED_SHEET_ID", id);
    const retry = await runReviewerSnapshotTick(org, MIDNIGHT + HOUR);
    assertEquals(retry.post.status, "posted");
    assertEquals(await sheet(id), [HEADER, ...DAY_ROWS]);
  } finally {
    await dropSheet(id);
  }
}});

Deno.test({ name: "REQ-070: a day still unposted after 24 hours is given up, logged, and not retried", ...kvOpts, fn: async () => {
  const org = newOrg();
  await seed(org);
  const id = await newSheet();
  try {
    Deno.env.delete("AUDITS_COMPLETED_SHEET_ID");
    await runReviewerSnapshotTick(org, MIDNIGHT);
    await runReviewerSnapshotTick(org, MIDNIGHT + 23 * HOUR);

    // Next midnight: Dec 8 is out of its 24h window. The sheet works again,
    // but only Dec 9 (empty) is posted; Dec 8 is reported once as given up.
    Deno.env.set("AUDITS_COMPLETED_SHEET_ID", id);
    const next = await runReviewerSnapshotTick(org, MIDNIGHT + 24 * HOUR);
    assertEquals(next.gaveUp, DAY);
    assertEquals(next.post.status, "posted");
    assertEquals(await sheet(id), [HEADER]);
    const later = await runReviewerSnapshotTick(org, MIDNIGHT + 25 * HOUR);
    assertEquals(later.gaveUp, undefined);
  } finally {
    await dropSheet(id);
  }
}});
