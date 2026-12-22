// Push messages (Web Push). Bundled per person, held back during quiet hours (21:00–7:30).
import webpush from "web-push";
import { Hono } from "hono";
import { cfg } from "./config.ts";
import { q, one } from "./db.ts";
import { vapid } from "./settings.ts";
import { changed } from "./realtime.ts";
import { randomBytes } from "node:crypto";
import type { Env } from "./auth.ts";

const pushReady = () => { const v = vapid(); if (!v.publicKey) return false; webpush.setVapidDetails(cfg.vapidSubject, v.publicKey, v.privateKey); return true; };

/** Sends an email through Resend. Returns false when email is not configured or fails. */
export async function sendEmail(to: string, subject: string, text: string): Promise<boolean> {
  if (!cfg.resendKey) return false;
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: cfg.mailFrom, to: [to], subject, text }),
    });
    if (!r.ok) console.error("resend", r.status, await r.text());
    return r.ok;
  } catch (e) { console.error("resend", e); return false; }
}

/** Pushes to every device of the person. Returns how many devices got it. */
export async function pushToPerson(personId: string, title: string, body: string, url = "/"): Promise<number> {
  if (!pushReady()) return 0;
  const subs = await q<{ id: number; endpoint: string; p256dh: string; auth: string }>(
    `select s.* from push_subscriptions s join users u on u.id = s.user_id where u.person_id = $1 and not u.disabled`, [personId]);
  let n = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify({ title, body, url }), { TTL: 86400 });
      n++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) await q("delete from push_subscriptions where id = $1", [s.id]); // device gone
      else console.error("push", e?.statusCode || e);
    }
  }
  return n;
}

// ---------- quiet hours and bundling ----------
const hm = () => { const [h, m] = new Intl.DateTimeFormat("en-GB", { timeZone: cfg.tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date()).split(":").map(Number); return h * 60 + m; };
/** Minutes until 7:30 when it is between 21:00 and 7:30, otherwise 0. */
export function quietFor(now = hm()): number {
  const start = 21 * 60, end = 7 * 60 + 30;
  if (now >= start) return 24 * 60 - now + end;
  if (now < end) return end - now;
  return 0;
}
const waiting = new Map<string, { texts: string[]; timer: NodeJS.Timeout | null }>();
/** Collects messages for a person for a minute (a meeting can hand out many tasks at once) and sends one push. */
export function queuePush(personId: string, text: string) {
  const w = waiting.get(personId) || { texts: [], timer: null };
  w.texts.push(text); waiting.set(personId, w);
  if (w.timer) return;
  const flush = async () => {
    const quiet = quietFor(); if (quiet) { w.timer = setTimeout(flush, quiet * 60_000); w.timer.unref?.(); return; }
    waiting.delete(personId);
    const u = await one<{ lang: string }>("select lang from users where person_id = $1 and not disabled limit 1", [personId]);
    const en = u?.lang === "en", n = w.texts.length;
    const body = n === 1 ? w.texts[0] : (en ? `${n} new things for you. First: ${w.texts[0]}` : `${n} neue Dinge für dich. Zuerst: ${w.texts[0]}`);
    await pushToPerson(personId, "Hey Church", body.slice(0, 300), "/#neu").catch(e => console.error("push", e));
  };
  w.timer = setTimeout(flush, 60_000);
  w.timer.unref?.(); // never keeps a process (or a test run) alive on its own
}

const newId = () => { const a = "abcdefghijklmnopqrstuvwxyz0123456789", b = randomBytes(20); let s = ""; for (const x of b) s += a[x % 36]; return s; };
async function trimNotes(to: string) {
  await q(`delete from documents where collection = 'notes' and id in (
            select id from documents where collection = 'notes' and data->>'to' = $1
            order by (data->>'at')::bigint desc nulls last offset $2)`, [to, cfg.notesKeepPerPerson]);
}
/** Writes a notification for a person from the server (shows in "New for you" and on the badge). */
export async function addNote(note: { to: string; kind: string; text: string; from?: string; taskId?: string }, push = true) {
  await q("insert into documents (collection, id, data) values ('notes', $1, $2)", [newId(), { ...note, text: note.text.slice(0, 300), at: Date.now(), read: false }]);
  await trimNotes(note.to); changed("notes");
  if (push) queuePush(note.to, note.text);
}
const nameOf = async (pid: string) => (await one<{ name: string }>("select data->>'name' as name from documents where collection = 'people' and id = $1", [pid]))?.name || "";
const langOf = async (pid: string) => (await one<{ lang: string }>("select lang from users where person_id = $1 and not disabled limit 1", [pid]))?.lang || "de";

/** A task got a new owner: the owner hears about it, whoever handed it out. */
export async function onTaskAssigned(task: { id: string; title?: string; owner?: string; due?: string }, by: string) {
  const to = task.owner || ""; if (!to || to === by) return;
  if (!(await one("select 1 from documents where collection = 'people' and id = $1", [to]))) return;
  const who = by ? await nameOf(by) : "", en = (await langOf(to)) === "en", title = String(task.title || "").slice(0, 200);
  const text = en ? `${who || "Someone"} gave you a task: ${title}` : `${who || "Jemand"} hat dir eine Aufgabe gegeben: ${title}`;
  await addNote({ to, kind: "task", text, from: by, taskId: task.id });
}

/** A shared live meeting started: everyone who belongs in it hears it right away (no one-minute bundling),
 *  except during quiet hours. The note also shows in "New for you". */
export async function onLiveStarted(live: { id: string; rid?: string; pid?: string; prj?: string; title?: string; host?: string }) {
  const host = live.host || "";
  let to: string[] = [];
  if (live.rid === "leadteam") to = (await q<{ person_id: string }>("select person_id from users where role in ('admin', 'staff') and not disabled and coalesce(person_id, '') <> ''")).map(r => r.person_id);
  else if (live.rid === "one-to-one") to = [live.pid || ""];
  else if (live.rid === "project" && live.prj) {
    const p = (await one<{ data: any }>("select data from documents where collection = 'projects' and id = $1", [live.prj]))?.data || {};
    to = [p.leader, p.sponsor, ...((p.team || []) as any[]).map(m => m?.pid)].filter(Boolean);
  }
  const who = host ? await nameOf(host) : "", title = String(live.title || "Meeting").slice(0, 120);
  for (const pid of [...new Set(to)].filter(x => x && x !== host)) {
    if (!(await one("select 1 from users where person_id = $1 and not disabled", [pid]))) continue;
    const en = (await langOf(pid)) === "en";
    const text = en ? `${title} has started${who ? " (" + who + " is leading)" : ""}. Tap to join.` : `${title} hat begonnen${who ? " (" + who + " moderiert)" : ""}. Tippe, um beizutreten.`;
    await addNote({ to: pid, kind: "meeting", text, from: host }, false);
    if (!quietFor()) await pushToPerson(pid, "Hey Church", text, "/#live").catch(e => console.error("push", e));
  }
}

/** Called after a notification ("notes" document) is created in the dashboard. */
/** Only things someone has to act on reach the phone: tasks, requests, questions about a task, being asked to lead a project.
 *  Everything else (celebrations, budget, support) stays a quiet note in "New for you". */
export const PUSH_KINDS = new Set(["task", "request", "question", "project"]);
export async function onNoteCreated(note: { to?: string; text?: string; kind?: string }) {
  if (!note.to) return;
  await trimNotes(note.to);
  if (PUSH_KINDS.has(String(note.kind || ""))) queuePush(note.to, String(note.text || "").slice(0, 300));
}

export const push = new Hono<Env>();
push.get("/api/push/key", c => c.json({ key: pushReady() ? vapid().publicKey : "" }));
push.post("/api/push/subscribe", async c => {
  const s = await c.req.json().catch(() => null);
  if (!s?.endpoint || !s?.keys?.p256dh || !s?.keys?.auth) return c.json({ code: "invalid_argument" }, 400);
  await q(`insert into push_subscriptions (user_id, endpoint, p256dh, auth) values ($1, $2, $3, $4)
           on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`,
    [c.get("user").id, s.endpoint, s.keys.p256dh, s.keys.auth]);
  return c.json({ ok: true });
});
push.post("/api/push/unsubscribe", async c => {
  const s = await c.req.json().catch(() => ({}));
  await q("delete from push_subscriptions where endpoint = $1 and user_id = $2", [String(s.endpoint || ""), c.get("user").id]);
  return c.json({ ok: true });
});
