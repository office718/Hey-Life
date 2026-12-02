import { test } from "node:test";
import assert from "node:assert/strict";
import { looksLikeAnthropicKey, keyHint, aiStatus } from "../src/settings.ts";
import { pool } from "../src/db.ts";

test("only Anthropic-shaped keys are accepted", () => {
  assert.equal(looksLikeAnthropicKey("sk-ant-api03-" + "a".repeat(40)), true);
  assert.equal(looksLikeAnthropicKey("sk-" + "a".repeat(40)), false);
  assert.equal(looksLikeAnthropicKey("sk-ant-short"), false);
  assert.equal(looksLikeAnthropicKey("sk-ant-api03-abc def" + "a".repeat(30)), false);
});

test("the status never contains the key, only its last four characters", () => {
  assert.equal(keyHint("sk-ant-api03-secretsecretsecretWXYZ"), "…WXYZ");
  assert.equal(keyHint(""), "");
  const s = aiStatus();
  assert.deepEqual(Object.keys(s).sort(), ["hint", "model", "set", "source"]);
  pool.end();
});
