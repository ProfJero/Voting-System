// Packs the Worker modules (gzip + base64) for deployment through the
// Cloudflare API when wrangler cannot reach api.cloudflare.com directly.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import zlib from "node:zlib";
const root = new URL("..", import.meta.url).pathname;
const modules = {
  "index.js": readFileSync(root + "worker/src/index.js", "utf8"),
  "assets.js": readFileSync(root + "worker/src/assets.js", "utf8"),
};
const json = JSON.stringify(modules);
const b64 = zlib.gzipSync(json, { level: 9 }).toString("base64");
mkdirSync(root + "dist", { recursive: true });
writeFileSync(root + "dist/deploy.b64", b64);
console.log("raw", json.length, "packed", b64.length, "sha256", createHash("sha256").update(json).digest("hex"));
