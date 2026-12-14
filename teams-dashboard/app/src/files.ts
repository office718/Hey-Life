// Sunday slides: the PowerPoint of each Celebration, so social media can prepare the week's posts.
// Everyone signed in can list and download. Staff, admins and studio people (social media, YouTube) can upload and delete.
import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import type { Env, User } from "./auth.ts";
import { q, one } from "./db.ts";
import { addNote } from "./notify.ts";

export const files = new Hono<Env>();
export const FILE_MAX = 80 * 1024 * 1024;
const EXT: Record<string, string> = {
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ppt: "application/vnd.ms-powerpoint",
  key: "application/vnd.apple.keynote", pdf: "application/pdf", odp: "application/vnd.oasis.opendocument.presentation",
};
const isWeek = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const cleanName = (s: string) => String(s || "").replace(/[\/\\\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);

async function canUpload(u: User) {
  if (u.role === "admin" || u.role === "staff") return true;
  if (!u.person_id) return false;
  const p = await one<{ studio: string }>("select data->>'studio' as studio from documents where collection = 'people' and id = $1", [u.person_id]);
  return !!p?.studio;
}
/** Social media hears that slides for a Sunday are there (or a new version). */
export async function notifySlides(week: string, name: string, who: string, from: string, again: boolean) {
  const [, m, d] = week.split("-");
  const studio = await q<{ id: string }>("select id from documents where collection = 'people' and data->>'studio' = 'social'");
  for (const p of studio) if (p.id !== from) await addNote({ to: p.id, kind: "request", from,
    text: again ? `Neue Version der Folien für Sonntag ${d}.${m}. (${who}): ${name}` : `${who || "Jemand"} hat die Folien für Sonntag ${d}.${m}. bereitgestellt: ${name}` }).catch(e => console.error("files note", e));
}
const row = (r: any) => ({ id: r.id, week: r.week, kind: r.kind, name: r.name, mime: r.mime, size: +r.size, person: r.person_id, source: r.source || "upload", at: new Date(r.created_at).getTime() });

files.get("/api/files", async c => {
  const wk = c.req.query("week") || "";
  const rows = isWeek(wk)
    ? await q("select id, week, kind, name, mime, person_id, source, created_at, octet_length(bytes) as size from files where week = $1 order by created_at desc", [wk])
    : await q("select id, week, kind, name, mime, person_id, source, created_at, octet_length(bytes) as size from files order by week desc, created_at desc limit 200");
  return c.json(rows.map(row));
});
files.get("/api/files/:id", async c => {
  const r = await one<{ name: string; mime: string; bytes: Buffer }>("select name, mime, bytes from files where id = $1", [c.req.param("id")]);
  if (!r) return c.json({ code: "not_found" }, 404);
  return c.body(new Uint8Array(r.bytes), 200, { "content-type": r.mime, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(r.name)}`, "cache-control": "private, no-store" });
});
/** The body is the file itself; week and name come in the query. */
files.post("/api/files", async c => {
  const u = c.get("user"); if (!(await canUpload(u))) return c.json({ code: "forbidden" }, 403);
  const week = c.req.query("week") || "", name = cleanName(c.req.query("name") || ""), ext = name.split(".").pop()!.toLowerCase();
  if (!isWeek(week) || !name || !EXT[ext]) return c.json({ code: "invalid_argument" }, 400);
  const bytes = Buffer.from(await c.req.arrayBuffer());
  if (!bytes.length) return c.json({ code: "invalid_argument" }, 400);
  if (bytes.length > FILE_MAX) return c.json({ code: "too_large" }, 413);
  const id = randomBytes(12).toString("base64url");
  await q("insert into files (id, week, kind, name, mime, bytes, created_by, person_id) values ($1,$2,'slides',$3,$4,$5,$6,$7)", [id, week, name, EXT[ext], bytes, u.id, u.person_id]);
  const who = u.person_id ? (await one<{ name: string }>("select data->>'name' as name from documents where collection = 'people' and id = $1", [u.person_id]))?.name || "" : "";
  await notifySlides(week, name, who, u.person_id || "", false);
  return c.json(row({ id, week, kind: "slides", name, mime: EXT[ext], size: bytes.length, person_id: u.person_id, created_at: new Date() }));
});
files.delete("/api/files/:id", async c => {
  const u = c.get("user"); if (!(await canUpload(u))) return c.json({ code: "forbidden" }, 403);
  const r = await one<{ created_by: number }>("select created_by from files where id = $1", [c.req.param("id")]);
  if (!r) return c.json({ code: "not_found" }, 404);
  if (r.created_by !== u.id && u.role !== "admin" && u.role !== "staff") return c.json({ code: "forbidden" }, 403);
  await q("delete from files where id = $1", [c.req.param("id")]);
  return c.json({ ok: true });
});
