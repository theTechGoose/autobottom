/** POST: the dashboard's Delete — nullify an audit (REQ-065). The audit stays
 *  in Firestore and its emailed report link shows it NULLIFIED, but it leaves
 *  every index, report and view. Returns a small status message. */
import { define } from "../../../../lib/define.ts";
import { apiPost } from "../../../../lib/api.ts";

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export const handler = define.handlers({
  async POST(ctx) {
    const form = await ctx.req.formData();
    const id = ((form.get("id") as string) ?? "").trim();
    if (!id) return html(`<span style="color:var(--red);">Enter a finding ID</span>`);
    try {
      const res = await apiPost<{ ok?: boolean; error?: string }>("/admin/nullify-finding", ctx.req, { findingId: id });
      if (!res.ok) return html(`<span style="color:var(--red);">Delete failed: ${esc(res.error ?? "unknown error")}</span>`);
      return html(`<span style="color:var(--green);">Nullified ${esc(id)} — removed from every report, still in Firestore; its report link shows NULLIFIED.</span>`);
    } catch (e) {
      return html(`<span style="color:var(--red);">Delete failed: ${esc((e as Error).message)}</span>`);
    }
  },
});
