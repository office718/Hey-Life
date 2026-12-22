// Morning push (Mon–Sat 7:30): today's tasks, and newly overdue tasks once, so each person gets at most one push a day.
// Tasks 3+ days overdue also leave a quiet note for whoever handed them out.
import cron from "node-cron";
import { cfg } from "./config.ts";
import { q, one } from "./db.ts";
import { changed } from "./realtime.ts";
import { pushToPerson, addNote } from "./notify.ts";
import { syncSlides } from "./pco.ts";

const todayIso = () => new Intl.DateTimeFormat("sv-SE", { timeZone: cfg.tz }).format(new Date()); // YYYY-MM-DD

// From January 2027, Monday's push reminds everyone of the weekly heart check (Growth area).
const heartLine = (day: string, en: boolean) => day >= "2027-01-04" && new Date(day + "T12:00:00Z").getUTCDay() === 1
  ? (en ? " And: your heart check for this week." : " Und: dein Herz-Check für diese Woche.") : "";

const addDaysIso = (d: string, n: number) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
type Task = { id: string; data: any };
const patchTask = (id: string, patch: object) => q("update documents set data = data || $2::jsonb, updated_at = now() where collection = 'tasks' and id = $1", [id, JSON.stringify(patch)]);

/** Tasks 3 or more days late tell whoever handed them out, once. */
export async function lateNotes(day: string) {
  const late = await q<Task>(`select id, data from documents where collection = 'tasks'
      and coalesce((data->>'done')::boolean, false) = false and coalesce(data->>'repeat', '') = ''
      and coalesce(data->>'due', '') <> '' and data->>'due' <= $1 and coalesce(data->>'lateNotified', '') = ''
      and coalesce(data->>'by', '') <> '' and data->>'by' <> coalesce(data->>'owner', '')`, [addDaysIso(day, -3)]);
  for (const t of late) {
    const owner = await one<{ name: string }>("select data->>'name' as name from documents where collection = 'people' and id = $1", [t.data.owner]);
    const u = await one<{ lang: string }>("select lang from users where person_id = $1 and not disabled limit 1", [t.data.by]);
    const en = u?.lang === "en", who = owner?.name || (en ? "Nobody" : "Niemand");
    await addNote({ to: t.data.by, kind: "late", text: en ? `${who}: 3+ days overdue: ${t.data.title}` : `${who}: seit 3+ Tagen überfällig: ${t.data.title}`, taskId: t.id }, false);
    await patchTask(t.id, { lateNotified: day });
  }
  if (late.length) changed("tasks");
}

export async function morningBriefing() {
  const day = todayIso();
  await lateNotes(day).catch(e => console.error("late notes", e));
  const people = await q<{ person_id: string; lang: string }>(
    `select u.person_id, min(u.lang) as lang from users u join push_subscriptions s on s.user_id = u.id
      where not u.disabled and u.person_id is not null group by u.person_id`);
  for (const r of people) {
    const open = await q<Task>(`select id, data from documents where collection = 'tasks' and data->>'owner' = $1
        and coalesce((data->>'done')::boolean, false) = false`, [r.person_id]);
    const n = open.filter(t => t.data.due === day).length;
    const late = open.filter(t => t.data.due && t.data.due < day);
    const fresh = late.filter(t => !t.data.remindedAt && !t.data.repeat).sort((a, b) => String(b.data.due).localeCompare(String(a.data.due)));
    if (!n && !late.length && !heartLine(day, false)) continue;
    const en = r.lang === "en";
    let body = en
      ? `${n} task${n === 1 ? "" : "s"} for today${late.length ? `, ${late.length} overdue` : ""}. Start with your priorities.`
      : `${n} Aufgabe${n === 1 ? "" : "n"} für heute${late.length ? `, ${late.length} überfällig` : ""}. Starte mit deinen Prioritäten.`;
    if (fresh.length) {
      const first = String(fresh[0].data.title || "").slice(0, 120), more = fresh.length - 1;
      body = (en ? `Overdue: ${first}${more ? ` (+${more} more)` : ""}. Done, move it or hand it on? ` : `Überfällig: ${first}${more ? ` (+${more} weitere)` : ""}. Erledigt, verschieben oder abgeben? `) + body;
    }
    await pushToPerson(r.person_id, en ? "Good morning" : "Guten Morgen", body + heartLine(day, en), "/");
    for (const t of fresh) await patchTask(t.id, { remindedAt: day });
    if (fresh.length) changed("tasks");
  }
}

/** Live meetings are working copies: an open one is closed after 12 hours, a finished one removed after a day.
 *  What counts is the saved meeting in "meetings". */
export async function cleanLive() {
  const gone = await q(`delete from documents where collection = 'live' and (
      (data->>'status' = 'open' and coalesce((data->>'startedAt')::bigint, 0) < $1) or
      (data->>'status' <> 'open' and updated_at < now() - interval '1 day')) returning id`, [Date.now() - 12 * 3600e3]);
  if (gone.length) changed("live");
}

export function startJobs() {
  cron.schedule("40 * * * *", () => { cleanLive().catch(e => console.error("live cleanup", e)); }, { timezone: cfg.tz });
  // Sunday slides from Planning Center: every hour from 7:10 to 22:10.
  cron.schedule("10 7-22 * * *", () => { syncSlides().then(r => { if (r.added.length || r.updated.length) console.log("pco slides", r); }).catch(e => console.error("pco slides", e?.message || e)); }, { timezone: cfg.tz });
  if (!cfg.briefingCron) return;
  cron.schedule(cfg.briefingCron, () => { morningBriefing().catch(e => console.error("briefing", e)); }, { timezone: cfg.tz });
}
