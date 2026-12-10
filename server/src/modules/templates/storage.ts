// Object storage for template backgrounds (lane 4).
// shortcut: local disk under STORAGE_DIR, one host only; move to S3-compatible storage (R2) at the first hosted deploy.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Keys are always `<tenant uuid>/<random uuid>.jpg`, made here; nothing from the upload goes into them. */
const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/;

/** STORAGE_DIR, read on each call (a relative path resolves against the process's working directory). */
function root(): string {
  const dir = process.env.STORAGE_DIR;
  if (!dir) throw new Error('STORAGE_DIR is not set (see .env.example, Lane 4)');
  return path.resolve(dir);
}

/** Maps a key to a file path, refusing anything that is not a key this module made. */
function fileFor(key: string): string {
  if (!KEY.test(key)) throw new Error('storage: invalid key');
  const base = root();
  const file = path.resolve(base, ...key.split('/'));
  if (!file.startsWith(base + path.sep)) throw new Error('storage: invalid key'); // second guard; the regex already rules out `..`
  return file;
}

export function newBackgroundKey(tenantId: string): string {
  return `${tenantId.toLowerCase()}/${randomUUID()}.jpg`;
}

/** Atomic write: a temp file in the same folder, then rename, so a reader never sees half a file. */
export async function putObject(key: string, bytes: Buffer): Promise<void> {
  const file = fileFor(key);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, bytes, { flag: 'wx' });
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export async function getObject(key: string): Promise<Buffer> {
  return readFile(fileFor(key));
}

export async function deleteObject(key: string): Promise<void> {
  await rm(fileFor(key), { force: true });
}
