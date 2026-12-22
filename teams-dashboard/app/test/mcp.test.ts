// MCP server and OAuth helpers without a database: run with  npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pkceOk, redirectAllowed } from "../src/oauth.ts";
import { isConfidential, createMeetingInput, createTaskInput, listTasksInput } from "../src/mcp.ts";

test("PKCE S256 accepts the right verifier only", () => {
  const verifier = "a".repeat(20) + "-._~" + "B".repeat(30);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  assert.equal(pkceOk(verifier, challenge), true);
  assert.equal(pkceOk(verifier + "x", challenge), false);
  assert.equal(pkceOk("short", createHash("sha256").update("short").digest("base64url")), false); // verifier must be 43-128 chars
  assert.equal(pkceOk(verifier, verifier), false); // plain is not accepted
});

test("only the approved redirect URI can be registered", () => {
  assert.equal(redirectAllowed("https://claude.ai/api/mcp/auth_callback"), true);
  assert.equal(redirectAllowed("https://claude.ai/api/mcp/auth_callback/"), false);
  assert.equal(redirectAllowed("https://evil.example/api/mcp/auth_callback"), false);
  assert.equal(redirectAllowed("http://claude.ai/api/mcp/auth_callback"), false);
  assert.equal(redirectAllowed(undefined), false);
});

test("confidential meetings are recognised by flag, title or tag", () => {
  assert.equal(isConfidential({ id: "a", title: "Lead Team" }), false);
  assert.equal(isConfidential({ id: "a", title: "1:1 (vertraulich)" }), true);
  assert.equal(isConfidential({ id: "a", title: "Vertraulich: Personal" }), true);
  assert.equal(isConfidential({ id: "a", title: "x", confidential: true }), true);
  assert.equal(isConfidential({ id: "a", title: "x", vertraulich: true }), true);
  assert.equal(isConfidential({ id: "a", title: "x", tags: ["Vertraulich"] }), true);
  assert.equal(isConfidential(null), false);
});

test("create_meeting input is validated", () => {
  assert.ok(createMeetingInput.safeParse({ title: "Lead Team", date: "2026-12-21", zoom_meeting_id: "AD75672A-2338-40E8-ADCE-32F328BC708B" }).success);
  assert.ok(createMeetingInput.safeParse({ title: "Lead Team", date: "2026-12-21", zoom_meeting_id: "85767400562" }).success);
  assert.equal(createMeetingInput.safeParse({ title: "", date: "2026-12-21" }).success, false);
  assert.equal(createMeetingInput.safeParse({ title: "x", date: "2026-02-30" }).success, false);
  assert.equal(createMeetingInput.safeParse({ title: "x", date: "21.12.2026" }).success, false);
  assert.equal(createMeetingInput.safeParse({ title: "x", date: "2026-12-21", zoom_meeting_id: "drop table; --" }).success, false);
  assert.equal(createMeetingInput.safeParse({ title: "x".repeat(201), date: "2026-12-21" }).success, false);
  assert.equal(createMeetingInput.safeParse({ title: "x", date: "2026-12-21", extra: 1 }).success, false);
  assert.equal(createMeetingInput.safeParse({ title: "a\u0000b", date: "2026-12-21" }).success, false);
});

test("create_task and list_tasks input is validated", () => {
  assert.ok(createTaskInput.safeParse({ title: "Broadcast", person_id: "michi", due_date: "2026-12-22" }).success);
  assert.equal(createTaskInput.safeParse({ title: "Broadcast" }).success, false); // person_id is required
  assert.equal(createTaskInput.safeParse({ title: "x", person_id: "../etc" }).success, false);
  assert.equal(createTaskInput.safeParse({ title: "x", person_id: "michi", due_date: "tomorrow" }).success, false);
  assert.equal(listTasksInput.safeParse({ status: "late" }).success, false);
  assert.ok(listTasksInput.safeParse({ status: "all", person_id: "moses" }).success);
});
