import { test } from "node:test";
import assert from "node:assert/strict";
import { pickSlides, MESSAGE_ITEM } from "../src/pco.ts";
import { pool } from "../src/db.ts";

const att = (id: string, filename: string, type: string, on: string) => ({ id, attributes: { filename, attachable_type: type }, relationships: { attachable: { data: { type, id: on } } } });

test("only the message slides are taken, not song charts", () => {
  assert.ok(MESSAGE_ITEM.test("Message & Evangelium")); assert.ok(MESSAGE_ITEM.test("Predigt")); assert.ok(!MESSAGE_ITEM.test("Opener"));
  const got = pickSlides([
    att("1", "Predigt 20.12.pptx", "Item", "msg"), att("2", "Guter Gott - G.pdf", "Arrangement", "a1"), att("3", "Ablauf.pdf", "Plan", "p1"),
    att("4", "Welcome.pptx", "Item", "welcome"), att("5", "Folien.key", "Media", "m1"), att("6", "Notizen.docx", "Item", "msg"),
  ], new Set(["msg"]), new Set(["m1"]));
  assert.deepEqual(got.map(a => a.id), ["1", "3", "5"]);
  pool.end();
});
