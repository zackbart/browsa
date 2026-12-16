import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { MAX_FILE_BYTES, safeDownloadName, safeUploadName } from "../src/files.ts";

function fail(message: string): never {
  process.stderr.write(message + "\n");
  process.exit(1);
}

function authHeaders() {
  const headers: Record<string, string> = {};
  if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
    headers["CF-Access-Client-Id"] = process.env.CF_ACCESS_CLIENT_ID;
    headers["CF-Access-Client-Secret"] = process.env.CF_ACCESS_CLIENT_SECRET;
  }
  if (process.env.CF_ACCESS_JWT) {
    headers["cf-access-token"] = process.env.CF_ACCESS_JWT;
    headers["Cf-Access-Jwt-Assertion"] = process.env.CF_ACCESS_JWT;
  }
  if (process.env.BROWSA_TOKEN) {
    headers["Authorization"] = `Bearer ${process.env.BROWSA_TOKEN}`;
  }
  return headers;
}

function endpoint(path: string) {
  const raw = process.env.BROWSA_MCP_URL;
  if (!raw || !URL.canParse(raw)) fail("Set BROWSA_MCP_URL to the Browsa MCP endpoint URL.");
  const parsed = new URL(raw);
  return `${parsed.origin}${path}`;
}

const [command, session, arg1, arg2] = process.argv.slice(2);
if (!command || !session || !arg1) {
  fail("Usage: node scripts/file.ts upload <session> <local-file> [name] | download <session> <name> <local-dest>");
}

if (command === "upload") {
  const localPath = arg1;
  const name = arg2 ?? basename(localPath);
  if (!safeUploadName(name)) fail("Invalid upload filename.");
  const info = await lstat(localPath).catch(() => fail("Cannot read local file."));
  if (!info.isFile()) fail("Upload target must be a regular file.");
  if (info.size > MAX_FILE_BYTES) fail(`File exceeds ${MAX_FILE_BYTES} bytes.`);
  const bytes = await readFile(localPath);
  const response = await fetch(endpoint("/files/upload"), {
    method: "POST",
    redirect: "manual",
    headers: {
      ...authHeaders(),
      "Content-Type": "application/octet-stream",
      "X-Browsa-Session": session,
      "X-Browsa-Filename": name,
    },
    body: bytes,
  });
  if (response.status >= 300 && response.status < 400) {
    fail("Authentication required (redirected by Access). Pass matching Cloudflare Access credentials.");
  }
  const text = await response.text();
  if (!response.ok) fail(text || `Upload failed (${response.status}).`);
  if (!(response.headers.get("content-type") ?? "").includes("application/json")) {
    fail("Unexpected non-JSON upload response. Check Access authentication and BROWSA_MCP_URL.");
  }
  process.stdout.write(text.trim() + "\n");
} else if (command === "download") {
  const name = arg1;
  const destPath = arg2;
  if (!destPath) fail("Usage: node scripts/file.ts download <session> <name> <local-dest>");
  if (!safeDownloadName(name)) fail("Invalid download filename.");
  const response = await fetch(endpoint("/files/download"), {
    method: "GET",
    redirect: "manual",
    headers: {
      ...authHeaders(),
      "X-Browsa-Session": session,
      "X-Browsa-Filename": name,
    },
  });
  if (response.status >= 300 && response.status < 400) {
    fail("Authentication required (redirected by Access). Pass matching Cloudflare Access credentials.");
  }
  if (!response.ok) fail((await response.text()) || `Download failed (${response.status}).`);
  if (!(response.headers.get("content-type") ?? "").includes("application/octet-stream")) {
    fail("Unexpected non-binary download response. Check Access authentication and BROWSA_MCP_URL.");
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_FILE_BYTES) fail(`Download exceeds ${MAX_FILE_BYTES} bytes.`);
  const handle = await open(destPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  process.stdout.write(JSON.stringify({ saved: destPath, name, size: bytes.length, sha256 }) + "\n");
} else {
  fail("Unknown command. Use upload or download.");
}
