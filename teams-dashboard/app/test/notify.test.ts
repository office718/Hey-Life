import { test } from "node:test";
import assert from "node:assert/strict";
import { quietFor, PUSH_KINDS } from "../src/notify.ts";
import { pool } from "../src/db.ts";

test("pushes wait during quiet hours, 21:00 to 7:30", () => {
  assert.equal(quietFor(12 * 60), 0);              // noon: send now
  assert.equal(quietFor(20 * 60 + 59), 0);         // 20:59: send now
  assert.equal(quietFor(21 * 60), 10 * 60 + 30);   // 21:00: wait until 7:30
  assert.equal(quietFor(23 * 60 + 30), 8 * 60);    // 23:30: 8 hours
  assert.equal(quietFor(6 * 60), 90);              // 6:00: 90 minutes
  assert.equal(quietFor(7 * 60 + 30), 0);          // 7:30: send now
});

test("only tasks and assignments reach the phone", () => {
  for (const k of ["task", "request", "question", "project"]) assert.ok(PUSH_KINDS.has(k), k);
  for (const k of ["done", "celebrated", "budget", "support"]) assert.ok(!PUSH_KINDS.has(k), k);
  pool.end();
});
