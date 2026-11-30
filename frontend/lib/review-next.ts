/** Rules for the review queue's "load the next audit" fragment
 *  (routes/api/review/next-fragment.tsx). */

/** The reviewer to claim for: the one the caller named, else the logged-in
 *  user. Next Audit can arrive with a blank `reviewer` (the panel that held
 *  the email was swapped out), and the queue must still claim for whoever is
 *  logged in rather than ask the API for nobody (REQ-063). */
export function resolveReviewer(param: string | null | undefined, sessionEmail: string | undefined): string {
  return (param ?? "").trim() || sessionEmail || "";
}

export type NextOutcome = "item" | "retry" | "error" | "empty";

/** What a `/review/api/next` answer means. Only a real empty claim is
 *  "All caught up"; a refusal (`{ error }`) is an error (REQ-064). */
export function nextOutcome(resp: { error?: unknown; buffer?: unknown[]; retry?: boolean; remaining?: number }): NextOutcome {
  if (resp.error) return "error";
  if ((resp.buffer ?? []).length > 0) return "item";
  if (resp.retry) return "retry";
  return "empty";
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The panel shown when the next audit could not be loaded — never the empty
 *  state, so a failure can't pass for an empty queue (REQ-064). */
export function nextErrorPanel(message: string, retryUrl: string): string {
  return `<div class="queue-left"><div class="verdict-panel"><div class="verdict-caught-up verdict-next-error">
    <h2>Couldn't load the next audit</h2>
    <p>${esc(message)}</p>
    <div class="verdict-caught-up-actions">
      <a href="/review/dashboard" class="verdict-caught-up-link">&larr; Dashboard</a>
      <button type="button" class="verdict-caught-up-link" hx-get="${esc(retryUrl)}" hx-target="#queue-content" hx-swap="innerHTML">Retry</button>
    </div>
  </div></div></div><div class="queue-right"></div>`;
}
