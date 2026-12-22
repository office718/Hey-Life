// OAuth 2.1 for the remote MCP server (/mcp): authorization code with PKCE (S256), dynamic client
// registration (RFC 7591), rotating refresh tokens, protected-resource metadata (RFC 9728).
// The user approves access while signed in to the team app; tokens then act as that user.
import { Hono } from "hono";
import type { Context } from "hono";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { cfg } from "./config.ts";
import { q, one } from "./db.ts";
import { limited, userFromRequest, type User } from "./auth.ts";

export const SCOPE = "mcp";
const CODE_MINUTES = 5, CONSENT_MINUTES = 10;

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = (bytes = 32) => randomBytes(bytes).toString("base64url");
export const resourceUrl = () => cfg.appUrl + "/mcp";
export const resourceMetadataUrl = () => cfg.appUrl + "/.well-known/oauth-protected-resource/mcp";
const sameResource = (r: string) => !r || r.replace(/\/$/, "") === resourceUrl();

/** RFC 7636: BASE64URL(SHA256(verifier)) must equal the challenge. */
export function pkceOk(verifier: string, challenge: string) {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return false;
  const a = Buffer.from(createHash("sha256").update(verifier).digest("base64url")), b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Only exact, pre-approved redirect URIs (MCP_REDIRECT_URIS). */
export const redirectAllowed = (u: unknown) => typeof u === "string" && cfg.mcpRedirectUris.includes(u);

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
const noStore = { "cache-control": "no-store", pragma: "no-cache" };
const oauthError = (c: Context, error: string, description: string, status: 400 | 401 = 400) => c.json({ error, error_description: description }, status, noStore);
const ipOf = (c: Context) => c.req.header("x-forwarded-for")?.split(",")[0].trim() || "local";

async function params(c: Context): Promise<Record<string, string>> {
  const type = c.req.header("content-type") || "";
  const raw: Record<string, unknown> = type.includes("application/json") ? await c.req.json().catch(() => ({})) : await c.req.parseBody().catch(() => ({}));
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, (v as string).slice(0, 2000)]));
}

type Client = { client_id: string; client_secret_hash: string | null; client_name: string; redirect_uris: string[]; auth_method: string };
const getClient = (id: string) => id && id.length <= 100 ? one<Client>("select * from oauth_clients where client_id = $1", [id]) : Promise.resolve(undefined);

/** Client authentication at the token and revocation endpoints. */
async function authClient(c: Context, p: Record<string, string>): Promise<Client | null> {
  let id = p.client_id || "", sec = p.client_secret || "";
  const basic = c.req.header("authorization");
  if (basic?.startsWith("Basic ")) {
    const [u, s] = Buffer.from(basic.slice(6), "base64").toString().split(":");
    id = decodeURIComponent(u || ""); sec = decodeURIComponent(s || "");
  }
  const client = await getClient(id);
  if (!client) return null;
  if (client.auth_method === "none") return client;
  if (!sec || !client.client_secret_hash) return null;
  const a = Buffer.from(sha(sec)), b = Buffer.from(client.client_secret_hash);
  return a.length === b.length && timingSafeEqual(a, b) ? client : null;
}

async function issueTokens(clientId: string, userId: number, scope: string, resource: string, family: string) {
  const access = secret(), refresh = secret();
  await q(`insert into oauth_tokens (token_hash, kind, family, client_id, user_id, scope, resource, expires_at) values
    ($1, 'access', $3, $4, $5, $6, $7, now() + ($8 || ' minutes')::interval),
    ($2, 'refresh', $3, $4, $5, $6, $7, now() + ($9 || ' days')::interval)`,
    [sha(access), sha(refresh), family, clientId, userId, scope, resource, String(cfg.mcpAccessMinutes), String(cfg.mcpRefreshDays)]);
  return { access_token: access, token_type: "Bearer", expires_in: cfg.mcpAccessMinutes * 60, refresh_token: refresh, scope };
}

/** The signed-in user behind a bearer token, or null. Disabled users and revoked or expired tokens get null. */
export async function userFromBearer(header: string | undefined): Promise<User | null> {
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header || "");
  if (!m) return null;
  const u = await one<User & { resource: string }>(
    `select u.id, u.login, u.email, u.person_id, u.role, u.lang, t.resource from oauth_tokens t join users u on u.id = t.user_id
     where t.token_hash = $1 and t.kind = 'access' and t.revoked_at is null and t.expires_at > now() and not u.disabled`, [sha(m[1])]);
  if (!u || !sameResource(u.resource)) return null;
  const { resource, ...user } = u;
  return user;
}

// Approvals waiting for the user's click. One process only (like the rest of the app).
type Pending = { userId: number; clientId: string; redirectUri: string; challenge: string; scope: string; resource: string; state: string; exp: number };
const pending = new Map<string, Pending>();
const sweep = () => { const now = Date.now(); for (const [k, v] of pending) if (v.exp < now) pending.delete(k); };

function page(title: string, body: string) {
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} – Hey Church Team</title>
<style>body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#F5DEDA;color:#0F353A;display:grid;place-items:center;min-height:100vh}
main{background:#fff;border-radius:18px;padding:28px;max-width:420px;margin:16px;box-shadow:0 8px 30px rgba(15,53,58,.12)}
h1{font-size:1.3rem;margin:0 0 12px}p,li{line-height:1.5}ul{padding-left:20px}.btns{display:flex;gap:10px;margin-top:20px}
button{flex:1;font:inherit;font-weight:600;padding:12px;border-radius:12px;border:2px solid #0F353A;cursor:pointer;background:#fff;color:#0F353A}
button.ok{background:#FF755D;border-color:#FF755D;color:#fff}.small{font-size:.85rem;opacity:.75}</style></head>
<body><main>${body}</main></body></html>`;
}

export const oauth = new Hono();

// Metadata is public and may be fetched from other origins.
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-allow-methods": "GET, POST, OPTIONS" };
oauth.options("/.well-known/*", c => c.body(null, 204, cors));
oauth.options("/oauth/token", c => c.body(null, 204, cors));
oauth.options("/oauth/register", c => c.body(null, 204, cors));
oauth.options("/oauth/revoke", c => c.body(null, 204, cors));

const protectedResource = (c: Context) => c.json({
  resource: resourceUrl(), authorization_servers: [cfg.appUrl], scopes_supported: [SCOPE],
  bearer_methods_supported: ["header"], resource_name: "Hey Church Team",
}, 200, cors);
oauth.get("/.well-known/oauth-protected-resource", protectedResource);
oauth.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

const asMetadata = (c: Context) => c.json({
  issuer: cfg.appUrl,
  authorization_endpoint: cfg.appUrl + "/oauth/authorize",
  token_endpoint: cfg.appUrl + "/oauth/token",
  registration_endpoint: cfg.appUrl + "/oauth/register",
  revocation_endpoint: cfg.appUrl + "/oauth/revoke",
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
  revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
  scopes_supported: [SCOPE],
}, 200, cors);
oauth.get("/.well-known/oauth-authorization-server", asMetadata);
oauth.get("/.well-known/oauth-authorization-server/mcp", asMetadata);

// ---- Dynamic client registration (RFC 7591) ----
oauth.post("/oauth/register", async c => {
  if (limited("reg:" + ipOf(c), 20, 60 * 60e3)) return c.json({ error: "slow_down", error_description: "Too many registrations." }, 429, cors);
  const b = await c.req.json().catch(() => null) as any;
  const bad = (d: string) => c.json({ error: "invalid_client_metadata", error_description: d }, 400, cors);
  if (!b || typeof b !== "object") return bad("Send the client metadata as JSON.");
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 5) return c.json({ error: "invalid_redirect_uri", error_description: "redirect_uris is required." }, 400, cors);
  if (!uris.every(redirectAllowed)) return c.json({ error: "invalid_redirect_uri", error_description: "This redirect URI is not allowed. Allowed: " + cfg.mcpRedirectUris.join(", ") }, 400, cors);
  const method = b.token_endpoint_auth_method ?? "client_secret_basic";
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) return bad("Unsupported token_endpoint_auth_method.");
  const grants = b.grant_types ?? ["authorization_code"];
  if (!Array.isArray(grants) || !grants.every((g: unknown) => g === "authorization_code" || g === "refresh_token")) return bad("Only authorization_code and refresh_token are supported.");
  const responses = b.response_types ?? ["code"];
  if (!Array.isArray(responses) || !responses.every((r: unknown) => r === "code")) return bad("Only the code response type is supported.");
  const name = typeof b.client_name === "string" ? b.client_name.trim().slice(0, 100) : "";
  const clientId = "mcp_" + secret(18), sec = method === "none" ? "" : secret();
  await q("insert into oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, auth_method) values ($1, $2, $3, $4, $5)",
    [clientId, sec ? sha(sec) : null, name, JSON.stringify(uris), method]);
  console.log("audit", JSON.stringify({ at: new Date().toISOString(), source: "oauth", action: "register_client", client: clientId, name }));
  return c.json({
    client_id: clientId, ...(sec ? { client_secret: sec, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: uris,
    token_endpoint_auth_method: method, grant_types: grants, response_types: ["code"], scope: SCOPE,
  }, 201, { ...cors, ...noStore });
});

// ---- Authorization: the signed-in user approves Claude ----
oauth.get("/oauth/authorize", async c => {
  const p = c.req.query();
  const client = await getClient(p.client_id || "");
  if (!client) return c.html(page("Fehler", `<h1>Unbekannte Anwendung</h1><p>Diese Anwendung ist nicht registriert. Bitte verbinde sie in Claude neu.</p>`), 400);
  if (!redirectAllowed(p.redirect_uri) || !client.redirect_uris.includes(p.redirect_uri)) return c.html(page("Fehler", `<h1>Ungültige Weiterleitung</h1><p>Die Rücksprungadresse passt nicht zu dieser Anwendung.</p>`), 400);
  const back = (error: string, description: string) => {
    const u = new URL(p.redirect_uri); u.searchParams.set("error", error); u.searchParams.set("error_description", description);
    if (p.state) u.searchParams.set("state", p.state); u.searchParams.set("iss", cfg.appUrl);
    return c.redirect(u.toString(), 302);
  };
  if (p.response_type !== "code") return back("unsupported_response_type", "Only response_type=code is supported.");
  if (p.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge || "")) return back("invalid_request", "PKCE with S256 is required.");
  const scope = (p.scope || SCOPE).split(" ").filter(Boolean);
  if (!scope.every(s => s === SCOPE)) return back("invalid_scope", "Only the scope 'mcp' is available.");
  if (!sameResource(p.resource || "")) return back("invalid_target", "Unknown resource.");
  if ((p.state || "").length > 500) return back("invalid_request", "state is too long.");

  const user = await userFromRequest(c);
  if (!user) return c.redirect("/login?next=" + encodeURIComponent(c.req.url.slice(c.req.url.indexOf("/oauth/authorize"))), 302);

  sweep();
  const id = secret();
  pending.set(id, { userId: user.id, clientId: client.client_id, redirectUri: p.redirect_uri, challenge: p.code_challenge, scope: SCOPE, resource: resourceUrl(), state: p.state || "", exp: Date.now() + CONSENT_MINUTES * 60e3 });
  const name = client.client_name || "Claude";
  return c.html(page("Zugriff erlauben", `<h1>${esc(name)} mit der Team-App verbinden?</h1>
<p>Du bist angemeldet als <strong>${esc(user.login)}</strong>. ${esc(name)} kann dann in deinem Namen und mit deinen Rechten:</p>
<ul><li>Personen, Aufgaben und Meetings lesen, die du sehen darfst</li><li>Meetings und Aufgaben anlegen</li></ul>
<p class="small">Löschen ist nicht möglich. Vertrauliche Meetings bleiben verborgen. Jede Änderung wird mit deinem Namen protokolliert.</p>
<form method="post" action="/oauth/authorize"><input type="hidden" name="request" value="${esc(id)}">
<div class="btns"><button type="submit" name="decision" value="deny">Abbrechen</button><button class="ok" type="submit" name="decision" value="allow">Erlauben</button></div></form>`), 200, { ...noStore, "x-frame-options": "DENY" });
});

oauth.post("/oauth/authorize", async c => {
  const user = await userFromRequest(c);
  const b = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
  const id = typeof b.request === "string" ? b.request : "";
  const req = pending.get(id);
  if (!user || !req || req.userId !== user.id || req.exp < Date.now()) return c.html(page("Abgelaufen", `<h1>Bitte noch einmal versuchen</h1><p>Die Anfrage ist abgelaufen. Starte die Verbindung in Claude neu.</p>`), 400);
  pending.delete(id);
  const u = new URL(req.redirectUri);
  if (req.state) u.searchParams.set("state", req.state);
  u.searchParams.set("iss", cfg.appUrl);
  if (b.decision !== "allow") { u.searchParams.set("error", "access_denied"); return c.redirect(u.toString(), 302); }
  const code = secret();
  await q(`insert into oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, resource, expires_at)
    values ($1, $2, $3, $4, $5, $6, $7, now() + ($8 || ' minutes')::interval)`,
    [sha(code), req.clientId, user.id, req.redirectUri, req.challenge, req.scope, req.resource, String(CODE_MINUTES)]);
  console.log("audit", JSON.stringify({ at: new Date().toISOString(), user: user.login, source: "oauth", action: "authorize", client: req.clientId }));
  u.searchParams.set("code", code);
  return c.redirect(u.toString(), 302);
});

// ---- Token endpoint ----
oauth.post("/oauth/token", async c => {
  const h = { ...cors, ...noStore };
  const err = (error: string, d: string, status: 400 | 401 = 400) => c.json({ error, error_description: d }, status, h);
  if (limited("tok:" + ipOf(c), 120, 15 * 60e3)) return c.json({ error: "slow_down", error_description: "Too many requests." }, 429, h);
  const p = await params(c);
  const client = await authClient(c, p);
  if (!client) return err("invalid_client", "Unknown client or wrong secret.", 401);
  if (p.resource && !sameResource(p.resource)) return err("invalid_target", "Unknown resource.");

  if (p.grant_type === "authorization_code") {
    const code = p.code || "";
    if (!code || !p.code_verifier || !p.redirect_uri) return err("invalid_request", "code, code_verifier and redirect_uri are required.");
    const row = await one<{ client_id: string; user_id: number; redirect_uri: string; code_challenge: string; scope: string; resource: string }>(
      "update oauth_codes set used_at = now() where code_hash = $1 and used_at is null and expires_at > now() returning *", [sha(code)]);
    if (!row) {
      // A code used twice: revoke whatever was issued with it (RFC 6749 §4.1.2).
      await q("update oauth_tokens set revoked_at = now() where family = $1 and revoked_at is null", [sha(code)]);
      return err("invalid_grant", "The code is invalid, expired or already used.");
    }
    if (row.client_id !== client.client_id || row.redirect_uri !== p.redirect_uri) return err("invalid_grant", "The code was issued to another client or redirect URI.");
    if (!pkceOk(p.code_verifier, row.code_challenge)) return err("invalid_grant", "PKCE verification failed.");
    return c.json(await issueTokens(client.client_id, row.user_id, row.scope, row.resource, sha(code)), 200, h);
  }

  if (p.grant_type === "refresh_token") {
    const rt = p.refresh_token || "";
    if (!rt) return err("invalid_request", "refresh_token is required.");
    const old = await one<{ family: string; client_id: string; user_id: number; scope: string; resource: string; revoked_at: string | null; expires_at: Date }>(
      "select family, client_id, user_id, scope, resource, revoked_at, expires_at from oauth_tokens where token_hash = $1 and kind = 'refresh'", [sha(rt)]);
    if (!old || old.client_id !== client.client_id) return err("invalid_grant", "Unknown refresh token.");
    if (old.revoked_at) {
      // Reuse of a rotated refresh token: someone may have copied it. End the whole chain.
      await q("update oauth_tokens set revoked_at = now() where family = $1 and revoked_at is null", [old.family]);
      return err("invalid_grant", "This refresh token was already used. Please connect again.");
    }
    if (new Date(old.expires_at) < new Date()) return err("invalid_grant", "The refresh token has expired. Please connect again.");
    const active = await one("select 1 from users where id = $1 and not disabled", [old.user_id]);
    if (!active) return err("invalid_grant", "This login is disabled.");
    const rotated = await one("update oauth_tokens set revoked_at = now() where token_hash = $1 and revoked_at is null returning 1", [sha(rt)]);
    if (!rotated) return err("invalid_grant", "This refresh token was already used.");
    return c.json(await issueTokens(client.client_id, old.user_id, old.scope, old.resource, old.family), 200, h);
  }
  return err("unsupported_grant_type", "Use authorization_code or refresh_token.");
});

// ---- Revocation (RFC 7009): always 200 ----
oauth.post("/oauth/revoke", async c => {
  const p = await params(c);
  const client = await authClient(c, p);
  if (!client) return oauthError(c, "invalid_client", "Unknown client or wrong secret.", 401);
  const t = await one<{ family: string; kind: string }>("select family, kind from oauth_tokens where token_hash = $1 and client_id = $2", [sha(p.token || ""), client.client_id]);
  if (t?.kind === "refresh") await q("update oauth_tokens set revoked_at = now() where family = $1 and revoked_at is null", [t.family]);
  else if (t) await q("update oauth_tokens set revoked_at = now() where token_hash = $1 and revoked_at is null", [sha(p.token || "")]);
  return c.body(null, 200, { ...cors, ...noStore });
});
