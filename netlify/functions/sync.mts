import { getStore } from "@netlify/blobs";
import type { Config, Context } from "@netlify/functions";

interface HistoryEntry {
  id: string;
  createdAt?: number;
  date: string;
  shortDate?: string;
  mode: string;
  playStyle?: string;
  batchSplit?: number | null;
  batchIndex?: number | null;
  total: number;
  correct: number;
  wrong: number;
  rate: number;
  wrongChars?: string[];
}

interface CharStat {
  correct: number;
  wrong: number;
}

interface SyncPayload {
  words: string[];
  wordsUpdatedAt: number;
  mistakes: string[];
  mistakesUpdatedAt: number;
  history: HistoryEntry[];
  charStats: Record<string, CharStat>;
  statsClearedAt: number;
  pronounceMap?: Record<string, string>;
  pronounceUpdatedAt?: number;
  updatedAt: number;
}

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

function sanitizeProfile(raw: string | null | undefined): string {
  const cleaned = (raw ?? "default").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 32) : "default";
}

function sanitizeCharList(input: unknown, maxLen: number): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || Array.from(trimmed).length !== 1) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length >= maxLen) break;
    }
  }
  return out;
}

function sanitizeHistory(input: unknown): HistoryEntry[] {
  if (!Array.isArray(input)) return [];
  const out: HistoryEntry[] = [];
  for (const item of input.slice(0, 50)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    out.push({
      id: typeof r.id === "string" && r.id.length > 0 ? r.id.slice(0, 64) : `${Date.now()}-${out.length}`,
      createdAt: typeof r.createdAt === "number" ? r.createdAt : undefined,
      date: typeof r.date === "string" ? r.date.slice(0, 32) : "",
      shortDate: typeof r.shortDate === "string" ? r.shortDate.slice(0, 16) : undefined,
      mode: typeof r.mode === "string" ? r.mode.slice(0, 24) : "random",
      playStyle: r.playStyle === "listen" ? "listen" : "read",
      batchSplit: r.batchSplit === 9 ? 9 : (r.batchSplit === 5 ? 5 : null),
      batchIndex: typeof r.batchIndex === "number" ? r.batchIndex : null,
      total: Math.max(0, Math.min(5000, Number(r.total) || 0)),
      correct: Math.max(0, Math.min(5000, Number(r.correct) || 0)),
      wrong: Math.max(0, Math.min(5000, Number(r.wrong) || 0)),
      rate: Math.max(0, Math.min(100, Number(r.rate) || 0)),
      wrongChars: sanitizeCharList(r.wrongChars, 500),
    });
  }
  return out;
}

function sanitizeCharStats(input: unknown): Record<string, CharStat> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out: Record<string, CharStat> = {};
  let count = 0;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (count >= 2000) break;
    if (Array.from(k).length !== 1 || !v || typeof v !== "object") continue;
    const st = v as Record<string, unknown>;
    out[k] = {
      correct: Math.max(0, Math.min(100000, Number(st.correct) || 0)),
      wrong: Math.max(0, Math.min(100000, Number(st.wrong) || 0)),
    };
    count++;
  }
  return out;
}

function sanitizePronounceMap(input: unknown): Record<string, string> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (count >= 300) break;
    if (typeof v !== "string") continue;
    const key = k.trim();
    const val = v.trim();
    if (Array.from(key).length !== 1 || val.length === 0 || Array.from(val).length > 8) continue;
    out[key] = val;
    count++;
  }
  return out;
}

export default async (req: Request, context: Context) => {
  const isProd = context.deploy?.context === "production";
  const storeName = isProd ? "chinese-study-sync" : "chinese-study-sync-preview";
  const store = getStore({ name: storeName, consistency: "strong" });

  const url = new URL(req.url);
  const profile = sanitizeProfile(url.searchParams.get("profile"));
  const blobKey = `state-${profile}`;

  if (req.method === "GET") {
    try {
      const existing = await store.get(blobKey, { type: "json" });
      if (existing === null) {
        return new Response(JSON.stringify({ ok: true, exists: false, data: null }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      return new Response(JSON.stringify({ ok: true, exists: true, data: existing }), {
        status: 200,
        headers: JSON_HEADERS,
      });
    } catch (err) {
      console.error("Failed to read sync blob:", err);
      return new Response(JSON.stringify({ ok: false, error: "read_failed" }), {
        status: 500,
        headers: JSON_HEADERS,
      });
    }
  }

  if (req.method === "POST") {
    try {
      const raw = await req.json();
      if (!raw || typeof raw !== "object") {
        return new Response(JSON.stringify({ ok: false, error: "invalid_payload" }), {
          status: 400,
          headers: JSON_HEADERS,
        });
      }

      const body = raw as Record<string, unknown>;
      const payload: SyncPayload = {
        words: sanitizeCharList(body.words, 2000),
        wordsUpdatedAt: Number(body.wordsUpdatedAt) || 0,
        mistakes: sanitizeCharList(body.mistakes, 2000),
        mistakesUpdatedAt: Number(body.mistakesUpdatedAt) || 0,
        history: sanitizeHistory(body.history),
        charStats: sanitizeCharStats(body.charStats),
        statsClearedAt: Number(body.statsClearedAt) || 0,
        pronounceMap: sanitizePronounceMap(body.pronounceMap),
        pronounceUpdatedAt: Number(body.pronounceUpdatedAt) || 0,
        updatedAt: Date.now(),
      };

      if (payload.words.length === 0) {
        return new Response(JSON.stringify({ ok: false, error: "empty_words" }), {
          status: 400,
          headers: JSON_HEADERS,
        });
      }

      await store.setJSON(blobKey, payload);

      return new Response(JSON.stringify({ ok: true, data: payload }), {
        status: 200,
        headers: JSON_HEADERS,
      });
    } catch (err) {
      console.error("Failed to write sync blob:", err);
      return new Response(JSON.stringify({ ok: false, error: "write_failed" }), {
        status: 500,
        headers: JSON_HEADERS,
      });
    }
  }

  return new Response(JSON.stringify({ ok: false, error: "method_not_allowed" }), {
    status: 405,
    headers: JSON_HEADERS,
  });
};

export const config: Config = {
  path: "/api/sync",
  method: ["GET", "POST"],
};
