import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_UPLOAD_BASE64 = Math.ceil(MAX_FILE_BYTES / 3) * 4;
export const DOWNLOAD_CHUNK_BYTES = 256 * 1024;
const MAX_SESSION_FILES = 16;
const MAX_SESSION_BYTES = 8 * 1024 * 1024;

export type DownloadEntry = {
  name: string;
  size: number;
};

export type DownloadChunk = {
  name: string;
  size: number;
  offset: number;
  nextOffset?: number;
  data: string;
};

export type StagedUpload = {
  file: string;
  name: string;
  size: number;
};

type SnapshotEntry = {
  size: number;
  mtimeMs: number;
};

const tempPattern = /\.(?:crdownload|tmp|part)$/i;
const uploadNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function safeUploadName(name: string) {
  return uploadNamePattern.test(name);
}

export function safeDownloadName(name: string) {
  if (!name || name.length > 200 || name === "." || name === ".." || name.startsWith(".")) return false;
  if (/[\\/\0]/.test(name) || tempPattern.test(name)) return false;
  return true;
}

async function scanDirectory(dir: string) {
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files: { name: string; size: number; mtimeMs: number }[] = [];
  let activeTemp = false;
  let oversizedTemp = false;
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const stat = await lstat(join(dir, name)).catch(() => undefined);
    if (!stat || !stat.isFile()) continue;
    if (tempPattern.test(name)) {
      activeTemp = true;
      if (stat.size > MAX_FILE_BYTES) oversizedTemp = true;
      continue;
    }
    if (!safeDownloadName(name)) continue;
    files.push({ name, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  return { files, activeTemp, oversizedTemp };
}

export async function pruneDownloads(dir: string) {
  const { files } = await scanDirectory(dir);
  const kept: { name: string; size: number; mtimeMs: number }[] = [];
  for (const item of files) {
    if (item.size > MAX_FILE_BYTES) {
      await unlink(join(dir, item.name)).catch(() => {});
      continue;
    }
    kept.push(item);
  }
  kept.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  let total = 0;
  for (let i = 0; i < kept.length; i++) {
    const item = kept[i]!;
    if (i >= MAX_SESSION_FILES || total + item.size > MAX_SESSION_BYTES) {
      await unlink(join(dir, item.name)).catch(() => {});
    } else {
      total += item.size;
    }
  }
}

export async function listDownloads(dir: string): Promise<DownloadEntry[]> {
  await pruneDownloads(dir);
  const { files } = await scanDirectory(dir);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return files.map(({ name, size }) => ({ name, size }));
}

export async function snapshotDownloads(dir: string): Promise<Map<string, SnapshotEntry>> {
  const { files } = await scanDirectory(dir);
  return new Map(files.map(item => [item.name, { size: item.size, mtimeMs: item.mtimeMs }]));
}

export async function waitForNewDownload(
  dir: string,
  before: ReadonlyMap<string, SnapshotEntry>,
  signal: AbortSignal,
  timeoutMs = 15000,
): Promise<DownloadEntry> {
  const deadline = Date.now() + timeoutMs;
  let candidate: { name: string; size: number } | undefined;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const { files, activeTemp, oversizedTemp } = await scanDirectory(dir);
    if (oversizedTemp) throw new Error("Download exceeds size limit");
    const fresh = files
      .filter(item => {
        const previous = before.get(item.name);
        return !previous || previous.mtimeMs !== item.mtimeMs || previous.size !== item.size;
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
    const latest = fresh[0];
    if (latest && !activeTemp) {
      if (latest.size > MAX_FILE_BYTES) {
        await unlink(join(dir, latest.name)).catch(() => {});
        throw new Error("Download exceeds size limit");
      }
      if (candidate && candidate.name === latest.name && candidate.size === latest.size) {
        await pruneDownloads(dir);
        return { name: latest.name, size: latest.size };
      }
      candidate = { name: latest.name, size: latest.size };
    } else {
      candidate = undefined;
    }
    await delay(100, undefined, { signal });
  }
  throw new Error("Download not confirmed");
}

export async function readDownloadChunk(dir: string, name: string, offset = 0): Promise<DownloadChunk> {
  if (!safeDownloadName(name)) throw new Error("Invalid download name");
  const path = join(dir, name);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("Unsupported download");
    if (offset < 0 || offset > stat.size) throw new Error("Invalid download offset");
    const length = Math.min(DOWNLOAD_CHUNK_BYTES, stat.size - offset);
    const bytes = Buffer.alloc(length);
    const { bytesRead } = length > 0 ? await file.read(bytes, 0, length, offset) : { bytesRead: 0 };
    const nextOffset = offset + bytesRead < stat.size ? offset + bytesRead : undefined;
    return {
      name,
      size: stat.size,
      offset,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      data: bytes.subarray(0, bytesRead).toString("base64"),
    };
  } finally {
    await file.close();
  }
}

export async function readDownloadBytes(dir: string, name: string): Promise<{ name: string; size: number; bytes: Buffer }> {
  if (!safeDownloadName(name)) throw new Error("Invalid download name");
  const path = join(dir, name);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("Unsupported download");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await file.read(bytes, offset, stat.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return { name, size: offset, bytes: bytes.subarray(0, offset) };
  } finally {
    await file.close();
  }
}

async function pruneUploads(dir: string) {
  const ids = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const items: { id: string; size: number; mtimeMs: number }[] = [];
  for (const id of ids) {
    if (!uuidPattern.test(id)) {
      await rm(join(dir, id), { recursive: true, force: true }).catch(() => {});
      continue;
    }
    const sub = join(dir, id);
    const names = await readdir(sub).catch(() => []);
    const name = names[0];
    if (!name || !safeUploadName(name)) {
      await rm(sub, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    const stat = await lstat(join(sub, name)).catch(() => undefined);
    if (!stat || !stat.isFile() || stat.size > MAX_FILE_BYTES) {
      await rm(sub, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    items.push({ id, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (i >= MAX_SESSION_FILES || total + item.size > MAX_SESSION_BYTES) {
      await rm(join(dir, item.id), { recursive: true, force: true }).catch(() => {});
    } else {
      total += item.size;
    }
  }
}

export async function stageUpload(dir: string, name: string, bytes: Buffer): Promise<StagedUpload> {
  if (!safeUploadName(name)) throw new Error("Invalid upload name");
  if (bytes.length > MAX_FILE_BYTES) throw new Error("File exceeds size limit");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const sub = join(dir, id);
  await mkdir(sub, { mode: 0o700 });
  const target = join(sub, name);
  const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(bytes);
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(sub, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  await handle.close();
  await pruneUploads(dir);
  return { file: id, name, size: bytes.length };
}

export async function resolveStagedUpload(dir: string, id: string): Promise<{ path: string; name: string; size: number } | undefined> {
  if (!uuidPattern.test(id)) return;
  const sub = join(dir, id);
  const names = await readdir(sub).catch(() => undefined);
  if (!names || names.length !== 1) return;
  const name = names[0]!;
  if (!safeUploadName(name)) return;
  const path = join(sub, name);
  const stat = await lstat(path).catch(() => undefined);
  if (!stat || !stat.isFile() || stat.size > MAX_FILE_BYTES) return;
  return { path, name, size: stat.size };
}
