import { test } from "node:test";
import assert from "node:assert/strict";
import { publicCelebrations } from "../src/public.ts";

test("the website gets only upcoming Sundays and only public fields", () => {
  const rows = [
    { id: "2026-12-20", data: { title: "Alt", preacher: "Victor A." } },
    { id: "2027-01-10", data: { title: "Hörst du mich?", series: "Gottes Stimme hören 1/3", preacher: "Michi W.", idea: "intern", points: [{ t: "x" }], extras: [{ a: 1 }] } },
    { id: "2027-01-03", data: { title: "Mittendrin stecken", preacher: "Victor A." } },
    { id: "kalender", data: { title: "kein Sonntag" } },
  ];
  const out = publicCelebrations(rows, "2026-12-27");
  assert.deepEqual(out.map(x => x.date), ["2027-01-03", "2027-01-10"]);
  assert.deepEqual(Object.keys(out[1]).sort(), ["date", "preacher", "series", "subtitle", "title"]);
  assert.equal(out[1].preacher, "Michi W.");
  assert.equal(out[0].series, "");
});
