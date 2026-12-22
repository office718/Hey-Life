// Write log: every write through the data API or the MCP server, with user, time and outcome.
import type { User } from "./auth.ts";
import { q } from "./db.ts";

export type AuditEntry = { user: User | null; source: "app" | "mcp"; action: string; collection: string; docId?: string; outcome: "ok" | "rejected" | "error"; detail?: Record<string, unknown> };

export async function audit(e: AuditEntry) {
  const line = { at: new Date().toISOString(), user: e.user?.login || "", source: e.source, action: e.action, collection: e.collection, id: e.docId || "", outcome: e.outcome, ...(e.detail ? { detail: e.detail } : {}) };
  console.log("audit", JSON.stringify(line));
  try {
    await q("insert into audit_log (user_id, login, source, action, collection, doc_id, outcome, detail) values ($1, $2, $3, $4, $5, $6, $7, $8)",
      [e.user?.id ?? null, e.user?.login || "", e.source, e.action, e.collection, e.docId || "", e.outcome, e.detail || {}]);
  } catch (err) { console.error("audit", err); } // the log must never block a write that already happened
}
