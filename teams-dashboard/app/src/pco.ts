// Planning Center Services → Sunday slides. Every hour the app looks at the last and the next Celebration plan,
// takes the presentation files attached to the message item ("Message", "Predigt") or to the plan itself,
// and copies new or changed ones into the files table, so social media finds them on their board.
import { q, one } from "./db.ts";
import { cfg } from "./config.ts";
import { FILE_MAX, notifySlides } from "./files.ts";

const API = "https://api.planningcenteronline.com/services/v2";
const EXT: Record<string, string> = {
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ppt: "application/vnd.ms-powerpoint",
  key: "application/vnd.apple.keynote", pdf: "application/pdf", odp: "application/vnd.oasis.opendocument.presentation",
};
export const MESSAGE_ITEM = /message|messages|predigt|botschaft|sermon|evangelium/i;

type Creds = { appId: string; secret: string; serviceType?: string };
let creds: Creds | null = null;
export async function loadPco() { const r = await one<{ value: string }>("select value from app_settings where key = 'pco'"); creds = r?.value ? JSON.parse(r.value) : null; }
export const pcoStatus = () => ({ set: !!creds, hint: creds ? "…" + creds.appId.slice(-4) : "", serviceType: creds?.serviceType || "" });
export async function savePco(c: Creds, userId: number) {
  await q(`insert into app_settings (key, value, updated_by) values ('pco', $1, $2) on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [JSON.stringify(c), userId]);
  creds = c;
}
export async function removePco() { await q("delete from app_settings where key = 'pco'"); creds = null; }

async function api(path: string, c: Creds, init?: RequestInit): Promise<any> {
  const r = await fetch(path.startsWith("http") ? path : API + path, { ...init, headers: { Authorization: "Basic " + Buffer.from(`${c.appId}:${c.secret}`).toString("base64"), "content-type": "application/json", ...(init?.headers || {}) }, signal: AbortSignal.timeout(30_000) });
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error("pco auth"), { code: "key_rejected" });
  if (!r.ok) throw Object.assign(new Error("pco " + r.status + " " + path), { code: "unavailable" });
  return r.json();
}
async function all(path: string, c: Creds) { const out: any[] = []; let next: string | null = path; let n = 0;
  while (next && n++ < 10) { const j = await api(next, c); out.push(...(j.data || [])); next = j.links?.next || null; } return out; }

/** Finds the service type: the saved id, or the one called "Celebration", or the first. */
async function serviceType(c: Creds) {
  if (c.serviceType) return c.serviceType;
  const st = await all("/service_types?per_page=100", c);
  const pick = st.find(s => /celebration|sonntag|sunday/i.test(s.attributes?.name || "")) || st[0];
  if (!pick) throw Object.assign(new Error("no service type"), { code: "not_found" });
  return String(pick.id);
}
const localDate = (iso: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: cfg.tz }).format(new Date(iso));

/** Which attachments of a plan are the message slides. Exported for the test. */
export function pickSlides(atts: any[], messageItemIds: Set<string>, messageMediaIds: Set<string>) {
  return atts.filter(a => {
    const at = a.attributes || {}, ext = String(at.filename || "").split(".").pop()!.toLowerCase();
    if (!EXT[ext]) return false;
    const type = at.attachable_type || a.relationships?.attachable?.data?.type, id = String(a.relationships?.attachable?.data?.id || "");
    if (type === "Plan") return true;
    if (type === "Item") return messageItemIds.has(id);
    if (type === "Media") return messageMediaIds.has(id);
    return false; // song charts, arrangements and keys are not message slides
  });
}

export async function syncSlides(): Promise<{ checked: number; added: string[]; updated: string[] }> {
  const c = creds; if (!c) return { checked: 0, added: [], updated: [] };
  const st = await serviceType(c), res = { checked: 0, added: [] as string[], updated: [] as string[] };
  const plans = [...(await api(`/service_types/${st}/plans?filter=past&order=-sort_date&per_page=1`, c)).data || [],
                 ...(await api(`/service_types/${st}/plans?filter=future&order=sort_date&per_page=2`, c)).data || []];
  for (const p of plans) {
    const week = localDate(p.attributes.sort_date); res.checked++;
    const items = await all(`/service_types/${st}/plans/${p.id}/items?per_page=100&include=media`, c);
    const msg = items.filter(i => MESSAGE_ITEM.test(i.attributes?.title || ""));
    const itemIds = new Set(msg.map(i => String(i.id))), mediaIds = new Set(msg.flatMap(i => (i.relationships?.media?.data || []).map((m: any) => String(m.id))));
    const atts = pickSlides(await all(`/service_types/${st}/plans/${p.id}/all_attachments?per_page=100`, c), itemIds, mediaIds);
    for (const a of atts) {
      const at = a.attributes, upd = String(at.updated_at || at.created_at || ""), name = String(at.filename).slice(0, 120);
      if (at.file_size && at.file_size > FILE_MAX) continue;
      const have = await one<{ pco_updated: string }>("select pco_updated from files where pco_id = $1", [String(a.id)]);
      if (have && have.pco_updated === upd) continue;
      const open = await api(`/attachments/${a.id}/open`, c, { method: "POST", body: "{}" });
      const url = open?.data?.attributes?.attachment_url; if (!url) continue;
      const r = await fetch(url, { signal: AbortSignal.timeout(120_000) }); if (!r.ok) continue;
      const bytes = Buffer.from(await r.arrayBuffer()); if (!bytes.length || bytes.length > FILE_MAX) continue;
      const mime = EXT[name.split(".").pop()!.toLowerCase()];
      if (have) { await q("update files set bytes = $2, name = $3, mime = $4, week = $5, pco_updated = $6, created_at = now() where pco_id = $1", [String(a.id), bytes, name, mime, week, upd]); res.updated.push(name); }
      else { await q(`insert into files (id, week, kind, name, mime, bytes, source, pco_id, pco_updated) values ($1,$2,'slides',$3,$4,$5,'pco',$6,$7)`,
        [Buffer.from(String(a.id) + week).toString("base64url").slice(0, 16) + Math.random().toString(36).slice(2, 6), week, name, mime, bytes, String(a.id), upd]); res.added.push(name); }
      await notifySlides(week, name, "Planning Center", "", !!have);
    }
  }
  return res;
}
