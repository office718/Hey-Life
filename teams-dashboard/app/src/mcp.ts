// Remote MCP server at /mcp (Streamable HTTP, stateless). Every call acts as the signed-in user:
// reads go through filterRead, writes through writeDoc (checkWrite, notifications, write log).
// No delete tools. Meetings marked confidential ("vertraulich") are never returned.
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { User } from "./auth.ts";
import { q, one } from "./db.ts";
import { context, filterRead, type Ctx, type Doc } from "./access.ts";
import { newId, writeDoc } from "./data.ts";
import { audit } from "./audit.ts";
import { resourceMetadataUrl, userFromBearer } from "./oauth.ts";

// ---------- validation ----------
const isRealDate = (s: string) => { const d = new Date(s + "T12:00:00Z"); return !isNaN(+d) && d.toISOString().slice(0, 10) === s; };
const noControl = (s: string) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(s);
const text = (max: number) => z.string().max(max).refine(noControl, "contains control characters").transform(s => s.trim());
export const V = {
  id: z.string().regex(/^[\w\-.:@+]{1,200}$/, "must be an id from list_people, list_tasks or list_meetings"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD").refine(isRealDate, "not a real date"),
  title: text(200).refine(s => s.length > 0, "must not be empty"),
  // Zoom meeting number (digits) or instance UUID (base64-like, may contain / + =)
  zoom: z.string().trim().regex(/^(\d{9,12}|[A-Za-z0-9+/=_-]{16,64})$/, "use the Zoom meeting UUID or meeting number"),
};

export const createMeetingInput = z.object({
  title: V.title, date: V.date,
  decisions: text(10_000).optional(), notes: text(20_000).optional(),
  zoom_meeting_id: V.zoom.optional(),
  kind: z.enum(["leadteam", "one-to-one", "project"]).optional(),
  person_id: V.id.optional(),
}).strict();
export const createTaskInput = z.object({
  title: V.title, note: text(2_000).optional(), person_id: V.id, due_date: V.date.optional(), meeting_id: V.id.optional(),
}).strict();
export const listTasksInput = z.object({
  person_id: V.id.optional(), status: z.enum(["open", "done", "all"]).optional(), meeting_id: V.id.optional(),
  limit: z.number().int().min(1).max(500).optional(),
}).strict();
export const listMeetingsInput = z.object({
  from: V.date.optional(), to: V.date.optional(), kind: z.enum(["leadteam", "one-to-one", "project"]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

/** Confidential meetings never leave the server through MCP. */
export const isConfidential = (m: Doc | undefined | null) => !!m && (m.confidential === true || m.vertraulich === true
  || /vertraulich|confidential/i.test(String(m.title || "")) || (Array.isArray(m.tags) && m.tags.some((t: unknown) => /^(vertraulich|confidential)$/i.test(String(t)))));

export class ToolError extends Error {}

// ---------- reads ----------
async function visible(ctx: Ctx, col: string) {
  const rows = await q<{ id: string; data: any }>("select id, data from documents where collection = $1 order by created_at", [col]);
  return filterRead(ctx, col, rows.map(r => ({ ...r.data, id: r.id })));
}
const nameOf = (ctx: Ctx, pid: string) => ctx.people.get(pid)?.name || "";

export async function listPeople(ctx: Ctx) {
  const people = await visible(ctx, "people");
  return people.filter(p => !p.unit).sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || String(a.name).localeCompare(String(b.name)))
    .map(p => ({ id: p.id, name: p.name || "", role: p.roleDe || p.role || "", reports_to: p.reports || "", vacant: !!p.vacant }));
}

export async function listMeetings(ctx: Ctx, input: z.infer<typeof listMeetingsInput>) {
  const all = (await visible(ctx, "meetings")).filter(m => !isConfidential(m));
  return all.filter(m => (!input.from || m.date >= input.from) && (!input.to || m.date <= input.to) && (!input.kind || m.rhythmId === input.kind))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, input.limit ?? 20)
    .map(m => ({ id: m.id, title: m.title || "", date: m.date || "", kind: m.rhythmId || "", person_id: m.personId || "", person_name: nameOf(ctx, m.personId),
      decisions: m.decisions || "", notes: m.notes || "", zoom_meeting_id: m.zoomMeetingId || "" }));
}

export async function listTasks(ctx: Ctx, input: z.infer<typeof listTasksInput>) {
  const status = input.status ?? "open", today = new Date().toISOString().slice(0, 10);
  // Tasks that came from a confidential meeting stay hidden as well.
  const raw = await q<{ id: string; data: any }>("select id, data from documents where collection = 'meetings'");
  const hidden = new Set(raw.filter(r => isConfidential({ ...r.data, id: r.id })).map(r => r.id));
  if (input.meeting_id && (hidden.has(input.meeting_id) || !(await visible(ctx, "meetings")).some(m => m.id === input.meeting_id))) throw new ToolError("Meeting not found. Use list_meetings.");
  const tasks = (await visible(ctx, "tasks")).filter(t => !t.meetingId || !hidden.has(t.meetingId));
  return tasks.filter(t => (!input.person_id || t.owner === input.person_id) && (!input.meeting_id || t.meetingId === input.meeting_id)
      && (status === "all" || (status === "done") === !!t.done))
    .sort((a, b) => String(a.due || "9999").localeCompare(String(b.due || "9999")))
    .slice(0, input.limit ?? 100)
    .map(t => ({ id: t.id, title: t.title || "", note: t.note || "", person_id: t.owner || "", person_name: nameOf(ctx, t.owner), due_date: t.due || "",
      done: !!t.done, done_at: t.doneAt || "", overdue: !t.done && !!t.due && t.due < today, meeting_id: t.meetingId || "", project_id: t.projectId || "", repeat: t.repeat || "" }));
}

// ---------- writes ----------
export async function createMeeting(user: User, ctx: Ctx, input: z.infer<typeof createMeetingInput>) {
  const kind = input.kind ?? "leadteam";
  if (kind === "one-to-one" && !input.person_id) throw new ToolError("A one-to-one needs person_id (the person the meeting is with).");
  if (input.person_id && !ctx.people.has(input.person_id)) throw new ToolError(`Unknown person_id "${input.person_id}". Use list_people.`);
  if (input.zoom_meeting_id) {
    const dup = await one<{ id: string; data: any }>("select id, data from documents where collection = 'meetings' and data->>'zoomMeetingId' = $1", [input.zoom_meeting_id]);
    if (dup) throw new ToolError(`This Zoom meeting is already in the app (zoom_meeting_id ${input.zoom_meeting_id}${isConfidential({ ...dup.data, id: dup.id }) ? "" : `, meeting "${dup.data.title || ""}" on ${dup.data.date || "?"}, id ${dup.id}`}). Nothing was created.`);
  }
  const id = newId();
  const r = await writeDoc(user, "mcp", "create", "meetings", id, {
    date: input.date, title: input.title, rhythmId: kind, personId: input.person_id || "", projectId: "",
    createdAt: Date.now(), notes: input.notes || "", decisions: input.decisions || "", zoomMeetingId: input.zoom_meeting_id || "", source: "mcp",
  });
  if (!r.ok) {
    if (r.code === "duplicate") throw new ToolError(`This Zoom meeting is already in the app (zoom_meeting_id ${input.zoom_meeting_id}). Nothing was created.`);
    throw new ToolError(r.code === "forbidden" ? `Not allowed: ${r.message}` : `Could not create the meeting (${r.code}).`);
  }
  return { id, title: input.title, date: input.date, kind };
}

export async function createTask(user: User, ctx: Ctx, input: z.infer<typeof createTaskInput>) {
  if (!ctx.people.has(input.person_id)) throw new ToolError(`Unknown person_id "${input.person_id}". Use list_people.`);
  if (input.meeting_id) {
    const m = (await visible(ctx, "meetings")).find(x => x.id === input.meeting_id);
    if (!m || isConfidential(m)) throw new ToolError(`Unknown meeting_id "${input.meeting_id}". Use list_meetings or create_meeting.`);
  }
  const id = newId();
  const r = await writeDoc(user, "mcp", "create", "tasks", id, {
    area: "General", createdAt: new Date().toISOString(), dim: "", done: false, doneAt: "", due: input.due_date || "", lastDone: "",
    meetingId: input.meeting_id || "", note: input.note || "", owner: input.person_id, prevDue: "", projectId: "", repeat: "", requestId: "",
    title: input.title, source: "mcp",
  });
  if (!r.ok) throw new ToolError(r.code === "forbidden" ? `Not allowed: ${r.message}` : `Could not create the task (${r.code}).`);
  return { id, title: input.title, person_id: input.person_id, person_name: nameOf(ctx, input.person_id), due_date: input.due_date || "", meeting_id: input.meeting_id || "" };
}

// ---------- MCP wiring ----------
const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });

/** Validates with the same schema the tool advertises, so a bad call never reaches the database. */
function tool<S extends z.ZodObject<any>>(user: User, name: string, schema: S, write: boolean, run: (ctx: Ctx, input: z.infer<S>) => Promise<unknown>) {
  return async (args: unknown) => {
    const parsed = schema.safeParse(args ?? {});
    if (!parsed.success) {
      const msg = "Invalid input: " + parsed.error.issues.map(i => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
      if (write) await audit({ user, source: "mcp", action: name, collection: name.endsWith("meeting") ? "meetings" : "tasks", outcome: "rejected", detail: { code: "invalid_argument", message: msg.slice(0, 500) } });
      return fail(msg);
    }
    try { return ok(await run(await context(user), parsed.data)); }
    catch (e) {
      if (e instanceof ToolError) return fail(e.message);
      console.error("mcp", name, e);
      return fail("Something went wrong on the server. Nothing was changed if this was a write.");
    }
  };
}

export function buildServer(user: User) {
  const server = new McpServer({ name: "hey-church-team", version: "1.0.0" }, {
    instructions: "Hey Church team app (Hamburg). Act for the signed-in user. Texts are German: use 'Celebration' for Sunday services, never 'Gottesdienst'. Call list_people for person ids before creating tasks. Do not store personal, health or pastoral details in meeting notes or tasks. When importing a Zoom meeting, pass the meeting instance UUID as zoom_meeting_id; a meeting can only be imported once.",
  });
  const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const rw = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  server.registerTool("list_people", {
    title: "List people", description: "People in the team app (leaders and staff) with their ids, roles and who they report to.",
    inputSchema: z.object({}).strict(), annotations: ro,
  }, tool(user, "list_people", z.object({}).strict(), false, ctx => listPeople(ctx)) as any);

  server.registerTool("list_tasks", {
    title: "List tasks", description: "Tasks the signed-in user may see. Filter by person_id, status (open, done, all; default open) and meeting_id. Sorted by due date.",
    inputSchema: listTasksInput, annotations: ro,
  }, tool(user, "list_tasks", listTasksInput, false, (ctx, i) => listTasks(ctx, i)) as any);

  server.registerTool("list_meetings", {
    title: "List meetings", description: "Meetings the signed-in user may see, newest first, with decisions and notes. kind: leadteam, one-to-one or project. Confidential meetings are never listed.",
    inputSchema: listMeetingsInput, annotations: ro,
  }, tool(user, "list_meetings", listMeetingsInput, false, (ctx, i) => listMeetings(ctx, i)) as any);

  server.registerTool("create_meeting", {
    title: "Create meeting", description: "Adds a meeting record (date YYYY-MM-DD, German title, decisions, notes). kind defaults to leadteam; a one-to-one needs person_id. zoom_meeting_id must be unique: importing the same Zoom meeting twice is rejected. Returns the new meeting id for create_task.",
    inputSchema: createMeetingInput, annotations: rw,
  }, tool(user, "create_meeting", createMeetingInput, true, (ctx, i) => createMeeting(user, ctx, i)) as any);

  server.registerTool("create_task", {
    title: "Create task", description: "Adds a task for a person (person_id from list_people), optionally with a due date (YYYY-MM-DD), a note and the meeting it came from. The person gets a notification.",
    inputSchema: createTaskInput, annotations: rw,
  }, tool(user, "create_task", createTaskInput, true, (ctx, i) => createTask(user, ctx, i)) as any);

  return server;
}

export const mcp = new Hono();
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id", "access-control-expose-headers": "www-authenticate, mcp-session-id", "access-control-allow-methods": "POST, GET, DELETE, OPTIONS" };
const challenge = `Bearer resource_metadata="${resourceMetadataUrl()}", scope="mcp"`;

mcp.options("/mcp", c => c.body(null, 204, cors));
mcp.use("/mcp", bodyLimit({ maxSize: 1024 * 1024, onError: c => c.json({ jsonrpc: "2.0", error: { code: -32600, message: "Request too large" }, id: null }, 413) }));
mcp.all("/mcp", async c => {
  const user = await userFromBearer(c.req.header("authorization"));
  if (!user) return c.json({ error: "invalid_token", error_description: "Sign in through OAuth to use this server." }, 401, { ...cors, "www-authenticate": challenge });
  // Stateless server: no standalone SSE stream and no sessions to end.
  if (c.req.method !== "POST") return c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, 405, { ...cors, allow: "POST, OPTIONS" });
  const server = buildServer(user);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    const res = await transport.handleRequest(c.req.raw);
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(cors)) headers.set(k, v);
    return new Response(await res.text(), { status: res.status, headers });
  } finally { await server.close().catch(() => {}); }
});
