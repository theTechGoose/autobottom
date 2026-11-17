/** Tests for the weekly digest aggregation + rendering. */
import { assert, assertEquals } from "#assert";
import {
  buildDigest,
  capCategories,
  passPercent,
  renderDigestEmail,
  renderDigestPage,
  shortQuestionLabel,
} from "./mod.ts";
import type { DigestOptions } from "./mod.ts";
import type { ReportRow, SectionResult } from "@reporting/domain/business/email-report-engine/mod.ts";

const OPTS: DigestOptions = {
  title: "IDS Audits",
  weekLabel: "Week of Jul 13 – Jul 19, 2026",
  generatedAt: "Jul 20, 2026, 9:00 AM",
};

const LINKS = {
  recordUrl: (id: string) => `https://qb.example/${id}`,
  findingUrl: (id: string) => `https://autobot.example/audit/report?id=${id}`,
};

function row(over: Partial<ReportRow>): ReportRow {
  return { voName: "Someone", score: 100, shift: "AM", ...over };
}

function section(header: string, rows: ReportRow[]): SectionResult {
  return { header, columns: ["voName", "score"], rows } as SectionResult;
}

Deno.test("passPercent — derived from the fail count so the three numbers reconcile", () => {
  assertEquals(passPercent(2, 28), 93);  // 26 passed of 28
  assertEquals(passPercent(6, 16), 62);  // an exact .5 never rounds the pass rate up
  assertEquals(passPercent(11, 22), 50);
  assertEquals(passPercent(0, 13), 100);
  assertEquals(passPercent(1, 1), 0);
  assertEquals(passPercent(0, 0), 0);    // no audits, no divide-by-zero
});

Deno.test("shortQuestionLabel — shortens known headers, passes anything else through", () => {
  assertEquals(shortQuestionLabel("Correct Days & Nights"), "Travel Dates");
  assertEquals(shortQuestionLabel("9% Service Fee"), "11% Service Fee");
  assertEquals(shortQuestionLabel("Understand Reschedule Process"), "WGS Disclosure");
  assertEquals(shortQuestionLabel("Credit Card Number is Not Read on VO?"), "CC# Read");
  assertEquals(shortQuestionLabel("Preview 15 Months"), "Previous Presentation");
  assertEquals(shortQuestionLabel("Attending Presentation Together?"), "Presentation Disclosure");
  assertEquals(shortQuestionLabel("Guest Name"), "Guest Name");
  assertEquals(shortQuestionLabel("Some Question We Never Renamed"), "Some Question We Never Renamed");
});

Deno.test("capCategories — top five, with Genie Invalid kept and pinned last", () => {
  const cats = [
    { label: "A", count: 6 }, { label: "B", count: 5 }, { label: "C", count: 4 },
    { label: "D", count: 3 }, { label: "E", count: 2 }, { label: "F", count: 1 },
    { label: "Genie Invalid", count: 1, genie: true },
  ];
  const capped = capCategories(cats);
  assertEquals(capped.map((c) => c.label), ["A", "B", "C", "D", "E", "Genie Invalid"]);
});

Deno.test("buildDigest — a member's passed/failed/total always reconcile, genie invalid included in failed", () => {
  const fails = new Map([["f2", ["Taxes"]]]);
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "f1", score: 100 }),
    row({ findingId: "f2", score: 96 }),
    row({ recordId: "480126", findingId: "f3", score: 100, invalidGenie: true }),
  ])], fails);

  assertEquals(groups.length, 1);
  const m = groups[0].members[0];
  assertEquals(m.total, 3);
  assertEquals(m.failed, 2);            // the 96% and the invalid genie
  assertEquals(m.passed, 1);
  assertEquals(m.genieInvalid, 1);
  assertEquals(m.passed + m.failed, m.total);
  assertEquals(m.passPct, passPercent(2, 3));
  // The invalid genie never graded, so it has no categories — but it is still
  // listed, ids and all, and it is still a category line.
  assertEquals(m.failedAuditTotal, 2);
  assertEquals(m.failedAudits.length, 2);
  assertEquals(m.failedAudits.at(-1)?.findingId, "f3", "scoreless, so it sorts last");
  assertEquals(m.categories.map((c) => c.label), ["Taxes", "Genie Invalid"]);
  assert(m.categories.at(-1)?.genie, "Genie Invalid is flagged so it renders in amber");
});

Deno.test("buildDigest — a failed audit missing from the question index still counts in the denominator", () => {
  // The question-level index only covers June 2026 onward, so some failures have
  // no rows. The itemised list must say "1 of 2", not pretend there was one fail.
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "f1", score: 96 }),
    row({ findingId: "f2", score: 92 }),
  ])], new Map([["f1", ["Taxes"]]]));

  const m = groups[0].members[0];
  assertEquals(m.failed, 2);
  assertEquals(m.failedAuditTotal, 2);
  assertEquals(m.failedAudits.length, 1);

  const page = renderDigestPage(groups, OPTS, LINKS);
  assert(page.includes("itemised (1 of 2)"), "the page owns up to the gap");
});

Deno.test("buildDigest — an invalid genie still shows its record and audit ids", () => {
  // The "Other" bucket is a blank VO name, so the ids are the only handle on the
  // audit — and an invalid genie is the one somebody has to go re-run.
  const groups = buildDigest([section("GS MB", [
    row({ voName: "", recordId: "480126", findingId: "f9", score: 100, invalidGenie: true }),
  ])], new Map());

  const m = groups[0].members[0];
  assertEquals(m.name, "Other");
  assertEquals(m.failedAudits.length, 1);
  assertEquals(m.failedAudits[0].genie, true);
  // The stat carries 100 on a row that failed — printing it would be a lie.
  assertEquals(m.failedAudits[0].score, undefined);

  const page = renderDigestPage(groups, OPTS, LINKS);
  assert(page.includes("Failed Audits (1)"), "listed in full, no '0 of 1' hedge");
  assert(page.includes("https://qb.example/480126"), "the record links to QuickBase");
  assert(page.includes("audit/report?id=f9"), "the finding links to the audit report");
  assert(page.includes("Genie Invalid</span></td>"), "the empty Categories cell says why");
});

Deno.test("buildDigest — itemised failures read least-bad first", () => {
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "a", recordId: "100", score: 88 }),
    row({ findingId: "b", recordId: "200", score: 96 }),
    row({ findingId: "c", recordId: "300", score: 92 }),
  ])], new Map([["a", ["Taxes"]], ["b", ["Income"]], ["c", ["Age"]]]));

  assertEquals(groups[0].members[0].failedAudits.map((a) => a.score), [96, 92, 88]);
});

Deno.test("buildDigest — an explicit '- Other' leaves its office group and lands at the bottom", () => {
  // voName arrives already split on " - ", so "GS MB - Other" is "Other" here.
  const groups = buildDigest([section("GS MB", [
    row({ voName: "Brandy Congleton", findingId: "b1" }),
    row({ voName: "Brandy Congleton", findingId: "b2" }),
    row({ voName: "Other", recordId: "512633", findingId: "o1", score: 0, invalidGenie: true }),
  ])], new Map());

  assertEquals(groups.length, 2);
  assertEquals(groups[0].label, "GS MB");
  assertEquals(groups[1].label, "Other", "collected card sits last");

  // The office group loses the audit from its TOTALS, not just its cards —
  // otherwise the summary wouldn't match the cards under it.
  assertEquals(groups[0].total, 2);
  assertEquals(groups[0].failed, 0);
  assertEquals(groups[0].passPct, 100);
  assertEquals(groups[0].members.map((m) => m.name), ["Brandy Congleton"]);

  assertEquals(groups[1].total, 1);
  assertEquals(groups[1].failed, 1);
  assertEquals(groups[1].genieInvalid, 1);
  assertEquals(groups[1].members[0].failedAudits[0].recordId, "512633");
});

Deno.test("buildDigest — a BLANK name still buckets inside its own group, unmoved", () => {
  // A blank VO field is a real person we failed to capture, not the picklist
  // "Other" — it must not be swept into the bottom card.
  const groups = buildDigest([section("GS MB", [
    row({ voName: "Brandy Congleton", findingId: "b1" }),
    row({ voName: "", findingId: "n1" }),
  ])], new Map());

  assertEquals(groups.length, 1, "no bottom card — nothing said 'Other'");
  assertEquals(groups[0].total, 2, "the blank-name audit still counts here");
  assertEquals(groups[0].members.map((m) => m.name).sort(), ["Brandy Congleton", "Other"]);
});

Deno.test("buildDigest — every section's and shift's 'Other' collects into ONE bottom card", () => {
  const groups = buildDigest([
    section("GS WST", [
      row({ voName: "Real Person", findingId: "r1", shift: "AM" }),
      row({ voName: "Other", findingId: "o1", shift: "AM", score: 80 }),
      row({ voName: "Other", findingId: "o2", shift: "PM", score: 90 }),
    ]),
    section("WST ACT", [
      row({ voName: "Other", findingId: "o3", shift: "AM", score: 70 }),
    ]),
  ], new Map());

  const last = groups[groups.length - 1];
  assertEquals(last.label, "Other");
  assertEquals(last.total, 3, "three departments' worth, one card");
  assertEquals(last.members.length, 1);
  // WST ACT held nothing else, so it drops out entirely rather than rendering empty.
  assert(!groups.some((g) => g.label.startsWith("WST ACT")), "emptied section is dropped");
});

Deno.test("buildDigest — one group per shift once a section spans more than one, in floor order", () => {
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "1", shift: "WFH" }),
    row({ findingId: "2", shift: "Weekend" }),
    row({ findingId: "3", shift: "PM" }),
    row({ findingId: "4", shift: "AM" }),
  ])], new Map());

  assertEquals(groups.map((g) => g.label), ["AM", "PM", "WW", "WFH"]);
});

Deno.test("buildDigest — splitByShift off keeps one group per department, shifts combined", () => {
  const groups = buildDigest([
    section("WST DS", [row({ findingId: "1", shift: "AM" }), row({ findingId: "2", shift: "PM" })]),
    section("WST ACT", [row({ findingId: "3", shift: "AM" }), row({ findingId: "4", shift: "Weekend" })]),
  ], new Map(), false);

  assertEquals(groups.map((g) => g.label), ["WST DS", "WST ACT"]);
  assertEquals(groups.map((g) => g.total), [2, 2]);
});

Deno.test("buildDigest — a single-shift section stays one group named for the department", () => {
  const groups = buildDigest([section("IDS A3N", [
    row({ findingId: "1", shift: "AM" }),
    row({ findingId: "2", shift: "AM" }),
  ])], new Map());

  assertEquals(groups.map((g) => g.label), ["IDS A3N"]);
  assertEquals(groups[0].total, 2);
});

Deno.test("buildDigest — rows with no shift land in their own group, last", () => {
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "1", shift: "AM" }),
    row({ findingId: "2", shift: "" }),
  ])], new Map());

  assertEquals(groups.map((g) => g.label), ["AM", "Unassigned"]);
});

Deno.test("buildDigest — a multi-department report prefixes shift groups with the department", () => {
  const groups = buildDigest([
    section("GS MB", [row({ findingId: "1", shift: "AM" }), row({ findingId: "2", shift: "PM" })]),
    section("VO MB", [row({ findingId: "3", shift: "AM" })]),
  ], new Map());

  assertEquals(groups.map((g) => g.label), ["GS MB — AM", "GS MB — PM", "VO MB"]);
});

Deno.test("buildDigest — empty sections are dropped, and members sort by VOs completed", () => {
  const groups = buildDigest([
    section("GS MB", [
      row({ findingId: "1", voName: "Anthony Santiago" }),
      row({ findingId: "2", voName: "Garrey Sumter" }),
      row({ findingId: "3", voName: "Garrey Sumter" }),
    ]),
    section("VO MB", []),
  ], new Map());

  assertEquals(groups.length, 1);
  assertEquals(groups[0].members.map((m) => m.name), ["Garrey Sumter", "Anthony Santiago"]);
  assertEquals(groups[0].label, "GS MB", "one populated section means no shift prefix");
});

Deno.test("buildDigest — a blank VO name is bucketed as Other", () => {
  const groups = buildDigest([section("GS MB", [row({ findingId: "1", voName: "", score: 0 })])], new Map());
  assertEquals(groups[0].members[0].name, "Other");
});

Deno.test("buildDigest — the group card totals the whole shift, not just one member", () => {
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "1", voName: "A", score: 100 }),
    row({ findingId: "2", voName: "A", score: 96 }),
    row({ findingId: "3", voName: "B", score: 96 }),
    row({ findingId: "4", voName: "B", score: 100 }),
  ])], new Map([["2", ["Taxes"]], ["3", ["Taxes"]]]));

  const g = groups[0];
  assertEquals(g.total, 4);
  assertEquals(g.failed, 2);
  assertEquals(g.passed, 2);
  assertEquals(g.passPct, 50);
  assertEquals(g.failPct, 50);
  assertEquals(g.categories, [{ label: "Taxes", count: 2 }], "member counts roll up into the group");
});

Deno.test("renderDigestEmail — flat cards, no <details>, and the numbers on the card", () => {
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "1", voName: "Garrey Sumter", score: 100 }),
    row({ findingId: "2", voName: "Garrey Sumter", score: 96 }),
  ])], new Map([["2", ["Taxes"]]]));

  const html = renderDigestEmail(groups, OPTS);
  assert(!html.includes("<details"), "email clients don't get an expander");
  assert(html.includes("Garrey Sumter"));
  assert(html.includes("50%"), "pass rate on the card");
  assert(html.includes("VOs Completed"));
  assert(html.includes("Categories Failed"));
  assert(html.includes("Week of Jul 13 – Jul 19, 2026"));
});

Deno.test("renderDigestEmail — a clean week says None rather than an empty list", () => {
  const groups = buildDigest([section("GS MB", [row({ findingId: "1", score: 100 })])], new Map());
  const html = renderDigestEmail(groups, OPTS);
  assert(html.includes(">None<"));
});

Deno.test("a group with no fails drops the 'Highest Number of Fails' heading entirely", () => {
  const groups = buildDigest([section("ODR", [
    row({ findingId: "1", voName: "Rodger Gamble", score: 100 }),
    row({ findingId: "2", voName: "Mariah Brown", score: 100 }),
  ])], new Map());

  for (const html of [renderDigestEmail(groups, OPTS), renderDigestPage(groups, OPTS, LINKS)]) {
    assert(!html.includes("Highest Number of Fails"), "no heading with nothing under it");
    assert(html.includes("No failed audits this week."));
  }
});

Deno.test("fails with no question detail say so instead of showing an empty list or 'None'", () => {
  // The audit failed, but the question-level index has no rows for it.
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "f1", voName: "Kory Wieners", score: 96 }),
    row({ findingId: "f2", voName: "Kory Wieners", score: 100 }),
  ])], new Map());

  const email = renderDigestEmail(groups, OPTS);
  assert(email.includes("Not recorded"), "the card admits the detail is missing");
  assert(!email.includes(">None<"), "'None' next to a fail count would be a contradiction");
  assert(email.includes("Failures recorded, but no question detail is available for them."));

  const page = renderDigestPage(groups, OPTS, LINKS);
  assert(page.includes("no question detail is available"));
  assert(!page.includes("Highest Number of Fails"));
});

Deno.test("renderDigestEmail — trimming keeps every group's summary and says what it held back", () => {
  const rows = Array.from({ length: 5 }, (_, i) => row({ findingId: `f${i}`, voName: `TM ${i}`, score: 100 }));
  const groups = buildDigest([section("GS MB", rows)], new Map());

  const html = renderDigestEmail(groups, OPTS, 2);
  assert(html.includes("Results:"), "the group summary survives the trim");
  assert(html.includes("+ 3 more team members in the full report."));
  assertEquals(html.includes("TM 4"), false, "the tail moved to the full report");
});

Deno.test("renderDigestPage — expandable per member, with links out to the record and the audit", () => {
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "f1", recordId: "490811", voName: "Garrey Sumter", score: 96 }),
  ])], new Map([["f1", ["Guest Name"]]]));

  const html = renderDigestPage(groups, OPTS, LINKS);
  assert(html.includes("<details"), "the page collapses each team member");
  assert(html.includes('id="tm-garrey-sumter"'));
  assert(html.includes("https://qb.example/490811"), "record id links to QuickBase");
  assert(html.includes("audit/report?id=f1"), "finding id links to the audit report");
  assert(html.includes("Failed Audits (1)"));
  assert(html.includes("click a name to expand"));
});

Deno.test("failed audits list — shows BOTH the record id and the finding id, each linked to its own system", () => {
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "khswSh2OhOFJ1sfJL3a8P", recordId: "496508", voName: "Ashley Wilson", score: 96 }),
  ])], new Map([["khswSh2OhOFJ1sfJL3a8P", ["Taxes"]]]));

  const html = renderDigestPage(groups, OPTS, LINKS);
  assert(html.includes(">496508</a>"), "record id is shown");
  assert(html.includes(">khswSh2OhOFJ1sfJL3a8P</a>"), "finding id is shown, not just linked behind the score");
  assert(html.includes("https://qb.example/496508"), "record id → QuickBase");
  assert(html.includes("audit/report?id=khswSh2OhOFJ1sfJL3a8P"), "finding id → the audit report");
  // Two id columns are unreadable unlabelled.
  assert(html.includes("Record ID") && html.includes("Audit ID"), "columns are labelled");
  assert(html.includes(">96%<"), "score still shown");
});

Deno.test("failed audits list — a missing id renders a dash, not a broken link", () => {
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "f1", recordId: undefined, voName: "X", score: 92 }),
  ])], new Map([["f1", ["Age"]]]));
  const html = renderDigestPage(groups, OPTS, LINKS);
  assert(html.includes("&mdash;"), "blank record id shows a dash");
  assert(html.includes("audit/report?id=f1"), "the finding id is still linked");
});

Deno.test("renderDigest — a name with HTML in it is escaped, not rendered", () => {
  const groups = buildDigest([section("GS MB", [row({ findingId: "1", voName: "<script>x</script>" })])], new Map());
  for (const html of [renderDigestEmail(groups, OPTS), renderDigestPage(groups, OPTS, LINKS)]) {
    assert(!html.includes("<script>x</script>"));
    assert(html.includes("&lt;script&gt;"));
  }
});

Deno.test("renderDigest — an empty report still renders, saying so", () => {
  assert(renderDigestEmail([], OPTS).includes("No audits completed in this window."));
  assert(renderDigestPage([], OPTS, LINKS).includes("No audits completed in this window."));
});

// ── REQ-058 / REQ-059 / REQ-060 — appeal numbers, decisions and score shifts ──

/** One week of Aubri's audits covering every appeal state. */
function appealWeek(): SectionResult[] {
  return [section("GS MB", [
    row({ voName: "Aubri Long", findingId: "clean", recordId: "100", score: 100 }),
    row({ voName: "Aubri Long", findingId: "na", recordId: "101", score: 96, appealStatus: "none" }),
    row({ voName: "Aubri Long", findingId: "pend", recordId: "102", score: 92, appealStatus: "pending" }),
    row({ voName: "Aubri Long", findingId: "deny", recordId: "526089", score: 96, appealStatus: "complete", appealOutcome: "denied", appealScoreBefore: 96, appealScoreAfter: 96 }),
    row({ voName: "Aubri Long", findingId: "part", recordId: "104", score: 96, appealStatus: "complete", appealOutcome: "partial", appealScoreBefore: 88, appealScoreAfter: 96, overturnedCategories: ["Age"] }),
    row({ voName: "Aubri Long", findingId: "full", recordId: "527323", score: 100, appealStatus: "complete", appealOutcome: "granted", appealScoreBefore: 92, appealScoreAfter: 100, overturnedCategories: ["TimeShare Owner", "Age"] }),
  ])];
}

const APPEAL_FAILS = new Map([
  ["na", ["Conf Email"]], ["pend", ["Travel Dates"]], ["deny", ["Conf Email"]], ["part", ["MCC Disclosed"]],
]);

Deno.test("REQ-058: the group card counts appealed, pending, overturned and decided", () => {
  const groups = buildDigest(appealWeek(), APPEAL_FAILS);
  assertEquals(groups[0].appeals, { appealed: 4, pending: 1, decided: 3, overturned: 2 });

  const line = "Appealed: 4 (1 pending) · Overturned: 2 / 3 decided";
  assert(renderDigestEmail(groups, OPTS).includes(line), "the email's group card carries the appeal numbers");
  assert(renderDigestPage(groups, OPTS, LINKS).includes(line), "the full report's group card carries them too");
});

Deno.test("REQ-058: a partial overturn counts as overturned; no pending drops the bracket", () => {
  const groups = buildDigest([section("GS MB", [
    row({ findingId: "p", score: 96, appealStatus: "complete", appealOutcome: "partial", appealScoreBefore: 88, appealScoreAfter: 96 }),
    row({ findingId: "d", score: 92, appealStatus: "complete", appealOutcome: "denied" }),
  ])], new Map());
  const html = renderDigestEmail(groups, OPTS);
  assert(html.includes("Appealed: 2 · Overturned: 1 / 2 decided"), html.match(/Appealed:[^<]*/)?.[0]);
});

Deno.test("REQ-058: a week with no appeals says Appealed: 0", () => {
  const groups = buildDigest([section("GS MB", [row({ findingId: "x", score: 96 })])], new Map());
  assertEquals(groups[0].appeals, { appealed: 0, pending: 0, decided: 0, overturned: 0 });
  assert(renderDigestEmail(groups, OPTS).includes("Appealed: 0"));
});

Deno.test("REQ-059: every failed audit on the full report shows its appeal decision", () => {
  const groups = buildDigest(appealWeek(), APPEAL_FAILS);
  const m = groups[0].members[0];
  const byId = new Map(m.failedAudits.map((a) => [a.findingId, a.appeal]));
  assertEquals(byId.get("na"), { decision: "none" });
  assertEquals(byId.get("pend"), { decision: "pending" });
  assertEquals(byId.get("deny"), { decision: "denied" });
  assertEquals(byId.get("part"), { decision: "overturned", before: 88, after: 96 });

  const page = renderDigestPage(groups, OPTS, LINKS);
  assert(page.includes(">Appeal Decision<"), "the table has an Appeal Decision column");
  for (const label of ["NOT APPEALED", "PENDING", "DENIED", "OVERTURNED"]) {
    assert(page.includes(label), `shows ${label}`);
  }
  assert(/OVERTURNED<\/span>[^]*?>88<\/span>[^]*?&rarr;[^]*?>96<\/span>/.test(page), "a partial overturn shows its score shift 88 → 96");
});

Deno.test("REQ-060: an audit overturned to 100% passes, leaves Failed Audits and lists under Overturned Appeals in its card", () => {
  const groups = buildDigest(appealWeek(), APPEAL_FAILS);
  const m = groups[0].members[0];
  assertEquals(m.failed, 4, "na, pend, deny, part — the 100% overturn is a pass");
  assertEquals(m.passed, 2);
  assert(!m.failedAudits.some((a) => a.findingId === "full"), "not a failed audit any more");
  assertEquals(m.overturnedAudits.map((a) => a.findingId), ["full"]);
  assertEquals(m.overturnedAudits[0].appeal, { decision: "overturned", before: 92, after: 100 });
  assertEquals(m.overturnedAudits[0].overturnedCategories, ["TimeShare Owner", "Age"]);

  const page = renderDigestPage(groups, OPTS, LINKS);
  const card = page.slice(page.indexOf('id="tm-aubri-long"'));
  assert(card.includes("Overturned Appeals (1)"), "the card has its own overturned list");
  assert(card.indexOf("Overturned Appeals (1)") > card.indexOf("Failed Audits"), "below the failed audits");
  assert(card.includes("https://qb.example/527323"), "the overturned audit is itemised");
  assert(/<s[^>]*>TimeShare Owner<\/s>/.test(card) && /<s[^>]*>Age<\/s>/.test(card), "its overturned categories are struck through");
  assert(/>92<\/span>[^]*?&rarr;[^]*?>100<\/span>/.test(card), "with the score shift 92 → 100");

  const email = renderDigestEmail(groups, OPTS);
  assert(!email.includes("Overturned Appeals"), "the email lists only the failing audits");
  assert(!email.includes("527323"), "the overturned audit is not itemised in the email");
});

Deno.test("REQ-059: a partial overturn's overturned categories are struck through next to the ones still failing", () => {
  const page = renderDigestPage(buildDigest(appealWeek(), APPEAL_FAILS), OPTS, LINKS);
  assert(/MCC Disclosed[^<]*<s[^>]*>Age<\/s>/.test(page), "MCC Disclosed still fails; Age was overturned");
});

Deno.test("REQ-060: a team member whose only fail was overturned still shows the overturned list", () => {
  const groups = buildDigest([section("GS MB", [
    row({ voName: "Bryan Lopez", findingId: "o1", recordId: "555", score: 100, appealStatus: "complete", appealOutcome: "granted", appealScoreBefore: 96, appealScoreAfter: 100, overturnedCategories: ["Travel Dates"] }),
  ])], new Map());
  const m = groups[0].members[0];
  assertEquals(m.failed, 0);
  const page = renderDigestPage(groups, OPTS, LINKS);
  assert(page.includes("Overturned Appeals (1)"));
  assert(page.includes("1 overturned"), "the collapsed summary line says so");
});

Deno.test("REQ-058 AMENDMENT: the appeal line is set small (13px), below the 16px Results headline, in the email and the full report", () => {
  const groups = buildDigest(appealWeek(), APPEAL_FAILS);
  for (const [where, html] of [["email", renderDigestEmail(groups, OPTS)], ["page", renderDigestPage(groups, OPTS, LINKS)]]) {
    const m = html.match(/font-size:(\d+)px;[^>]*>Appealed:/);
    assert(m, `${where}: the appeal line carries its own font size`);
    assertEquals(m![1], "13", `${where}: 13px`);
  }
});

Deno.test("REQ-060 AMENDMENT: Failed Audits and Overturned Appeals share one fixed column layout, so their columns line up", () => {
  const page = renderDigestPage(buildDigest(appealWeek(), APPEAL_FAILS), OPTS, LINKS);
  const card = page.slice(page.indexOf('id="tm-aubri-long"'));
  const tables = [...card.matchAll(/<table[^>]*table-layout:fixed[^>]*>(<colgroup>.*?<\/colgroup>)/g)].map((m) => m[1]);
  assertEquals(tables.length, 2, "both tables use a fixed layout with explicit columns");
  assertEquals(tables[0], tables[1], "the same column widths");
});

Deno.test("REQ-058 AMENDMENT 2: the full report's Results/appeal line is an email-safe table with a gap, not a flex row", () => {
  const page = renderDigestPage(buildDigest(appealWeek(), APPEAL_FAILS), OPTS, LINKS);
  const summary = page.slice(page.indexOf("Results:") - 600, page.indexOf("Appealed:") + 80);
  assert(!summary.includes("display:flex"), "no flexbox — mail clients drop its spacing and the two run together");
  assert(/<td[^>]*padding:0 16px 0 0;[^>]*>Results:/.test(summary), "Results sits in its own cell with 16px of space to its right");
  assert(/<td[^>]*align="right"[^>]*>Appealed:/.test(summary), "the appeal numbers sit in a right-aligned cell");
});

Deno.test("REQ-060 AMENDMENT 2: every card's summary puts name, score and failed count in fixed-width slots so they line up down the page", () => {
  const page = renderDigestPage(buildDigest([section("GS MB", [
    row({ voName: "Aubri Long", findingId: "a", score: 96 }),
    row({ voName: "Bryan Lopez", findingId: "b", score: 92 }),
  ])], new Map([["a", ["Age"]], ["b", ["Age"]]])), OPTS, LINKS);
  const slots = [...page.matchAll(/<summary[^>]*>([^]*?)<\/summary>/g)].map((m) =>
    [...m[1].matchAll(/<span style="display:inline-block;width:(\d+)px;/g)].map((w) => w[1]).join(","));
  assertEquals(slots.length, 2);
  assertEquals(slots[0], slots[1], "the same slot widths on every card");
  assertEquals(slots[0].split(",").length, 3, "name, score, failed count");
});
