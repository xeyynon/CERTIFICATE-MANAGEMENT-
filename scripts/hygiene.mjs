// Repo hygiene (playbook GIT-21, TS-17, SEC-02/04). Run before every commit and in CI: `npm run hygiene`.
// Read-only. Checks tracked + staged files (git ls-files), or all files when there is no git repo yet.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', '.playwright-mcp']);
const TEXT = /\.(ts|tsx|js|mjs|cjs|json|md|sql|css|html|yml|yaml|txt|example|gitignore|gitattributes|dockerignore)$|Dockerfile$/;
const problems = [];

function listFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' });
    return out.split('\0').filter(Boolean);
  } catch {
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        if (SKIP_DIRS.has(name)) continue;
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else files.push(path.relative(root, full).replaceAll('\\', '/'));
      }
    };
    walk(root);
    return files;
  }
}

const files = listFiles().filter((f) => existsSync(path.join(root, f)));

// 1. Files that must never be tracked.
for (const f of files) {
  const base = path.basename(f);
  if ((base === '.env' || (base.endsWith('.env') && base !== '.env.example')) || /\.(pem|key|p12|pfx|jwk)$/.test(base) || base === 'credentials.json')
    problems.push(`${f}: secret-bearing file must not be committed`);
}

// 2. Secret-shaped strings, hidden characters, attribution lines.
const SECRET = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
  [/\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}/, 'Stripe-style key'],
  [/\bsk-[A-Za-z0-9_-]{20,}/, 'API key (sk-...)'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key id'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, 'GitHub token'],
  [/\bxox[abpr]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/"d"\s*:\s*"[A-Za-z0-9_-]{40,}"/, 'private JWK ("d")'],
];
// Zero-width, bidi controls and tag characters (Trojan Source), excluding U+FEFF only at file start.
const HIDDEN = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/u;
const ATTRIBUTION = /Co-Authored-By:|Generated with \[?Claude/i;

for (const f of files) {
  if (!TEXT.test(f)) continue;
  const text = readFileSync(path.join(root, f), 'utf8');
  text.split('\n').forEach((line, i) => {
    for (const [re, what] of SECRET) if (re.test(line)) problems.push(`${f}:${i + 1}: looks like a ${what}`);
    if (HIDDEN.test(line)) problems.push(`${f}:${i + 1}: hidden/bidi Unicode character`);
    if (ATTRIBUTION.test(line) && !f.startsWith('scripts/')) problems.push(`${f}:${i + 1}: AI attribution line`);
  });
}

// 3. Server code logs only through src/log.ts (error messages can carry query params and PII).
for (const f of files.filter((x) => x.startsWith('server/src/') && x.endsWith('.ts'))) {
  if (f === 'server/src/log.ts' || f === 'server/src/db/migrate.ts') continue;
  readFileSync(path.join(root, f), 'utf8').split('\n').forEach((line, i) => {
    // A line may opt out with `// hygiene-ok: <reason>` (the reason is required).
    if (/hygiene-ok: \S/.test(line)) return;
    if (/console\.(log|error|warn|info|debug)\(|\.message\b/.test(line)) problems.push(`${f}:${i + 1}: log via log()/logError() from server/src/log.ts, never error messages`);
  });
}

// 4. Web structure (stack.md ST-13/14): only web/src/api/ calls the backend; styles live in CSS files.
for (const f of files.filter((x) => x.startsWith('web/src/') && /\.(ts|tsx)$/.test(x))) {
  readFileSync(path.join(root, f), 'utf8').split('\n').forEach((line, i) => {
    if (!f.startsWith('web/src/api/') && /\bfetch\(|XMLHttpRequest/.test(line)) problems.push(`${f}:${i + 1}: backend calls belong in web/src/api/`);
    if (/style=\{\{/.test(line)) problems.push(`${f}:${i + 1}: inline style; put it in the component's CSS file`);
    if (/dangerouslySetInnerHTML|innerHTML\s*=|\beval\(|new Function\(/.test(line)) problems.push(`${f}:${i + 1}: unsafe HTML/eval (SEC-16)`);
  });
}

// 5. Relative links in Markdown point at files that exist.
for (const f of files.filter((x) => x.endsWith('.md'))) {
  // Skip template placeholder lines such as `<date>` / `<role>`.
  const text = readFileSync(path.join(root, f), 'utf8').split('\n').filter((l) => !/<[a-z][a-z-]*>/i.test(l)).join('\n');
  for (const m of text.matchAll(/\]\((?!https?:|mailto:|#)([^)\s]+)\)/g)) {
    const target = decodeURIComponent(m[1].split('#')[0]);
    if (target && !existsSync(path.resolve(root, path.dirname(f), target))) problems.push(`${f}: broken link -> ${m[1]}`);
  }
}

if (problems.length) {
  console.error(`hygiene: ${problems.length} problem(s)\n` + problems.map((p) => `  ${p}`).join('\n'));
  process.exit(1);
}
console.log(`hygiene: ok (${files.length} files)`);
