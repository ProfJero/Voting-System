// Cloudflare Worker: serves the app and proxies a fixed allowlist of Supabase
// RPC functions. The browser never talks to Supabase directly, so the page can
// run under a strict Content-Security-Policy (connect-src 'self').
import { ASSETS } from "./assets.js";

// Function name -> rate-limit bucket. Anything not listed is rejected.
export const RPC = {
  vs_public_state: "read",
  vs_candidate_photos: "read",
  vs_voter_login: "auth",
  vs_cast_vote: "auth",
  vs_voter_signout: "auth",
  vs_verify_receipt: "auth",
  vs_admin_login: "auth",
  vs_admin_logout: "write",
  vs_admin_state: "read",
  vs_admin_set_voting: "write",
  vs_admin_set_results_public: "write",
  vs_admin_set_timer: "write",
  vs_admin_add_position: "write",
  vs_admin_delete_position: "write",
  vs_admin_add_candidate: "write",
  vs_admin_delete_candidate: "write",
  vs_admin_add_voter: "write",
  vs_admin_import_voters: "write",
  vs_admin_reset_signin: "write",
  vs_admin_delete_voter: "write",
  vs_admin_generate_code: "write",
  vs_admin_generate_missing_codes: "write",
  vs_admin_change_pin: "auth",
  vs_admin_reset_votes: "write",
};

export const MAX_BODY = 512 * 1024;

export const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'none'",
    // The only third-party script: SheetJS, loaded on demand to read Excel files.
    "script-src 'self' https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; "),
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function withHeaders(res, extra = {}) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...extra })) h.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

function json(status, body, extra = {}) {
  return withHeaders(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } }),
    { "Cache-Control": "no-store", ...extra },
  );
}

async function limited(env, bucket, ip) {
  const binding = bucket === "auth" ? env.RL_AUTH : env.RL_API;
  if (!binding || typeof binding.limit !== "function") return false;
  try {
    const { success } = await binding.limit({ key: `${bucket}:${ip}` });
    return !success;
  } catch {
    return false; // fail open on limiter errors; the database still throttles sign-ins
  }
}

async function handleRpc(request, env, fn) {
  if (!Object.hasOwn(RPC, fn)) return json(404, { message: "Not found" });
  if (request.method !== "POST") return json(405, { message: "Method not allowed" }, { Allow: "POST" });

  // Block cross-site calls: browsers always send Origin on POST.
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return json(403, { message: "Forbidden" });

  const ct = request.headers.get("Content-Type") || "";
  if (!ct.toLowerCase().startsWith("application/json")) return json(415, { message: "Use application/json" });

  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > MAX_BODY) return json(413, { message: "Request too large" });

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (await limited(env, RPC[fn], ip)) {
    return json(429, { message: "Too many requests. Please wait a minute and try again." }, { "Retry-After": "60" });
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY) return json(413, { message: "Request too large" });
  let body;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return json(400, { message: "Invalid JSON" });
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return json(400, { message: "Invalid JSON" });
  for (const k of Object.keys(body)) {
    if (!/^p_[a-z_]{1,30}$/.test(k)) return json(400, { message: "Invalid parameter" });
  }

  if (!env.SUPABASE_URL || !env.SUPABASE_KEY) return json(500, { message: "Server is not configured" });

  const headers = { "Content-Type": "application/json", Accept: "application/json", apikey: env.SUPABASE_KEY };
  // Legacy JWT anon keys also go in Authorization; new sb_publishable_ keys must not.
  if (env.SUPABASE_KEY.startsWith("eyJ")) headers.Authorization = `Bearer ${env.SUPABASE_KEY}`;

  let upstream;
  try {
    upstream = await fetch(`${env.SUPABASE_URL.replace(/\/+$/, "")}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  } catch {
    return json(502, { message: "Could not reach the database. Please try again." });
  }

  const text = await upstream.text();
  if (upstream.ok) {
    return withHeaders(
      new Response(text || "null", { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } }),
      { "Cache-Control": "no-store" },
    );
  }
  // Pass through only the human-readable message raised by our SQL functions
  // (SQLSTATE P0001/22023/28000/55000). Hide internal errors.
  let message = "Something went wrong. Please try again.";
  let status = upstream.status >= 500 ? 502 : 400;
  try {
    const e = JSON.parse(text);
    if (e && ["22023", "28000", "55000", "P0001"].includes(e.code) && typeof e.message === "string") {
      message = e.message;
      if (e.code === "28000") status = 403;
    }
  } catch { /* keep generic message */ }
  return json(status, { message });
}

function serveAsset(request, pathname) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return withHeaders(new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } }));
  }
  const key = pathname === "/" ? "/index.html" : pathname;
  const a = ASSETS[key];
  if (!a) {
    return withHeaders(new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } }));
  }
  if (request.headers.get("If-None-Match") === a.etag) {
    return withHeaders(new Response(null, { status: 304, headers: { ETag: a.etag } }));
  }
  const body = a.base64 ? Uint8Array.from(atob(a.body), (c) => c.charCodeAt(0)) : a.body;
  return withHeaders(
    new Response(request.method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "Content-Type": a.type,
        ETag: a.etag,
        // HTML must revalidate so updates show immediately; other files are fingerprinted by ETag.
        "Cache-Control": a.type.startsWith("text/html") ? "no-cache" : "public, max-age=3600, must-revalidate",
      },
    }),
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") return json(200, { ok: true });
    const m = url.pathname.match(/^\/api\/rpc\/([a-z_]{1,64})$/);
    if (m) return handleRpc(request, env, m[1]);
    if (url.pathname.startsWith("/api/")) return json(404, { message: "Not found" });
    return serveAsset(request, url.pathname);
  },
};
