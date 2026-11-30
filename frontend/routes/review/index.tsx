/** Review queue page — split layout with verdict panel + transcript.
 *  No sidebar — matches prod, which gives the queue the full viewport. */
import { define } from "../../lib/define.ts";
import { Layout } from "../../components/Layout.tsx";
import { VerdictPanel } from "../../components/VerdictPanel.tsx";
import { TranscriptPanel } from "../../components/TranscriptPanel.tsx";
import { apiFetch } from "../../lib/api.ts";
import type { ReviewItem } from "../../components/VerdictPanel.tsx";
import HotkeyHandler from "../../islands/HotkeyHandler.tsx";
import SoundEngine from "../../islands/SoundEngine.tsx";
import TranscriptInteractive from "../../islands/TranscriptInteractive.tsx";
import QueueModals from "../../islands/QueueModals.tsx";
import BottomBar from "../../islands/BottomBar.tsx";
import DecideEffects from "../../islands/DecideEffects.tsx";
import ReviewTiming from "../../islands/ReviewTiming.tsx";

interface BufferResponse {
  buffer: ReviewItem[];
  remaining: number;
  retry?: boolean;
  fullBuffer?: ReviewItem[];
  decisions?: Record<string, "confirm" | "flip">;
}

export default define.page(async function ReviewQueue(ctx) {
  const user = ctx.state.user!;
  // Fetch reviewer's saved type preference so the backend's allowedTypes
  // filter actually applies. Empty string = no preference (= match all).
  let typesCsv = "";
  try {
    const cfg = await apiFetch<{ allowedTypes?: ("date-leg" | "package")[] }>(
      `/review/api/settings?email=${encodeURIComponent(user.email)}`, ctx.req,
    );
    const at = cfg?.allowedTypes ?? [];
    // Only forward the filter when it's a non-empty PROPER subset (i.e.
    // the reviewer actually narrowed it). An empty array or all-types
    // saved preference both mean "no filter".
    if (at.length > 0 && at.length < 2) typesCsv = at.join(",");
  } catch (e) { console.error("Failed to load reviewer config:", e); }
  let data: BufferResponse = { buffer: [], remaining: 0, retry: true };
  try {
    data = await apiFetch<BufferResponse>(
      `/review/api/next?reviewer=${encodeURIComponent(user.email)}&types=${encodeURIComponent(typesCsv)}`,
      ctx.req,
    );
  } catch (e) {
    console.error("Failed to load review queue:", e);
    data = { buffer: [], remaining: 0, retry: true };
  }
  const buffer = data.buffer ?? [];
  const fullBuffer = data.fullBuffer ?? [];
  const decisions = data.decisions ?? {};
  const item = buffer[0] ?? null;
  const pillBuffer = fullBuffer.length > 0 ? fullBuffer : buffer;
  const currentIndex = item
    ? Math.max(0, pillBuffer.findIndex((b) => b.questionIndex === item.questionIndex))
    : 0;
  // If the initial claim came back empty WITH a retry signal, queue the
  // polling fragment as the initial #queue-content content so reviewers
  // see "Loading next…" instead of the misleading "All caught up" empty
  // state. Without this, every transient lock-contention or FS hiccup on
  // first page load looked like an empty queue with no recovery.
  const showRetryPlaceholder = !item && !!data.retry;
  const retryQs = `reviewer=${encodeURIComponent(user.email)}&types=${encodeURIComponent(typesCsv)}&retry=0`;

  return (
    <Layout title="Review Queue" section="review" user={user} hideSidebar>
      <HotkeyHandler mode="review" />
      <SoundEngine />
      <DecideEffects />
      <ReviewTiming />
      {/* TranscriptInteractive lives OUTSIDE #queue-content so its mount
          survives every HTMX swap of the queue panel. See island header. */}
      <TranscriptInteractive />
      <div class="queue-layout" id="queue-content" data-mode="review" data-allowed-types={typesCsv} data-reviewer={user.email}>
        {showRetryPlaceholder ? (
          <div
            class="queue-left"
            hx-get={`/api/review/next-fragment?${retryQs}`}
            hx-trigger="load delay:1s"
            hx-target="#queue-content"
            hx-swap="innerHTML"
            style="padding:24px;text-align:center;color:var(--text-dim);font-size:12px;"
          >
            Loading next…
          </div>
        ) : (
          <div class="queue-left">
            <VerdictPanel
              item={item}
              buffer={pillBuffer}
              currentIndex={currentIndex}
              mode="review"
              remaining={data.remaining}
              email={user.email}
              combo={0}
              decisions={decisions}
              allowedTypesCsv={typesCsv}
            />
          </div>
        )}
        <div class="queue-right">
          <TranscriptPanel transcript={item?.transcript} snippet={item?.snippet} />
        </div>
      </div>
      <BottomBar mode="review" email={user.email} initialFindingId={item?.findingId ?? null} />
      <QueueModals />
    </Layout>
  );
});
