/** Reviewer cadence — handle time measured as the gap between one reviewer's
 *  consecutive audit completions. Pure; shared by the Reviewer Leaderboard and
 *  the nightly reviewer snapshot (REQ-069) so the two can never disagree.
 *
 *  A gap longer than BREAK_MS is a break, not work, and is dropped. The first
 *  audit after a break has no gap, so `handled` is always below the audit count. */

export const BREAK_MS = 15 * 60_000;

export interface Cadence {
  /** Audits with an in-session gap before them. */
  handled: number;
  /** Σ in-session gaps. */
  activeMs: number;
  /** Mean in-session gap; 0 when there is none. */
  avgHandleMs: number;
  medianHandleMs: number;
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

/** Cadence over one reviewer's completion timestamps (any order). */
export function cadence(completedAts: number[]): Cadence {
  const ts = [...completedAts].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < ts.length; i++) {
    const g = ts[i] - ts[i - 1];
    if (g > 0 && g <= BREAK_MS) gaps.push(g);
  }
  const activeMs = gaps.reduce((s, x) => s + x, 0);
  return {
    handled: gaps.length,
    activeMs,
    avgHandleMs: gaps.length ? Math.round(activeMs / gaps.length) : 0,
    medianHandleMs: median(gaps),
  };
}
