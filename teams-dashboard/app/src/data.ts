// The data API the dashboard uses: one endpoint per collection, filtered by src/access.ts.
import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import type { Env, User } from "./auth.ts";
import { audit } from "./audit.ts";
import { q, one } from "./db.ts";
import { COLLECTIONS, context, filterRead, checkWrite, type Doc } from "./access.ts";
import { changed } from "./realtime.ts";
import { onNoteCreated, onTaskAssigned, onLiveStarted } from "./notify.ts";

export const data = new Hono<Env>();
const known = new Set<string>(COLLECTIONS);
export const newId = () => { const a = "abcdefghijklmnopqrstuvwxyz0123456789", b = randomBytes(20); let s = ""; for (const x of b) s += a[x % 36]; return s; };
const clean = (d: any) => { const o = { ...(d || {}) }; delete o.id; return o; };
const tooBig = (d: unknown) => JSON.stringify(d).length > 200_000;

data.use("/api/data/:col/*", async (c, next) => known.has(c.req.param("col")) ? next() : c.json({ code: "not_found" }, 404));
data.use("/api/data/:col", async (c, next) => known.has(c.req.param("col")) ? next() : c.json({ code: "not_found" }, 404));

data.get("/api/data/:col", async c => {
  const col = c.req.param("col"), ctx = await context(c.get("user"));
  const rows = await q<{ id: string; data: any }>("select id, data from documents where collection = $1 order by created_at", [col]);
  return c.json(await filterRead(ctx, col, rows.map(r => ({ ...r.data, id: r.id }))));
});

export type WriteResult = { ok: true; id: string } | { ok: false; status: 400 | 403 | 404 | 409 | 413; code: string; message?: string };

/** One write with the app's permission rules, notifications and write log. Used by the data API and the MCP server. */
export async function writeDoc(user: User, source: "app" | "mcp", op: "create" | "set" | "update" | "delete", col: string, id: string, data: any): Promise<WriteResult> {
  const res = await doWrite(user, op, col, id, data);
  await audit({ user, source, action: op, collection: col, docId: id, outcome: res.ok ? "ok" : "rejected", detail: res.ok ? undefined : { code: res.code, ...(res.message ? { message: res.message } : {}) } });
  return res;
}

async function doWrite(user: User, op: "create" | "set" | "update" | "delete", col: string, id: string, data: any): Promise<WriteResult> {
  if (!known.has(col)) return { ok: false, status: 404, code: "not_found" };
  if (!/^[\w\-.:@+]{1,200}$/.test(id)) return { ok: false, status: 400, code: "invalid_argument" };
  const ctx = await context(user);
  const row = await one<{ data: any }>("select data from documents where collection = $1 and id = $2", [col, id]);
  const before: Doc | null = row ? { ...row.data, id } : null;
  if ((op === "update" || op === "delete") && !before) return { ok: false, status: 404, code: "not_found" };
  if (op === "create" && before) return { ok: false, status: 409, code: "already_exists" };
  const incoming = clean(data);
  if (op !== "delete" && tooBig(incoming)) return { ok: false, status: 413, code: "too_large" };
  // update = top-level merge, like the Claude version: a field you send replaces that field completely.
  const after: Doc | null = op === "delete" ? null : op === "update" ? { ...(before as Doc), ...incoming, id } : { ...incoming, id };
  // tasks remember who handed them out, so the right person hears when it is seen or late
  const newOwner = col === "tasks" && after && after.owner && after.owner !== (before?.owner || "") && !after.done ? String(after.owner) : "";
  if (newOwner && after) { after.by = ctx.me || after.by || ""; after.assignedAt = Date.now(); after.seenAt = ""; after.remindedAt = ""; after.lateNotified = ""; }
  const why = await checkWrite(ctx, op, col, id, before, after);
  if (why) return { ok: false, status: 403, code: "forbidden", message: why };
  try {
    if (op === "delete") await q("delete from documents where collection = $1 and id = $2", [col, id]);
    else await q(
      `insert into documents (collection, id, data, updated_by) values ($1, $2, $3, $4)
       on conflict (collection, id) do update set data = excluded.data, version = documents.version + 1, updated_at = now(), updated_by = excluded.updated_by`,
      [col, id, clean(after), user.id]);
  } catch (e: any) {
    if (e?.code === "23505") return { ok: false, status: 409, code: "duplicate", message: String(e?.constraint || "") };
    throw e;
  }
  changed(col);
  if (col === "notes" && op === "create") onNoteCreated(clean(after)).catch(e => console.error("notify", e));
  if (col === "live" && op === "create" && after) onLiveStarted({ ...clean(after), id }).catch(e => console.error("live", e));
  if (newOwner && after) onTaskAssigned({ id, title: after.title, owner: newOwner, due: after.due }, ctx.me).catch(e => console.error("assign", e));
  return { ok: true, id };
}

async function write(c: any, op: "create" | "set" | "update" | "delete", col: string, id: string, body: any) {
  const r = await writeDoc(c.get("user"), "app", op, col, id, body?.data);
  if (r.ok) return c.json({ ok: true, id: r.id });
  return c.json(r.message ? { code: r.code, message: r.message } : { code: r.code }, r.status);
}

const body = (c: any) => c.req.json().catch(() => ({}));
data.post("/api/data/:col", async c => { const b = await body(c); return write(c, "create", c.req.param("col"), String(b.id || "") || newId(), b); });
data.put("/api/data/:col/:id", async c => write(c, "set", c.req.param("col"), c.req.param("id"), await body(c)));
data.patch("/api/data/:col/:id", async c => write(c, "update", c.req.param("col"), c.req.param("id"), await body(c)));
data.delete("/api/data/:col/:id", async c => write(c, "delete", c.req.param("col"), c.req.param("id"), null));
