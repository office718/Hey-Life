// End-to-end: OAuth 2.1 flow and MCP tools against a real Postgres.
// Runs only with a throwaway database:  TEST_DATABASE_URL=postgres://... npm test
// The database is wiped first, never point this at production.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? "set TEST_DATABASE_URL to a throwaway Postgres to run" : false;
if (url) { process.env.DATABASE_URL = url; process.env.APP_URL = "https://team.example.test"; }

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let app: any, q: any, pool: any;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const cookies: Record<string, string> = {};

before(async () => {
  if (skip) return;
  ({ q, pool } = await import("../src/db.ts"));
  await q("drop schema public cascade; create schema public");
  const { migrate } = await import("../src/migrate.ts");
  await migrate();
  const { Hono } = await import("hono");
  const { oauth } = await import("../src/oauth.ts");
  const { mcp } = await import("../src/mcp.ts");
  app = new Hono(); app.route("/", oauth); app.route("/", mcp);

  const people: [string, any][] = [
    ["victor", { name: "Victor" }], ["michi", { name: "Michi", reports: "victor" }],
    ["goddy", { name: "Goddy", reports: "michi" }], ["andinia", { name: "Andinia", reports: "michi" }],
  ];
  for (const [id, d] of people) await q("insert into documents (collection, id, data) values ('people', $1, $2)", [id, d]);
  await q("insert into documents (collection, id, data) values ('meetings', 'lt1', $1), ('meetings', 'secret1', $2), ('meetings', 'heylife1', $3)", [
    { date: "2026-12-14", title: "Lead Team Staff", rhythmId: "leadteam", decisions: "Keine Celebration am 27.12." },
    { date: "2026-12-15", title: "1:1 Michi (vertraulich)", rhythmId: "one-to-one", personId: "michi", notes: "privat" },
    { date: "2026-12-16", title: "Hey Life Projekt", rhythmId: "project" },
  ]);
  await q("insert into documents (collection, id, data) values ('tasks', 't1', $1), ('tasks', 't2', $2), ('tasks', 't3', $3)", [
    { title: "Broadcast", owner: "michi", due: "2026-12-22", meetingId: "lt1", done: false },
    { title: "Geheim", owner: "michi", due: "2026-12-23", meetingId: "secret1", done: false },
    { title: "Erledigt", owner: "goddy", due: "2026-12-01", done: true },
  ]);
  for (const [login, person, role] of [["victor", "victor", "admin"], ["goddy", "goddy", "leader"], ["gone", "andinia", "leader"]]) {
    const u = (await q("insert into users (login, email, person_id, role) values ($1, $2, $3, $4) returning id", [login, login + "@x.test", person, role]))[0];
    const sid = randomBytes(16).toString("hex");
    await q("insert into sessions (id_hash, user_id, expires_at) values ($1, $2, now() + interval '1 day')", [sha(sid), u.id]);
    cookies[login] = "hey_session=" + sid;
  }
});
after(async () => { if (skip) return; await new Promise(r => setTimeout(r, 500)); await pool.end(); }); // let assignment notes finish

const req = (path: string, init: RequestInit = {}) => app.request("https://team.example.test" + path, init);
const form = (o: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });

async function register(method = "none") {
  const r = await req("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: method, grant_types: ["authorization_code", "refresh_token"] }) });
  assert.equal(r.status, 201);
  return r.json();
}
async function authorize(clientId: string, login: string) {
  const verifier = randomBytes(40).toString("base64url"), challenge = createHash("sha256").update(verifier).digest("base64url");
  const qs = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", scope: "mcp", resource: "https://team.example.test/mcp" });
  const page = await req("/oauth/authorize?" + qs, { headers: { cookie: cookies[login] } });
  assert.equal(page.status, 200);
  const id = /name="request" value="([^"]+)"/.exec(await page.text())![1];
  const r = await req("/oauth/authorize", { ...form({ request: id, decision: "allow" }), headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookies[login] } });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get("location")!);
  assert.equal(loc.origin + loc.pathname, REDIRECT);
  assert.equal(loc.searchParams.get("state"), "xyz");
  return { code: loc.searchParams.get("code")!, verifier };
}
async function tokens(clientId: string, login: string) {
  const { code, verifier } = await authorize(clientId, login);
  const r = await req("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: clientId }));
  assert.equal(r.status, 200);
  return r.json();
}
let rpcId = 1;
async function rpc(token: string, method: string, params: any = {}) {
  const r = await req("/mcp", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }) });
  return { status: r.status, body: await r.json() };
}
const call = async (token: string, name: string, args: any = {}) => {
  const { body } = await rpc(token, "tools/call", { name, arguments: args });
  const res = body.result;
  return { isError: !!res.isError, text: res.content[0].text as string, data: res.isError ? null : JSON.parse(res.content[0].text) };
};

test("discovery metadata and 401 challenge", { skip }, async () => {
  const pr = await (await req("/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(pr.resource, "https://team.example.test/mcp");
  assert.deepEqual(pr.authorization_servers, ["https://team.example.test"]);
  const as = await (await req("/.well-known/oauth-authorization-server")).json();
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.ok(as.registration_endpoint.endsWith("/oauth/register"));
  const r = await req("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate")!, /resource_metadata="https:\/\/team\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test("registration rejects unknown redirect URIs", { skip }, async () => {
  const r = await req("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, "invalid_redirect_uri");
});

test("authorize sends signed-out users to the login and back", { skip }, async () => {
  const c = await register();
  const qs = new URLSearchParams({ response_type: "code", client_id: c.client_id, redirect_uri: REDIRECT, code_challenge: "a".repeat(43), code_challenge_method: "S256" });
  const r = await req("/oauth/authorize?" + qs);
  assert.equal(r.status, 302);
  assert.match(r.headers.get("location")!, /^\/login\?next=%2Foauth%2Fauthorize%3F/);
  const plain = new URLSearchParams({ response_type: "code", client_id: c.client_id, redirect_uri: REDIRECT, code_challenge: "abc", code_challenge_method: "plain" });
  const p = await req("/oauth/authorize?" + plain, { headers: { cookie: cookies.victor } });
  assert.equal(new URL(p.headers.get("location")!).searchParams.get("error"), "invalid_request");
});

test("PKCE, one-time codes and code replay", { skip }, async () => {
  const c = await register();
  const { code, verifier } = await authorize(c.client_id, "victor");
  const bad = await req("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: "x".repeat(50), redirect_uri: REDIRECT, client_id: c.client_id }));
  assert.equal((await bad.json()).error, "invalid_grant");
  // the failed attempt used up the code
  const again = await req("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: c.client_id }));
  assert.equal((await again.json()).error, "invalid_grant");

  const t = await tokens(c.client_id, "victor");
  assert.equal((await rpc(t.access_token, "tools/list")).status, 200);
});

test("refresh tokens rotate, and reuse ends the chain", { skip }, async () => {
  const c = await register("client_secret_post");
  assert.ok(c.client_secret);
  const { code, verifier } = await authorize(c.client_id, "victor");
  const noSecret = await req("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: c.client_id }));
  assert.equal(noSecret.status, 401);
  const a = await authorize(c.client_id, "victor");
  const t1 = await (await req("/oauth/token", form({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, redirect_uri: REDIRECT, client_id: c.client_id, client_secret: c.client_secret }))).json();
  const t2 = await (await req("/oauth/token", form({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: c.client_id, client_secret: c.client_secret }))).json();
  assert.ok(t2.access_token && t2.refresh_token !== t1.refresh_token);
  assert.equal((await rpc(t2.access_token, "tools/list")).status, 200);
  const reuse = await (await req("/oauth/token", form({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: c.client_id, client_secret: c.client_secret }))).json();
  assert.equal(reuse.error, "invalid_grant");
  assert.equal((await rpc(t2.access_token, "tools/list")).status, 401); // whole family revoked
});

test("tools: list tools are read-only, there is no delete tool", { skip }, async () => {
  const c = await register(), t = await tokens(c.client_id, "victor");
  const { body } = await rpc(t.access_token, "tools/list");
  const tools = Object.fromEntries(body.result.tools.map((x: any) => [x.name, x]));
  assert.deepEqual(Object.keys(tools).sort(), ["create_meeting", "create_task", "list_meetings", "list_people", "list_tasks"]);
  for (const n of ["list_people", "list_tasks", "list_meetings"]) assert.equal(tools[n].annotations.readOnlyHint, true);
  for (const n of ["create_meeting", "create_task"]) { assert.equal(tools[n].annotations.readOnlyHint, false); assert.equal(tools[n].annotations.destructiveHint, false); }
});

test("confidential meetings and their tasks never come back", { skip }, async () => {
  const c = await register(), t = await tokens(c.client_id, "victor");
  const m = await call(t.access_token, "list_meetings", { limit: 50 });
  assert.deepEqual(m.data.map((x: any) => x.id).sort(), ["heylife1", "lt1"]);
  const tasks = await call(t.access_token, "list_tasks", { status: "all" });
  assert.deepEqual(tasks.data.map((x: any) => x.id).sort(), ["t1", "t3"]);
  assert.equal((await call(t.access_token, "list_tasks", { meeting_id: "secret1" })).isError, true);
  assert.equal((await call(t.access_token, "create_task", { title: "x", person_id: "michi", meeting_id: "secret1" })).isError, true);
  const open = await call(t.access_token, "list_tasks", { person_id: "michi" });
  assert.deepEqual(open.data.map((x: any) => x.id), ["t1"]);
});

test("create_meeting: Zoom ids are unique, writes are logged with user", { skip }, async () => {
  const c = await register(), t = await tokens(c.client_id, "victor");
  const zoom = "AD75672A-2338-40E8-ADCE-32F328BC708B";
  const m = await call(t.access_token, "create_meeting", { title: "Lead Team Staff", date: "2026-12-21", decisions: "Fasten- und Gebetszeit ab 04.01.", zoom_meeting_id: zoom });
  assert.equal(m.isError, false);
  const dup = await call(t.access_token, "create_meeting", { title: "Nochmal", date: "2026-12-21", zoom_meeting_id: zoom });
  assert.equal(dup.isError, true);
  assert.match(dup.text, /already in the app/);
  assert.equal((await q("select count(*)::int n from documents where collection = 'meetings' and data->>'zoomMeetingId' = $1", [zoom]))[0].n, 1);

  const task = await call(t.access_token, "create_task", { title: "Broadcast rausschicken", person_id: "michi", due_date: "2026-12-22", meeting_id: m.data.id });
  assert.equal(task.isError, false);
  const saved = (await q("select data from documents where collection = 'tasks' and id = $1", [task.data.id]))[0].data;
  assert.equal(saved.owner, "michi"); assert.equal(saved.by, "victor"); assert.equal(saved.meetingId, m.data.id);

  const log = await q("select login, source, action, collection, outcome, at from audit_log where source = 'mcp' order by id");
  assert.deepEqual(log.map((l: any) => [l.login, l.action, l.collection, l.outcome]), [
    ["victor", "create", "meetings", "ok"], ["victor", "create", "tasks", "ok"]]);
  assert.ok(log.every((l: any) => l.at instanceof Date));
});

test("input is validated before anything is written", { skip }, async () => {
  const c = await register(), t = await tokens(c.client_id, "victor");
  const before = (await q("select count(*)::int n from documents"))[0].n;
  for (const args of [{ title: "x", person_id: "michi", due_date: "2026-13-01" }, { title: "", person_id: "michi" }, { title: "x", person_id: "nobody" }, { title: "x", person_id: "michi", owner: "victor" }]) {
    assert.equal((await call(t.access_token, "create_task", args)).isError, true, JSON.stringify(args));
  }
  assert.equal((await call(t.access_token, "create_meeting", { title: "x", date: "2026-12-21", kind: "one-to-one" })).isError, true);
  assert.equal((await q("select count(*)::int n from documents"))[0].n, before);
});

test("the token acts as its user: leader rules apply, disabled users are out", { skip }, async () => {
  const c = await register(), t = await tokens(c.client_id, "goddy");
  const m = await call(t.access_token, "list_meetings", { limit: 50 });
  assert.deepEqual(m.data.map((x: any) => x.id), ["heylife1"]); // no Lead Team meetings for leaders
  const lt = await call(t.access_token, "create_meeting", { title: "Lead Team", date: "2026-12-28" });
  assert.equal(lt.isError, true);
  assert.match(lt.text, /Not allowed/);
  assert.equal((await q("select outcome from audit_log where login = 'goddy' order by id desc limit 1"))[0].outcome, "rejected");

  const g = await tokens(c.client_id, "gone");
  await q("update users set disabled = true where login = 'gone'");
  assert.equal((await rpc(g.access_token, "tools/list")).status, 401);
});
