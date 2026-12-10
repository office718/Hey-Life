// Server-side secrets that an admin can set from the app. They never go back to the browser.
import { cfg } from "./config.ts";
import { q, one } from "./db.ts";
import webpush from "web-push";

let storedAiKey = "";
let storedImageKey = "";
/** OpenAI key for pictures: .env (OPENAI_API_KEY) wins, otherwise the one an admin saved. */
export const imageKey = () => process.env.OPENAI_API_KEY || storedImageKey;
export const imageModel = () => process.env.IMAGE_MODEL || "gpt-image-2.5-flare";
export const looksLikeOpenAIKey = (k: string) => /^sk-[A-Za-z0-9_\-]{20,300}$/.test(k);
export function imageStatus() { const k = imageKey(); return { set: !!k, source: process.env.OPENAI_API_KEY ? "server" : k ? "app" : "", hint: keyHint(k), model: imageModel() }; }
export async function checkOpenAIKey(k: string): Promise<boolean | null> {
  try {
    const r = await fetch("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${k}` }, signal: AbortSignal.timeout(15_000) });
    if (r.ok) return true; if (r.status === 401 || r.status === 403) return false; return null;
  } catch { return null; }
}
export async function saveImageKey(k: string, userId: number) {
  await q(`insert into app_settings (key, value, updated_by) values ('openai_key', $1, $2)
    on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [k, userId]);
  storedImageKey = k;
}
export async function removeImageKey() { await q("delete from app_settings where key = 'openai_key'"); storedImageKey = ""; }
let vapidKeys = { publicKey: "", privateKey: "" };

/** Push keys: from .env if set, otherwise created once and kept in app_settings. */
export const vapid = () => cfg.vapidPublic && cfg.vapidPrivate ? { publicKey: cfg.vapidPublic, privateKey: cfg.vapidPrivate } : vapidKeys;

/** The Anthropic key in use: the .env value wins, otherwise the one an admin saved in the app. */
export const aiKey = () => cfg.anthropicKey || storedAiKey;

export async function loadSettings() {
  const r = await one<{ value: string }>("select value from app_settings where key = 'anthropic_key'");
  storedAiKey = r?.value || "";
  storedImageKey = (await one<{ value: string }>("select value from app_settings where key = 'openai_key'"))?.value || "";
  if (!(cfg.vapidPublic && cfg.vapidPrivate)) {
    const v = await one<{ value: string }>("select value from app_settings where key = 'vapid'");
    if (v?.value) vapidKeys = JSON.parse(v.value);
    else {
      vapidKeys = webpush.generateVAPIDKeys();
      await q("insert into app_settings (key, value) values ('vapid', $1) on conflict (key) do nothing", [JSON.stringify(vapidKeys)]);
      const again = await one<{ value: string }>("select value from app_settings where key = 'vapid'");
      if (again?.value) vapidKeys = JSON.parse(again.value);
    }
  }
}

export const looksLikeAnthropicKey = (k: string) => /^sk-ant-[A-Za-z0-9_-]{20,200}$/.test(k);

/** Shows only the last four characters, so an admin can recognise the key. */
export const keyHint = (k: string) => (k ? "…" + k.slice(-4) : "");

export function aiStatus() {
  const source = cfg.anthropicKey ? "server" : storedAiKey ? "app" : "";
  return { set: !!aiKey(), source, hint: keyHint(aiKey()), model: cfg.anthropicModel };
}

/** Checks the key with Anthropic before saving: true if it works, false if Anthropic rejects it, null if Anthropic can't be reached. */
export async function checkAnthropicKey(k: string): Promise<boolean | null> {
  try {
    const r = await fetch("https://api.anthropic.com/v1/models?limit=1", { headers: { "x-api-key": k, "anthropic-version": "2023-06-01" }, signal: AbortSignal.timeout(15_000) });
    if (r.ok) return true;
    if (r.status === 401 || r.status === 403) return false;
    return null;
  } catch { return null; }
}

export async function saveAiKey(k: string, userId: number) {
  await q(`insert into app_settings (key, value, updated_by) values ('anthropic_key', $1, $2)
    on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [k, userId]);
  storedAiKey = k;
}

export async function removeAiKey() {
  await q("delete from app_settings where key = 'anthropic_key'");
  storedAiKey = "";
}
