// Image library: generate pictures from a description (OpenAI) or upload them, keep them for reuse all year.
// Everyone signed in can see and download them; people with a studio role and staff can add, edit and delete.
import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import type { Env, User } from "./auth.ts";
import { q, one } from "./db.ts";
import { imageKey, imageModel } from "./settings.ts";

export const media = new Hono<Env>();
const MAX = 1_500_000;
const TYPES = new Set(["image/webp", "image/jpeg", "image/png"]);
const SIZES: Record<string, string> = { square: "1024x1024", wide: "1536x1024", tall: "1024x1536" };
const newId = () => randomBytes(12).toString("base64url");
const clip = (x: unknown, n: number) => String(x ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** Studio people (newsletter, social media, YouTube) and staff/admins may add pictures. */
async function canEdit(u: User) {
  if (u.role === "admin" || u.role === "staff") return true;
  if (!u.person_id) return false;
  const p = await one<{ studio: string }>("select data->>'studio' as studio from documents where collection = 'people' and id = $1", [u.person_id]);
  return !!p?.studio;
}
const row = (r: any) => ({ id: r.id, mime: r.mime, title: r.title, tags: r.tags, prompt: r.prompt, source: r.source, width: r.width, height: r.height, person: r.person_id, at: new Date(r.created_at).getTime(), size: +r.size });

media.get("/api/media", async c => c.json((await q("select id, mime, title, tags, prompt, source, width, height, person_id, created_at, octet_length(bytes) as size from media order by created_at desc limit 500")).map(row)));
media.get("/api/media/:id", async c => {
  const r = await one<{ mime: string; bytes: Buffer; title: string }>("select mime, bytes, title from media where id = $1", [c.req.param("id")]);
  if (!r) return c.json({ code: "not_found" }, 404);
  const ext = r.mime.split("/")[1].replace("jpeg", "jpg"), name = (clip(r.title, 60).replace(/[^\wäöüÄÖÜß -]/g, "").replace(/\s+/g, "-") || "bild") + "." + ext;
  return c.body(new Uint8Array(r.bytes), 200, { "content-type": r.mime, "cache-control": "private, max-age=31536000, immutable",
    ...(c.req.query("download") ? { "content-disposition": `attachment; filename="${encodeURIComponent(name)}"` } : {}) });
});

async function save(u: User, mime: string, bytes: Buffer, meta: { title: string; tags: string; prompt: string; source: string; width?: number; height?: number }) {
  const id = newId();
  await q(`insert into media (id, mime, bytes, title, tags, prompt, source, width, height, created_by, person_id) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, mime, bytes, meta.title, meta.tags, meta.prompt, meta.source, meta.width || null, meta.height || null, u.id, u.person_id]);
  return row({ id, mime, ...meta, person_id: u.person_id, created_at: new Date(), size: bytes.length });
}

media.post("/api/media", async c => {
  const u = c.get("user"); if (!(await canEdit(u))) return c.json({ code: "forbidden" }, 403);
  const b = await c.req.json().catch(() => ({}));
  const mime = String(b.mime || ""), bytes = Buffer.from(String(b.data || ""), "base64");
  if (!TYPES.has(mime) || !bytes.length) return c.json({ code: "invalid_argument" }, 400);
  if (bytes.length > MAX) return c.json({ code: "too_large" }, 413);
  return c.json(await save(u, mime, bytes, { title: clip(b.title, 120), tags: clip(b.tags, 200), prompt: "", source: "upload", width: +b.width || 0, height: +b.height || 0 }));
});

/** Brand frame added to every description, so pictures fit together. */
// Hey Church communication palette (Kommunikationselemente, Dec 2026): Coral leads, Natural Beige is the house ground, one colour per dimension.
const DIMCOL: Record<string, string> = { follow: "coral orange (#FF755D)", relate: "indigo blue (#133666)", serve: "pine green (#004A5B)", share: "carmine red (#E81239)", give: "violet purple (#6D3376)", kids: "indian yellow (#FF982B)" };
const brand = (dim: string) => "Warm, hopeful, modern photographic style for a young, diverse church in Hamburg, Germany. Natural light, real people of mixed ages and backgrounds, authentic not staged. "
  + (DIMCOL[dim] ? `Colour accent: ${DIMCOL[dim]}, with soft natural beige (#F5DEDA) tones. ` : "Colour accents: coral orange (#FF755D) and soft natural beige (#F5DEDA). ")
  + "No text, no letters, no logos, no watermarks in the image.";

media.post("/api/media/generate", async c => {
  const u = c.get("user"); if (!(await canEdit(u))) return c.json({ code: "forbidden" }, 403);
  const key = imageKey(); if (!key) return c.json({ code: "images_disabled" }, 503);
  const b = await c.req.json().catch(() => ({}));
  const desc = clip(b.prompt, 1500); if (desc.length < 8) return c.json({ code: "invalid_argument" }, 400);
  const size = SIZES[b.format] || SIZES.square, [w, h] = size.split("x").map(Number);
  const prompt = (b.brand === false ? "" : brand(String(b.dim || "")) + "\n\n") + "Picture: " + desc;
  let r: Response;
  try {
    r = await fetch("https://api.openai.com/v1/images/generations", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: imageModel(), prompt, size, quality: "medium", output_format: "webp", output_compression: 82, n: 1 }),
      signal: AbortSignal.timeout(180_000),
    });
  } catch { return c.json({ code: "unavailable" }, 502); }
  if (!r.ok) {
    const t = await r.text().catch(() => ""); let msg = ""; try { msg = JSON.parse(t)?.error?.message || ""; } catch {}
    console.error("images", r.status, msg.slice(0, 300));
    const code = /billing|quota|credit/i.test(msg) ? "no_credit" : r.status === 401 ? "key_rejected" : /safety|moderation|policy/i.test(msg) ? "refused" : /model/i.test(msg) ? "model_unavailable" : "unavailable";
    return c.json({ code, detail: msg.slice(0, 200) }, 502);
  }
  const j: any = await r.json().catch(() => null), b64 = j?.data?.[0]?.b64_json;
  if (!b64) return c.json({ code: "unavailable" }, 502);
  const bytes = Buffer.from(b64, "base64");
  return c.json(await save(u, "image/webp", bytes, { title: clip(b.title, 120) || clip(desc, 60), tags: clip(b.tags, 200), prompt: desc, source: "generated", width: w, height: h }));
});

media.patch("/api/media/:id", async c => {
  const u = c.get("user"); if (!(await canEdit(u))) return c.json({ code: "forbidden" }, 403);
  const b = await c.req.json().catch(() => ({}));
  await q("update media set title = coalesce($2, title), tags = coalesce($3, tags) where id = $1", [c.req.param("id"), b.title == null ? null : clip(b.title, 120), b.tags == null ? null : clip(b.tags, 200)]);
  return c.json({ ok: true });
});
media.delete("/api/media/:id", async c => {
  const u = c.get("user"); if (!(await canEdit(u))) return c.json({ code: "forbidden" }, 403);
  const r = await one<{ created_by: number }>("select created_by from media where id = $1", [c.req.param("id")]);
  if (!r) return c.json({ code: "not_found" }, 404);
  if (r.created_by !== u.id && u.role !== "admin" && u.role !== "staff") return c.json({ code: "forbidden" }, 403);
  await q("delete from media where id = $1", [c.req.param("id")]);
  return c.json({ ok: true });
});
