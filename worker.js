/**
 * LOADERS bug report relay.
 *
 * One HTTPS endpoint that turns a JSON bug report from the LOADERS desktop app
 * into a GitHub issue, so any user can report an error without a GitHub account
 * and without a token ever shipping inside the app.
 *
 * The GitHub token lives only in the Worker secret GITHUB_TOKEN.
 */

const REPO_OWNER = "ziaddotdev";
const REPO_NAME = "loaders-desktop";
const ISSUE_LABELS = ["bug"];

// Abuse protection. Free plan: 100k requests/day, 10 ms CPU per request.
const MAX_BODY_BYTES = 24 * 1024; // hard cap on the request body
const RATE_MAX = 5; // reports allowed per IP per window
const RATE_WINDOW = 600; // seconds
const DEDUPE_WINDOW = 900; // seconds: identical report_id is ignored
const GITHUB_TIMEOUT_MS = 8000;

const LIMITS = {
  app_version: 64,
  os: 160,
  timestamp: 40,
  operation: 120,
  error_message: 2000,
  stack: 8000,
  log: 12000,
  report_id: 64,
};

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS, ...extra },
  });
}

function fail(status, error, message, extra = {}) {
  return json({ ok: false, error, message }, status, extra);
}

/** Strip control characters, normalise newlines, trim, cap length. */
function clean(value, max) {
  if (typeof value !== "string") return "";
  const s = value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
  if (s.length <= max) return s;
  return s.slice(0, max) + "\n…[truncated]";
}

/** Wrap text in a code fence that the text itself cannot close. */
function fence(text) {
  const longest = (text.match(/`+/g) || []).reduce((m, run) => Math.max(m, run.length), 0);
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}text\n${text}\n${ticks}`;
}

/** Stop @handles in user-supplied text from pinging GitHub users. */
function defang(text) {
  return text.replace(
    /(^|[^\w@/])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)/g,
    "$1@\u200B$2",
  );
}

function oneLine(text, max) {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + "…";
}

async function sha256Hex(input) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Cache-API counter: per-colo, no extra storage, free. */
async function bumpCounter(key, windowSeconds) {
  const cache = caches.default;
  const cacheKey = new Request(`https://rate-limit.invalid/${key}`, { method: "GET" });
  const hit = await cache.match(cacheKey);
  const current = hit ? Number(await hit.text()) || 0 : 0;
  if (current >= RATE_MAX) return { allowed: false, count: current };
  const next = new Response(String(current + 1), {
    headers: { "cache-control": `max-age=${windowSeconds}` },
  });
  await cache.put(cacheKey, next);
  return { allowed: true, count: current + 1 };
}

async function seenRecently(key, windowSeconds) {
  const cache = caches.default;
  const cacheKey = new Request(`https://dedupe.invalid/${key}`, { method: "GET" });
  const hit = await cache.match(cacheKey);
  if (hit) return true;
  await cache.put(cacheKey, new Response("1", { headers: { "cache-control": `max-age=${windowSeconds}` } }));
  return false;
}

function buildIssueBody(r) {
  const lines = [
    "### Auto-reported from the LOADERS desktop app",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| App version | \`${r.app_version}\` |`,
    `| OS | ${defang(r.os).replace(/\|/g, "\\|")} |`,
    `| Operation | \`${r.operation}\` |`,
    `| Reported at | ${r.timestamp} |`,
    `| Report ID | \`${r.report_id}\` |`,
    `| Reporter (hashed network) | \`${r.reporter}\` |`,
    "",
    "**Error**",
    "",
    fence(defang(r.error_message)),
  ];

  if (r.stack) {
    lines.push("", "**Stack**", "", fence(defang(r.stack)));
  }

  if (r.log) {
    const logLines = r.log.split("\n").length;
    lines.push("", `**Log slice** (${logLines} lines)`, "", fence(defang(r.log)));
  }

  lines.push(
    "",
    "---",
    "",
    "_Filed by the bug-report relay (Cloudflare Worker). The reporter did not need a GitHub account._",
  );
  return lines.join("\n");
}

async function fileIssue(env, report) {
  const title = `[auto] ${report.app_version} — ${oneLine(report.error_message, 80)}`;
  const res = await fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/issues`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "loaders-bug-report-worker",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify({
      title: oneLine(title, 120),
      body: buildIssueBody(report),
      labels: ISSUE_LABELS,
    }),
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });

  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = {};
  }

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      message: typeof data.message === "string" ? data.message : text.slice(0, 300),
    };
  }
  return { ok: true, number: data.number, url: data.html_url };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
      return json({ ok: true, service: "loaders-bug-report", endpoint: "/report" });
    }

    if (url.pathname !== "/report" && url.pathname !== "/") {
      return fail(404, "not_found", "Unknown path. POST /report.");
    }

    if (request.method !== "POST") {
      return fail(405, "method_not_allowed", "Use POST.");
    }

    if (!env.GITHUB_TOKEN) {
      return fail(500, "not_configured", "The relay has no GitHub token configured.");
    }

    const declared = Number(request.headers.get("content-length") || "0");
    if (declared > MAX_BODY_BYTES) {
      return fail(413, "payload_too_large", `Report must be under ${MAX_BODY_BYTES} bytes.`);
    }

    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const reporter = (await sha256Hex(`loaders:${ip}`)).slice(0, 12);

    const limit = await bumpCounter(`ip/${reporter}`, RATE_WINDOW);
    if (!limit.allowed) {
      return fail(
        429,
        "rate_limited",
        "Too many reports from this network. Please try again later.",
        { "retry-after": String(RATE_WINDOW) },
      );
    }

    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return fail(413, "payload_too_large", `Report must be under ${MAX_BODY_BYTES} bytes.`);
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return fail(400, "invalid_json", "Body must be JSON.");
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return fail(400, "invalid_json", "Body must be a JSON object.");
    }

    const report = {
      app_version: clean(payload.app_version, LIMITS.app_version),
      os: clean(payload.os, LIMITS.os),
      timestamp: clean(payload.timestamp, LIMITS.timestamp),
      operation: clean(payload.operation, LIMITS.operation) || "unknown",
      error_message: clean(payload.error_message, LIMITS.error_message),
      stack: clean(payload.stack, LIMITS.stack),
      log: clean(payload.log, LIMITS.log),
      report_id: clean(payload.report_id, LIMITS.report_id),
      reporter,
    };

    const missing = ["app_version", "os", "error_message"].filter((k) => !report[k]);
    if (missing.length) {
      return fail(400, "missing_fields", `Missing required field(s): ${missing.join(", ")}.`);
    }

    if (!report.timestamp || Number.isNaN(Date.parse(report.timestamp))) {
      report.timestamp = new Date().toISOString();
    }
    if (!report.report_id) {
      report.report_id = (await sha256Hex(`${report.app_version}|${report.operation}|${report.error_message}`)).slice(0, 12);
    }

    const duplicate = await seenRecently(`id/${report.report_id}`, DEDUPE_WINDOW);
    if (duplicate) {
      return json({ ok: true, deduped: true, message: "This report was already received." }, 200);
    }

    let filed;
    try {
      filed = await fileIssue(env, report);
    } catch (err) {
      const reason = err && err.name === "TimeoutError" ? "GitHub timed out." : "Could not reach GitHub.";
      return fail(502, "upstream_error", reason);
    }

    if (!filed.ok) {
      return fail(502, "github_rejected", `GitHub rejected the issue (HTTP ${filed.status}).`, {
        detail: filed.message,
      });
    }

    return json({ ok: true, issue: filed.number, url: filed.url }, 201);
  },
};
