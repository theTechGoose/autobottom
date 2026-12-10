/** Pure half of the nightly reviewer snapshot (REQ-069): the Eastern calendar
 *  day it covers and the per-reviewer rows it freezes. No I/O, no path aliases,
 *  so the frontend unit lane can import it directly. */

import { cadence } from "../../../../review/domain/business/reviewer-cadence/mod.ts";

/** The snapshot's day starts and ends at Eastern midnight, same as the weekly
 *  sheets and email reports — never on the server's UTC clock. */
export const SNAPSHOT_TZ = "America/New_York";

export interface SnapshotEntry {
  reviewedBy?: string;
  completedAt: number;
}

export interface SnapshotRow {
  teamMember: string;
  /** Audits this reviewer finished in the day. */
  count: number;
  /** Mean gap between consecutive completions that day (breaks > 15 min
   *  dropped); null when the day gave no in-session gap. */
  avgHandleMs: number | null;
  /** avgHandleMs as m:ss — "" when null. */
  averageTime: string;
}

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: SNAPSHOT_TZ,
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
  hourCycle: "h23",
});

function wall(ms: number): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second };
}

/** Eastern wall clock minus UTC, in ms, at instant `ms`. */
function offsetAt(ms: number): number {
  const w = wall(ms);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000;
}

/** UTC instant of Eastern 00:00 on y-mo-d. Two passes settle DST. */
function easternMidnight(y: number, mo: number, d: number): number {
  const naive = Date.UTC(y, mo - 1, d);
  const first = naive - offsetAt(naive);
  return naive - offsetAt(first);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "YYYY-MM-DD" of the Eastern calendar day containing `ms`. */
export function etDayKey(ms: number): string {
  const w = wall(ms);
  return `${w.y}-${pad(w.mo)}-${pad(w.d)}`;
}

/** The Eastern day before the one containing `now`. */
export function previousEtDay(now: number): string {
  const w = wall(now);
  const cal = new Date(Date.UTC(w.y, w.mo - 1, w.d));
  cal.setUTCDate(cal.getUTCDate() - 1);
  return `${cal.getUTCFullYear()}-${pad(cal.getUTCMonth() + 1)}-${pad(cal.getUTCDate())}`;
}

/** [from, to] in epoch ms: Eastern 00:00:00.000 through 23:59:59.999. */
export function etDayWindow(dayKey: string): { from: number; to: number } {
  const [y, mo, d] = dayKey.split("-").map(Number);
  const next = new Date(Date.UTC(y, mo - 1, d));
  next.setUTCDate(next.getUTCDate() + 1);
  return {
    from: easternMidnight(y, mo, d),
    to: easternMidnight(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate()) - 1,
  };
}

/** m:ss — "1:34", "0:26", "12:05". "" for null. */
export function fmtMinSec(ms: number | null): string {
  if (ms == null) return "";
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** One row per reviewer with work inside the window. Only emails in
 *  `reviewers` count — judges and admins (whose pencil-flips stamp them as
 *  reviewedBy) are left out. Most audits first, then by email. */
export function buildSnapshotRows(
  entries: SnapshotEntry[],
  reviewers: Set<string>,
  window: { from: number; to: number },
): SnapshotRow[] {
  const by = new Map<string, number[]>();
  for (const e of entries) {
    const who = e.reviewedBy;
    if (!who || !reviewers.has(who)) continue;
    if (e.completedAt < window.from || e.completedAt > window.to) continue;
    const list = by.get(who) ?? [];
    list.push(e.completedAt);
    by.set(who, list);
  }
  const rows: SnapshotRow[] = [];
  for (const [teamMember, ts] of by) {
    const c = cadence(ts);
    const avgHandleMs = c.handled ? c.avgHandleMs : null;
    rows.push({ teamMember, count: ts.length, avgHandleMs, averageTime: fmtMinSec(avgHandleMs) });
  }
  return rows.sort((a, b) => b.count - a.count || a.teamMember.localeCompare(b.teamMember));
}

/** One `audits_completed` row per Team Member (REQ-070):
 *  Date | Team Member | Count | Average Time — the tab's column order. */
export function sheetRows(snapshot: { date: string; rows: SnapshotRow[] }): (string | number)[][] {
  return snapshot.rows.map((r) => [snapshot.date, r.teamMember, r.count, r.averageTime]);
}
