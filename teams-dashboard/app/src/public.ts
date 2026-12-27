// Public, read-only data for the church website (heychurch.de, built with Lovable).
// Only what the website already shows: Sunday date, sermon title and series, preacher name.
import { Hono } from "hono";
import { q } from "./db.ts";
import { cfg } from "./config.ts";

export type PublicCelebration = { date: string; title: string; subtitle: string; series: string; preacher: string };

const str = (v: unknown, max: number) => typeof v === "string" ? v.trim().slice(0, max) : "";

/** Upcoming entries of the preaching plan ("weeks"), from `fromDate` on, oldest first. */
export function publicCelebrations(rows: { id: string; data: any }[], fromDate: string, limit = 12): PublicCelebration[] {
  return rows
    .filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.id) && r.id >= fromDate)
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, limit)
    .map(r => ({ date: r.id, title: str(r.data?.title, 200), subtitle: str(r.data?.subtitle, 300), series: str(r.data?.series, 200), preacher: str(r.data?.preacher, 100) }));
}

/** Today's date in the church's time zone (YYYY-MM-DD). */
export const localToday = (now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: cfg.tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

export const pub = new Hono();
const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" };
pub.options("/public/celebrations.json", c => c.body(null, 204, cors));
pub.get("/public/celebrations.json", async c => {
  const rows = await q<{ id: string; data: any }>("select id, data from documents where collection = 'weeks' and id >= $1", [localToday()]);
  return c.json({ updated: new Date().toISOString(), celebrations: publicCelebrations(rows, localToday()) }, 200, { ...cors, "cache-control": "public, max-age=300" });
});
