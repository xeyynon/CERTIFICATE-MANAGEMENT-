// Atomic, idempotent file writes under STATIC_DIR (Phase 3, lane S2).
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Writes `rel` under `root` as temp file + rename in the same folder, so a reader sees the old file or
 * the new one, never half of one. Skips the write when the bytes are already there (idempotent, and a
 * sync to R2/Pages sees no change). Returns true when the file changed.
 */
export function writeAtomic(root: string, rel: string, content: string | Buffer): boolean {
  const file = safeJoin(root, rel);
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  if (existsSync(file) && readFileSync(file).equals(bytes)) return false;
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return true;
}

/** `rel` resolved inside `root`; anything that would land outside it throws (ids are validated first, this is the backstop). */
export function safeJoin(root: string, rel: string): string {
  const base = path.resolve(root);
  const file = path.resolve(base, rel);
  if (file === base || !file.startsWith(base + path.sep)) throw new Error('publish: path outside STATIC_DIR');
  return file;
}

/** Copies the built static verify page (index.html, assets/, _headers ...) into `root`. Returns the files that changed. */
export function copyPage(pageDir: string, root: string): string[] {
  const changed: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else {
        const rel = path.relative(pageDir, full);
        if (writeAtomic(root, rel, readFileSync(full))) changed.push(rel.replaceAll('\\', '/'));
      }
    }
  };
  walk(pageDir);
  return changed;
}
