/** Tests for email-report-engine business logic. */
import { assert, assertEquals } from "#assert";
import {
  buildCsv,
  dedupeByRecordKeepNewest,
  findingUrl,
  recordUrl,
  weeklyReportSlug,
  resolveDateRange,
  weeklySubjectRange,
  sortRowsFailsFirst,
  weeklyHeadline,
  renderSections,
  queryReportData,
  isReportExcluded,
  _resetManagerRoutingCachesForTests,
} from "./mod.ts";
import type { ReportRow } from "./mod.ts";
import type { SectionResult } from "./mod.ts";
import { writeAuditDoneIndex, markFindingHidden, _resetQueryAuditDoneIndexCacheForTests } from "@audit/domain/data/stats-repository/mod.ts";
import { saveFinding } from "@audit/domain/data/audit-repository/mod.ts";
import { saveOfficeBypassConfig } from "@admin/domain/data/admin-repository/mod.ts";
import { populateJudgeQueue, saveAppeal } from "@judge/domain/data/judge-repository/mod.ts";
import { resetFirestoreCredentials } from "@core/data/firestore/mod.ts";
import type { AuditDoneIndexEntry } from "@core/dto/types.ts";

function idxEntry(findingId: string, recordId: string, completedAt: number, score: number): AuditDoneIndexEntry {
  return { findingId, recordId, completedAt, score, completed: true };
}

Deno.test("dedupeByRecordKeepNewest — re-audit: keeps the newest finding per record, drops the nullified one", () => {
  const out = dedupeByRecordKeepNewest([
    idxEntry("old0pct", "485896", 1000, 0),   // the nullified 0% (older)
    idxEntry("new96pct", "485896", 2000, 96),  // the re-audit (newer)
  ]);
  assertEquals(out.length, 1);
  assertEquals(out[0].findingId, "new96pct");
  assertEquals(out[0].score, 96);
});

Deno.test("dedupeByRecordKeepNewest — distinct records all survive", () => {
  const out = dedupeByRecordKeepNewest([
    idxEntry("a", "485800", 1000, 100),
    idxEntry("b", "485801", 1000, 84),
    idxEntry("c", "485802", 1000, 72),
  ]);
  assertEquals(out.length, 3);
});

Deno.test("dedupeByRecordKeepNewest — blank/placeholder recordIds are NOT collapsed", () => {
  const out = dedupeByRecordKeepNewest([
    idxEntry("x", "", 1000, 0),
    idxEntry("y", "00000000", 1000, 0),
    idxEntry("z", "   ", 1000, 0),
  ]);
  assertEquals(out.length, 3); // none share a real recordId, so none are dropped
});

Deno.test("dedupeByRecordKeepNewest — newest wins regardless of input order", () => {
  const out = dedupeByRecordKeepNewest([
    idxEntry("new", "R1", 5000, 96),
    idxEntry("old", "R1", 1000, 0),
  ]);
  assertEquals(out.length, 1);
  assertEquals(out[0].findingId, "new");
});

Deno.test("dedupeByRecordKeepNewest — equal completedAt: deterministic tiebreak by findingId (greater wins), order-independent", () => {
  // Same record, identical completedAt — the survivor must NOT depend on input
  // order. Tiebreak keeps the lexicographically greater findingId ("zzz").
  const forward = dedupeByRecordKeepNewest([
    idxEntry("aaa", "R1", 1000, 50),
    idxEntry("zzz", "R1", 1000, 90),
  ]);
  const reversed = dedupeByRecordKeepNewest([
    idxEntry("zzz", "R1", 1000, 90),
    idxEntry("aaa", "R1", 1000, 50),
  ]);
  assertEquals(forward.length, 1);
  assertEquals(reversed.length, 1);
  assertEquals(forward[0].findingId, "zzz");
  assertEquals(reversed[0].findingId, "zzz"); // same winner either way → deterministic
});

Deno.test("dedupeByRecordKeepNewest — undefined completedAt loses to a real one; two undefined fall back to findingId", () => {
  // `?? 0`: an entry with a missing completedAt is treated as oldest, so a real
  // timestamp always supersedes it.
  const out = dedupeByRecordKeepNewest([
    { findingId: "noTs", recordId: "R1", score: 0, completed: true } as AuditDoneIndexEntry,
    idxEntry("hasTs", "R1", 10, 80),
  ]);
  assertEquals(out.length, 1);
  assertEquals(out[0].findingId, "hasTs");

  // Both missing completedAt → 0 === 0 tie → findingId tiebreak ("b" > "a").
  const bothMissing = dedupeByRecordKeepNewest([
    { findingId: "a", recordId: "R2", score: 0, completed: true } as AuditDoneIndexEntry,
    { findingId: "b", recordId: "R2", score: 0, completed: true } as AuditDoneIndexEntry,
  ]);
  assertEquals(bothMissing.length, 1);
  assertEquals(bothMissing[0].findingId, "b");
});

Deno.test("dedupeByRecordKeepNewest — preserves input order (drops superseded rows in place, no reshuffle)", () => {
  // Index order is by completedAt; dedup must keep that order, not hoist the
  // blank-record rows to the front. Winners stay at their own positions.
  const out = dedupeByRecordKeepNewest([
    idxEntry("blank1", "", 1000, 0),
    idxEntry("rOld", "R1", 2000, 40),   // superseded → dropped
    idxEntry("blank2", "", 3000, 0),
    idxEntry("rNew", "R1", 4000, 95),   // winner → stays in place
  ]);
  assertEquals(out.map((e) => e.findingId), ["blank1", "blank2", "rNew"]);
});

Deno.test("email-report-engine — placeholder test", () => {
  assert(true, "email-report-engine test placeholder");
});

const COLS = ["finalizedAt", "voName", "department", "score", "recordId", "findingId"] as const;
function section(header: string, n: number): SectionResult {
  const rows = [];
  for (let i = 0; i < n; i++) {
    rows.push({
      finalizedAt: 1782000000000 + i * 60000,
      voName: "Marlon Murcia",
      department: header,
      score: 100,
      recordId: String(484960 + i),
      findingId: "fid" + i,
    });
  }
  return { header, columns: [...COLS], rows };
}

Deno.test("weeklyReportSlug — deterministic per (report, week), differs across weeks/reports", async () => {
  const a = await weeklyReportSlug("org", "cfg-1", 1_000);
  const b = await weeklyReportSlug("org", "cfg-1", 1_000); // same → same slug
  const otherWeek = await weeklyReportSlug("org", "cfg-1", 2_000);
  const otherReport = await weeklyReportSlug("org", "cfg-2", 1_000);
  assertEquals(a, b);
  assert(a !== otherWeek, "different week → different slug");
  assert(a !== otherReport, "different report → different slug");
  assert(/^[0-9a-f]{24}$/.test(a), "slug is 24 hex chars, unguessable");
});

Deno.test("weeklySubjectRange — formats both week ends in Eastern (no UTC off-by-one on the Sunday end)", () => {
  // Tue Jun 30 2026, 2:50 PM ET == 18:50 UTC. The Mon-start weekly window is
  // Mon Jun 29 00:00 ET → Sun Jul 5 23:59 ET. That Sunday end is past midnight
  // UTC, so a naive UTC format would print "7/6" instead of "7/5".
  const now = Date.UTC(2026, 5, 30, 18, 50, 0);
  const label = weeklySubjectRange({ mode: "weekly", startDay: 1 }, now);
  assertEquals(label, "Week of 6/29–7/5");
  assert(!label.includes("7/6"), "must not roll the ET Sunday end into Monday via UTC");
});

Deno.test("weeklyHeadline — spells out the same week the subject line names", () => {
  const now = Date.UTC(2026, 5, 30, 18, 50, 0); // Tue Jun 30 2026, 2:50 PM ET
  assertEquals(weeklyHeadline({ mode: "weekly", startDay: 1 }, now), "Week of Jun 29 – Jul 5, 2026");
});

Deno.test("sortRowsFailsFirst — worst score on top (0% → 100%), ties newest-first", () => {
  const rows: ReportRow[] = [
    { findingId: "a", score: 100, finalizedAt: 10 },
    { findingId: "b", score: 60, finalizedAt: 20 },
    { findingId: "c", score: 100, finalizedAt: 30 }, // newer 100 than "a"
    { findingId: "d", score: 0, finalizedAt: 5 },
  ];
  sortRowsFailsFirst(rows);
  assertEquals(rows.map((r) => r.findingId), ["d", "b", "c", "a"]);
});

Deno.test("sortRowsFailsFirst — missing score sinks to the bottom", () => {
  const rows: ReportRow[] = [
    { findingId: "noScore" },
    { findingId: "fail", score: 40, finalizedAt: 1 },
  ];
  sortRowsFailsFirst(rows);
  assertEquals(rows.map((r) => r.findingId), ["fail", "noScore"]);
});

Deno.test("renderSections — the finding cell links to the audit report by id", () => {
  const sections = [{
    header: "GS MB",
    columns: ["recordId", "findingId"] as const,
    rows: [{ recordId: "486321", findingId: "lBGpfZ-s3BWh6vSjYJTS4" }],
  }];
  const html = renderSections(sections as any);
  assert(html.includes("Record ID") && html.includes("Audit Report"), "default column headers");
  assert(html.includes(">486321<"), "record number shown");
  assert(html.includes("id=lBGpfZ-s3BWh6vSjYJTS4"), "the link targets the finding id");
});

Deno.test("buildCsv — clean id columns + appended URL columns", () => {
  const csv = buildCsv([section("DS MB", 2)]);
  const lines = csv.trim().split("\r\n");
  const header = lines[0];
  assert(header.includes("Record ID URL"), "has Record ID URL column");
  assert(header.includes("Audit Report URL"), "has Audit Report URL column");
  // First data row: the id cell stays clean, the URL cell carries the link.
  const row = lines[1];
  assert(row.includes(",484960,"), "record id stays a plain value");
  assert(row.includes("quickbase.com"), "record URL column populated");
  assert(row.includes("/audit/report?id=fid0"), "audit report URL column populated");
});

Deno.test("buildCsv — no URL columns when those id columns aren't in the report", () => {
  const csv = buildCsv([{ header: "x", columns: ["voName", "score"], rows: [{ voName: "A", score: 100 }] }]);
  assert(!csv.includes("Record ID URL"));
  assert(!csv.includes("Audit Report URL"));
});

Deno.test("recordUrl / findingUrl — point at QuickBase and the audit-report page", () => {
  assert(recordUrl("485817").startsWith("https://monsterrg.quickbase.com/"));
  assert(recordUrl("485817").endsWith("485817"));
  assert(findingUrl("abc").includes("/audit/report?id=abc"));
});

// ── resolveDateRange — weekly window anchored to Eastern wall-clock (DST-safe) ─
// Pure function, no live services; asserts the Monday→Sunday window resets at
// Eastern midnight, not UTC. (Merged from the former date-range.test.ts.)

const WEEKLY = { mode: "weekly", startDay: 1 } as const; // Monday

// Window ends at the END OF YESTERDAY (Eastern) and the week is anchored on that
// day — so a 9am send never includes "today", and Monday's send reports the whole
// week that just finished. See the accumulating Tue→Mon schedule.

Deno.test("weekly window — winter (EST): Wed 9am covers Mon–Tue (through end of yesterday)", () => {
  const now = Date.UTC(2026, 0, 7, 14, 0, 0); // Wed 2026-01-07 09:00 EST
  const { from, to } = resolveDateRange(WEEKLY, now);
  assertEquals(from, Date.UTC(2026, 0, 5, 5, 0, 0, 0)); // Mon 2026-01-05 00:00 EST
  assertEquals(to, Date.UTC(2026, 0, 7, 4, 59, 59, 999)); // Tue 2026-01-06 23:59:59.999 EST
});

Deno.test("weekly window — summer (EDT): DST offset is honored, ends at yesterday", () => {
  const now = Date.UTC(2026, 6, 8, 13, 0, 0); // Wed 2026-07-08 09:00 EDT
  const { from, to } = resolveDateRange(WEEKLY, now);
  assertEquals(from, Date.UTC(2026, 6, 6, 4, 0, 0, 0)); // Mon 2026-07-06 00:00 EDT
  assertEquals(to, Date.UTC(2026, 6, 8, 3, 59, 59, 999)); // Tue 2026-07-07 23:59:59.999 EDT
});

Deno.test("weekly window — Sunday 9am covers Mon–Sat (through end of yesterday, EST)", () => {
  const now = Date.UTC(2026, 0, 11, 14, 0, 0); // Sun 2026-01-11 09:00 EST
  const { from, to } = resolveDateRange(WEEKLY, now);
  assertEquals(from, Date.UTC(2026, 0, 5, 5, 0, 0, 0)); // Mon 2026-01-05 00:00 EST
  assertEquals(to, Date.UTC(2026, 0, 11, 4, 59, 59, 999)); // Sat 2026-01-10 23:59:59.999 EST
});

Deno.test("weekly window — Monday 9am reports the whole just-finished week (Mon–Sun)", () => {
  const now = Date.UTC(2026, 0, 12, 14, 0, 0); // Mon 2026-01-12 09:00 EST
  const { from, to } = resolveDateRange(WEEKLY, now);
  assertEquals(from, Date.UTC(2026, 0, 5, 5, 0, 0, 0)); // Mon 2026-01-05 00:00 EST (last week)
  assertEquals(to, Date.UTC(2026, 0, 12, 4, 59, 59, 999)); // Sun 2026-01-11 23:59:59.999 EST
});

Deno.test("weekly window — Tuesday 9am resets to a fresh week (just Monday)", () => {
  const now = Date.UTC(2026, 0, 13, 14, 0, 0); // Tue 2026-01-13 09:00 EST
  const { from, to } = resolveDateRange(WEEKLY, now);
  assertEquals(from, Date.UTC(2026, 0, 12, 5, 0, 0, 0)); // Mon 2026-01-12 00:00 EST
  assertEquals(to, Date.UTC(2026, 0, 13, 4, 59, 59, 999)); // Mon 2026-01-12 23:59:59.999 EST
});

Deno.test("rolling + fixed modes are unaffected (use the injected now)", () => {
  const now = 1_700_000_000_000;
  assertEquals(resolveDateRange({ mode: "rolling", hours: 24 }, now), { from: now - 86_400_000, to: now });
  assertEquals(resolveDateRange({ mode: "fixed", from: 100, to: 200 }, now), { from: 100, to: 200 });
});

// ── queryReportData — index-only row building (no finding hydration) ──────────
// Proves rows are built straight from the audit index (department / shift /
// score / voName / appealStatus) WITHOUT hydrating the finding — by writing an
// index row but NO finding doc — and still falls back to hydration when a
// report needs the guestName column. (Merged from the former index-only.test.ts.)

const IDX_COLUMNS = ["finalizedAt", "voName", "department", "score", "recordId", "findingId"];

Deno.test({ name: "queryReportData — builds rows from the index with NO finding hydration", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-idxonly-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();

  // A reviewed, completed internal audit on the index — but NO finding doc saved.
  await writeAuditDoneIndex(ORG as any, {
    findingId: "f1", completedAt: now, doneAt: now, completed: true, reason: "reviewed",
    score: 80, recordId: "R1", voName: "Jane Doe", department: "DEPT-A", shift: "AM", isPackage: false,
  } as any, { assumeFinished: true });

  const config = {
    name: "t", recipients: ["x@y.com"],
    reportSections: [{ header: "t", columns: IDX_COLUMNS, criteria: [] }],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
    topLevelFilters: [
      { field: "auditType", operator: "equals", value: "internal" },
      { field: "department", operator: "equals", value: "DEPT-A" },
      { field: "shift", operator: "equals", value: "AM" },
      { field: "appealStatus", operator: "not_equals", value: "pending" },
    ],
  };

  const sections = await queryReportData(ORG as any, config as any);
  assertEquals(sections.length, 1);
  assertEquals(sections[0].rows.length, 1, "row built from the index without a finding doc");
  const row = sections[0].rows[0];
  assertEquals(row.department, "DEPT-A");
  assertEquals(row.voName, "Jane Doe");
  assertEquals(row.score, 80);
  assertEquals(row.recordId, "R1");
  assertEquals(row.findingId, "f1");
}});

Deno.test("isReportExcluded — date legs only, so a partner OfficeName can never collide", () => {
  const cfg = { reportExcludeDepartments: ["Online App Rebook"] };
  assertEquals(isReportExcluded("Online App Rebook", false, cfg), true);
  assertEquals(isReportExcluded("online app rebook", false, cfg), true, "case-insensitive");
  assertEquals(isReportExcluded("Online App Rebook", true, cfg), false, "a package with the same OfficeName is untouched");
  assertEquals(isReportExcluded("GS MB", false, cfg), false);
  assertEquals(isReportExcluded(undefined, false, cfg), false);
  assertEquals(isReportExcluded("GS MB", false, { reportExcludeDepartments: [] }), false);
  assertEquals(isReportExcluded("GS MB", false, {}), false, "no list configured excludes nothing");
  assertEquals(isReportExcluded("GS MB", false, { reportExcludeDepartments: ["  "] }), false, "a blank entry can't swallow every row");
});

Deno.test({ name: "queryReportData — an excluded department is dropped, by section AND by manager routing", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  _resetManagerRoutingCachesForTests();
  const ORG = "test-reportexclude-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();
  await saveOfficeBypassConfig(ORG as any, { patterns: [], reportExcludeDepartments: ["Online App Rebook"] } as any);

  const row = (findingId: string, department: string) => ({
    findingId, completedAt: now, doneAt: now, completed: true, reason: "reviewed",
    score: 80, recordId: "R" + findingId, voName: "Other", department, shift: "AM", isPackage: false,
  });
  // "GS MB" is claimed by this report's section; the other two are not, so they
  // would otherwise ride their manager in via the absorb path.
  await writeAuditDoneIndex(ORG as any, row("keep", "GS MB") as any, { assumeFinished: true });
  await writeAuditDoneIndex(ORG as any, row("excluded", "Online App Rebook") as any, { assumeFinished: true });
  await writeAuditDoneIndex(ORG as any, row("absorbed", "Some New Code") as any, { assumeFinished: true });
  for (const id of ["keep", "excluded", "absorbed"]) {
    await saveFinding(ORG as any, { id, record: { SupervisorEmail: "boss@x.com" } } as any);
  }

  const config = {
    name: "t", recipients: ["x@y.com"],
    weeklyManagers: ["boss@x.com"],
    reportSections: [{
      header: "GS MB", columns: IDX_COLUMNS,
      criteria: [{ field: "department", operator: "equals", value: "GS MB" }],
    }],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
  };

  const sections = await queryReportData(ORG as any, config as any);
  const ids = sections[0].rows.map((r) => r.findingId).sort();
  // "absorbed" proves manager routing is live in this setup — so "excluded"
  // being gone is the exclusion working, not routing quietly failing.
  assertEquals(ids, ["absorbed", "keep"]);
}});

Deno.test({ name: "queryReportData — a placeholder manager seat is dropped, by section AND by manager routing", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  _resetManagerRoutingCachesForTests();
  const ORG = "test-mgrseat-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();

  const row = (findingId: string, voName: string, department: string) => ({
    findingId, completedAt: now, doneAt: now, completed: true, reason: "reviewed",
    score: 100, recordId: "R" + findingId, voName, department, shift: "AM", isPackage: false,
  });
  // "ODS" is claimed by this report's section; "Some New Code" is not, so those
  // two ride their manager in through the absorb path.
  await writeAuditDoneIndex(ORG as any, row("person", "Jane Doe", "ODS") as any, { assumeFinished: true });
  await writeAuditDoneIndex(ORG as any, row("seat", "Manager 4", "ODS") as any, { assumeFinished: true });
  await writeAuditDoneIndex(ORG as any, row("absorbed-person", "Pat Real", "Some New Code") as any, { assumeFinished: true });
  await writeAuditDoneIndex(ORG as any, row("absorbed-seat", "Manager 12", "Some New Code") as any, { assumeFinished: true });
  for (const id of ["person", "seat", "absorbed-person", "absorbed-seat"]) {
    await saveFinding(ORG as any, { id, record: { SupervisorEmail: "boss@x.com" } } as any);
  }

  const config = {
    name: "t", recipients: ["x@y.com"],
    weeklyManagers: ["boss@x.com"],
    reportSections: [{
      header: "ODS", columns: IDX_COLUMNS,
      criteria: [{ field: "department", operator: "equals", value: "ODS" }],
    }],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
  };

  const sections = await queryReportData(ORG as any, config as any);
  const ids = sections[0].rows.map((r) => r.findingId).sort();
  // "absorbed-person" proves routing is live, so both seats being gone is the
  // placeholder rule working rather than routing quietly failing.
  assertEquals(ids, ["absorbed-person", "person"]);
}});

Deno.test({ name: "queryReportData — wrong department/shift filters drop the index row (no hydration needed)", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-idxfilter-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();
  await writeAuditDoneIndex(ORG as any, {
    findingId: "f1", completedAt: now, doneAt: now, completed: true, reason: "reviewed",
    score: 80, recordId: "R1", voName: "Jane", department: "DEPT-A", shift: "AM", isPackage: false,
  } as any, { assumeFinished: true });

  const config = {
    name: "t", recipients: ["x@y.com"],
    reportSections: [{ header: "t", columns: IDX_COLUMNS, criteria: [] }],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
    topLevelFilters: [{ field: "department", operator: "equals", value: "DEPT-B" }],
  };
  const sections = await queryReportData(ORG as any, config as any);
  assertEquals(sections[0].rows.length, 0, "department mismatch filtered out via index fields");
}});

Deno.test({ name: "queryReportData — shift-criteria sections group audits by shift (the all-shifts report), no hydration", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-shiftsec-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();
  // Same department, two shifts — and no finding docs (proves index-only).
  await writeAuditDoneIndex(ORG as any, {
    findingId: "fa", completedAt: now, doneAt: now, completed: true, reason: "reviewed",
    score: 90, recordId: "RA", voName: "Amy", department: "DEPT-A", shift: "AM", isPackage: false,
  } as any, { assumeFinished: true });
  await writeAuditDoneIndex(ORG as any, {
    findingId: "fp", completedAt: now, doneAt: now, completed: true, reason: "reviewed",
    score: 70, recordId: "RP", voName: "Pat", department: "DEPT-A", shift: "PM", isPackage: false,
  } as any, { assumeFinished: true });

  const config = {
    name: "t", recipients: ["x@y.com"],
    reportSections: [
      { header: "AM", columns: ["voName", "score"], criteria: [{ field: "shift", operator: "equals", value: "AM" }] },
      { header: "PM", columns: ["voName", "score"], criteria: [{ field: "shift", operator: "equals", value: "PM" }] },
    ],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
    topLevelFilters: [{ field: "department", operator: "equals", value: "DEPT-A" }],
  };
  const sections = await queryReportData(ORG as any, config as any);
  assertEquals(sections.map((s) => s.header), ["AM", "PM"]);
  assertEquals(sections[0].rows.map((r) => r.voName), ["Amy"]);
  assertEquals(sections[1].rows.map((r) => r.voName), ["Pat"]);
}});

Deno.test({ name: "queryReportData — guestName column forces finding hydration (row dropped when finding absent)", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-needsfind-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();
  await writeAuditDoneIndex(ORG as any, {
    findingId: "f2", completedAt: now, doneAt: now, completed: true, reason: "reviewed",
    score: 80, recordId: "R2", voName: "Bob", department: "DEPT-B", isPackage: false,
  } as any, { assumeFinished: true });

  const config = {
    name: "t", recipients: ["x@y.com"],
    reportSections: [{ header: "t", columns: ["guestName", "voName"], criteria: [] }],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
  };
  const sections = await queryReportData(ORG as any, config as any);
  // guestName isn't on the index → engine hydrates → finding absent → row skipped.
  assertEquals(sections[0].rows.length, 0, "guestName report hydrates; no finding → no row");
}});

Deno.test({ name: "queryReportData — dedup runs BEFORE failedOnly: a fail→pass re-audit is judged on its newest result", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-dedup-failed-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();
  const at = (offset: number) => now + offset;
  const seed = async (findingId: string, recordId: string, completedAt: number, score: number) => {
    await writeAuditDoneIndex(ORG as any, {
      findingId, completedAt, doneAt: completedAt, completed: true, reason: "reviewed",
      score, recordId, voName: "VO", department: "DEPT-A", isPackage: false,
    } as any, { assumeFinished: true });
  };

  // RWIN: failed first, re-audited to a pass — newest is 100, so a failedOnly
  // report must NOT include it (dedup drops the old fail before failedOnly runs).
  await seed("rwin-old-fail", "RWIN", at(-2000), 40);
  await seed("rwin-new-pass", "RWIN", at(-1000), 100);
  // RP2F: passed first, re-audited to a fail — newest is 55, so it SHOULD appear.
  await seed("rp2f-old-pass", "RP2F", at(-2000), 100);
  await seed("rp2f-new-fail", "RP2F", at(-1000), 55);
  // RFAIL: a plain single failing audit — the control that always appears.
  await seed("rfail", "RFAIL", at(-1500), 60);

  const config = {
    name: "t", recipients: ["x@y.com"],
    reportSections: [{ header: "t", columns: IDX_COLUMNS, criteria: [] }],
    dateRange: { mode: "fixed", from: at(-5000), to: at(5000) },
    onlyCompleted: true,
    failedOnly: true,
  };

  const sections = await queryReportData(ORG as any, config as any);
  const ids = sections[0].rows.map((r) => r.recordId).sort();
  // If dedup ran AFTER failedOnly, RWIN's old 40% would survive → ["RFAIL","RP2F","RWIN"].
  assertEquals(ids, ["RFAIL", "RP2F"], "fail→pass re-audit (RWIN) is excluded; pass→fail (RP2F) and plain fail (RFAIL) remain");
}});

// ── open-appeals sections — the live judge queue, not the index flag ──────────
// The appeal-pipeline count on a backlog report MUST come from the judge queue.
// audit-done-idx.appealStatus is written at file time and only cleared when the
// resolve path runs, so rows that missed it read "pending" forever — ten were
// still stale in prod on 2026-08-17 with an empty queue behind them. These pin
// that the section counts the queue, ignores the date window, and honours the
// same hidden/skip gate the judge screen uses.

const APPEAL_COLUMNS = ["recordId", "voName", "score", "appealStatus", "findingId"];

/** A finding doc shaped the way the engine reads it (record fields + score). */
function appealFinding(id: string, recordId: string, dept: string, shift: string, score: number) {
  return {
    id,
    score,
    record: { RecordId: recordId, VoName: `${dept} - Pat Q`, ActivatingOffice: dept, Shift: shift },
  };
}

Deno.test({ name: "open-appeals — lists an appeal far OUTSIDE the report's date window (any age)", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-openappeal-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();
  const ancient = now - 90 * 86_400_000;

  await saveFinding(ORG as any, appealFinding("fa", "R-OLD", "DS MB", "PM", 92));
  await populateJudgeQueue(ORG as any, "fa", [{ header: "Major CC", answer: "No" }]);

  const config = {
    name: "t", recipients: ["x@y.com"],
    // A one-second window 90 days AFTER the appeal's audit — an index-backed
    // section could never see it.
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
    reportSections: [{ header: "Awaiting Appeal", columns: APPEAL_COLUMNS, criteria: [], source: "open-appeals" }],
  };
  const sections = await queryReportData(ORG as any, config as any);
  assertEquals(sections[0].rows.length, 1, "open appeal listed regardless of the report window");
  assertEquals(sections[0].rows[0].recordId, "R-OLD");
  assertEquals(sections[0].rows[0].appealStatus, "pending");
  assert(ancient < now);
}});

Deno.test({ name: "open-appeals — a STALE index appealStatus=pending with no queue row produces NO row", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-staleappeal-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();

  // Exactly the prod shape: the index still says "pending", the judge queue is
  // empty. Counting the flag would report an appeal nobody is waiting on.
  await writeAuditDoneIndex(ORG as any, {
    findingId: "fs", completedAt: now, doneAt: now, completed: true, reason: "reviewed",
    score: 92, recordId: "R-STALE", voName: "Pat Q", department: "DS MB", shift: "PM",
    isPackage: false, appealStatus: "pending",
  } as any, { assumeFinished: true });
  await saveFinding(ORG as any, appealFinding("fs", "R-STALE", "DS MB", "PM", 92));

  const config = {
    name: "t", recipients: ["x@y.com"],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
    reportSections: [{ header: "Awaiting Appeal", columns: APPEAL_COLUMNS, criteria: [], source: "open-appeals" }],
  };
  const sections = await queryReportData(ORG as any, config as any);
  assertEquals(sections[0].rows.length, 0, "stale index flag must not fabricate an open appeal");
}});

Deno.test({ name: "open-appeals — hidden finding is excluded (same gate the judge queue serves)", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-hiddenappeal-" + crypto.randomUUID().slice(0, 8);

  await saveFinding(ORG as any, appealFinding("fh", "R-HID", "DS MB", "PM", 92));
  await populateJudgeQueue(ORG as any, "fh", [{ header: "Major CC", answer: "No" }]);
  await markFindingHidden(ORG as any, "fh", "test");

  const now = Date.now();
  const config = {
    name: "t", recipients: ["x@y.com"],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
    reportSections: [{ header: "Awaiting Appeal", columns: APPEAL_COLUMNS, criteria: [], source: "open-appeals" }],
  };
  const sections = await queryReportData(ORG as any, config as any);
  assertEquals(sections[0].rows.length, 0, "hidden finding never reaches a judge, so it is not pending");
}});

Deno.test({ name: "open-appeals — topLevelFilters scope the queue to one department/shift", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-scopeappeal-" + crypto.randomUUID().slice(0, 8);

  await saveFinding(ORG as any, appealFinding("f-mine", "R-MINE", "DS MB", "PM", 92));
  await populateJudgeQueue(ORG as any, "f-mine", [{ header: "Q", answer: "No" }]);
  await saveFinding(ORG as any, appealFinding("f-am", "R-AM", "DS MB", "AM", 92));
  await populateJudgeQueue(ORG as any, "f-am", [{ header: "Q", answer: "No" }]);
  await saveFinding(ORG as any, appealFinding("f-other", "R-OTHER", "GS MB", "PM", 92));
  await populateJudgeQueue(ORG as any, "f-other", [{ header: "Q", answer: "No" }]);

  const now = Date.now();
  const config = {
    name: "t", recipients: ["x@y.com"],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
    topLevelFilters: [
      { field: "department", operator: "equals", value: "DS MB" },
      { field: "shift", operator: "equals", value: "PM" },
    ],
    reportSections: [{ header: "Awaiting Appeal", columns: APPEAL_COLUMNS, criteria: [], source: "open-appeals" }],
  };
  const sections = await queryReportData(ORG as any, config as any);
  assertEquals(sections[0].rows.length, 1, "only the DS MB PM appeal survives the scope filters");
  assertEquals(sections[0].rows[0].recordId, "R-MINE");
}});

Deno.test({ name: "open-appeals — coexists with a normal windowed fails section in one report", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-bothsections-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();

  // A settled fail inside the window…
  await writeAuditDoneIndex(ORG as any, {
    findingId: "f-fail", completedAt: now, doneAt: now, completed: true, reason: "reviewed",
    score: 95, recordId: "R-FAIL", voName: "Pat Q", department: "DS MB", shift: "PM", isPackage: false,
  } as any, { assumeFinished: true });
  // …and a separate appeal still with the judge.
  await saveFinding(ORG as any, appealFinding("f-appeal", "R-APPEAL", "DS MB", "PM", 88));
  await populateJudgeQueue(ORG as any, "f-appeal", [{ header: "Q", answer: "No" }]);

  const config = {
    name: "t", recipients: ["x@y.com"],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
    topLevelFilters: [
      { field: "department", operator: "equals", value: "DS MB" },
      { field: "shift", operator: "equals", value: "PM" },
    ],
    reportSections: [
      { header: "Failed Audits", columns: APPEAL_COLUMNS, criteria: [{ field: "score", operator: "less_than", value: "100" }] },
      { header: "Awaiting Appeal", columns: APPEAL_COLUMNS, criteria: [], source: "open-appeals" },
    ],
  };
  const sections = await queryReportData(ORG as any, config as any);
  assertEquals(sections[0].rows.map((r) => r.recordId), ["R-FAIL"], "fails section stays index+window driven");
  assertEquals(sections[1].rows.map((r) => r.recordId), ["R-APPEAL"], "appeals section stays queue driven");
}});

Deno.test("renderSection — the heading carries the row count (the headline number)", () => {
  const html = renderSections([
    { header: "Failed Audits", columns: ["recordId"], rows: [{ recordId: "A" }, { recordId: "B" }] },
    { header: "Awaiting Appeal", columns: ["recordId"], rows: [] },
  ] as SectionResult[]);
  assert(html.includes("Failed Audits <span"), "header present");
  assert(html.includes(">(2)<"), "fails count rendered");
  assert(html.includes(">(0)<"), "an empty section still states zero rather than going silent");
});

// ── REQ-061 — the plain table reports' Appeal column shows the score shift ────

Deno.test("REQ-061: the Appeal column shows an overturn's score shift, in the table and the CSV", () => {
  const sections = [{
    header: "Fails & Appeals",
    columns: ["recordId", "appealStatus"],
    rows: [
      { recordId: "1", appealStatus: "complete", appealOutcome: "granted", appealScoreBefore: 92, appealScoreAfter: 100 },
      { recordId: "2", appealStatus: "complete", appealOutcome: "partial", appealScoreBefore: 88, appealScoreAfter: 96 },
      { recordId: "3", appealStatus: "complete", appealOutcome: "denied", appealScoreBefore: 96, appealScoreAfter: 96 },
      { recordId: "4", appealStatus: "pending" },
      { recordId: "5", appealStatus: "none" },
    ],
  }] as unknown as SectionResult[];
  const html = renderSections(sections);
  assert(html.includes("Overturned 92 &rarr; 100"), "full overturn");
  assert(html.includes("Overturned 88 &rarr; 96"), "partial overturn");
  assert(html.includes(">Denied<"), "denied");
  assert(html.includes(">Pending<"));
  const csv = buildCsv(sections);
  assert(csv.includes("Overturned 92 → 100"), csv);
  assert(csv.includes("Overturned 88 → 96"));
  assert(csv.includes(",Denied"));
});

// ── REQ-059 / REQ-060 — rows carry which way an appeal went ───────────────────

Deno.test({ name: "REQ-059: queryReportData — a decided appeal brings its outcome, score shift and overturned categories onto the row", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-appealshift-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();
  const q = (header: string, answer: string, judgeAction?: "overturn" | "uphold") => ({ header, answer, ...(judgeAction ? { judgeAction } : {}) });
  const rec = (rid: string) => ({ RecordId: rid, VoName: "GS MB - Aubri Long", ActivatingOffice: "GS MB", Shift: "AM" });

  // Overturned to 100 — the appeal record carries the stamped outcome.
  await saveFinding(ORG as any, { id: "full", findingStatus: "finished", record: rec("527323"),
    answeredQuestions: [q("TimeShare Owner", "Yes", "overturn"), q("Age", "Yes", "overturn"), ...Array.from({ length: 23 }, (_, i) => q(`Q${i}`, "Yes"))] } as any);
  await saveAppeal(ORG as any, { findingId: "full", appealedAt: now, status: "complete", outcome: "granted", overturnedCount: 2, upheldCount: 0, scoreBefore: 92, scoreAfter: 100 });
  // Decided before outcomes were stamped — recovered from the judged finding.
  await saveFinding(ORG as any, { id: "old", findingStatus: "finished", record: rec("104"),
    answeredQuestions: [q("Age", "Yes", "overturn"), q("Conf Email", "No", "uphold"), q("A", "Yes"), q("B", "Yes")] } as any);
  await saveAppeal(ORG as any, { findingId: "old", appealedAt: now, status: "complete" });
  // Denied, and one never appealed.
  await saveFinding(ORG as any, { id: "deny", findingStatus: "finished", record: rec("526089"), answeredQuestions: [q("Conf Email", "No", "uphold")] } as any);
  await saveAppeal(ORG as any, { findingId: "deny", appealedAt: now, status: "complete", outcome: "denied", overturnedCount: 0, upheldCount: 1, scoreBefore: 96, scoreAfter: 96 });

  const idx = (findingId: string, recordId: string, score: number) => writeAuditDoneIndex(ORG as any, {
    findingId, completedAt: now, doneAt: now, completed: true, reason: "reviewed",
    score, recordId, voName: "Aubri Long", department: "GS MB", shift: "AM", isPackage: false,
  } as any, { assumeFinished: true });
  await idx("full", "527323", 100);
  await idx("old", "104", 75);
  await idx("deny", "526089", 96);
  await idx("never", "105", 96);

  const config = {
    name: "GS MB Audits", recipients: ["x@y.com"], weeklyType: "internal",
    reportSections: [{ header: "GS MB", columns: IDX_COLUMNS, criteria: [] }],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 },
    onlyCompleted: true,
    topLevelFilters: [{ field: "department", operator: "equals", value: "GS MB" }],
  };
  const rows = new Map((await queryReportData(ORG as any, config as any))[0].rows.map((r) => [r.findingId, r]));

  const full = rows.get("full")!;
  assertEquals([full.appealStatus, full.appealOutcome, full.appealScoreBefore, full.appealScoreAfter], ["complete", "granted", 92, 100]);
  assertEquals(full.overturnedCategories, ["TimeShare Owner", "Age"]);
  const old = rows.get("old")!;
  assertEquals([old.appealOutcome, old.appealScoreBefore, old.appealScoreAfter], ["partial", 50, 75], "back-filled from the judged finding");
  assertEquals(old.overturnedCategories, ["Age"]);
  assertEquals(rows.get("deny")!.appealOutcome, "denied");
  assertEquals(rows.get("never")!.appealStatus, "none");
  assertEquals(rows.get("never")!.appealOutcome, undefined);
}});

Deno.test({ name: "REQ-061: queryReportData — a plain table report with an Appeal column gets the score shift too", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  resetFirestoreCredentials();
  _resetQueryAuditDoneIndexCacheForTests();
  const ORG = "test-appealcol-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();
  await saveAppeal(ORG as any, { findingId: "g", appealedAt: now, status: "complete", outcome: "granted", overturnedCount: 1, upheldCount: 0, scoreBefore: 96, scoreAfter: 100 });
  await writeAuditDoneIndex(ORG as any, {
    findingId: "g", completedAt: now, doneAt: now, completed: true, reason: "reviewed",
    score: 100, recordId: "R9", voName: "Bryan Lopez", department: "GS MB", shift: "AM", isPackage: false,
  } as any, { assumeFinished: true });
  const config = {
    name: "Fails & Appeals", recipients: ["x@y.com"],
    reportSections: [{ header: "t", columns: ["recordId", "appealStatus"], criteria: [] }],
    dateRange: { mode: "fixed", from: now - 1000, to: now + 1000 }, onlyCompleted: true,
  };
  const sections = await queryReportData(ORG as any, config as any);
  const html = renderSections(sections);
  assert(html.includes("Overturned 96 &rarr; 100"), html);
}});
