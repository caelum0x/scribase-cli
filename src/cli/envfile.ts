/**
 * Minimal `.env` editing: set keys without disturbing anything else in the
 * file (comments, order, other variables), and make sure the file is ignored
 * by git. Pure string functions; the caller does the I/O.
 */

const KEY = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

function quoteValue(value: string): string {
  return /^[A-Za-z0-9_./:@+-]*$/.test(value) ? value : JSON.stringify(value);
}

const HEADER = '# Scribase (written by `npx scribase init`)';

/** The comment a temporary project's note starts with; re-runs replace it. */
export const TEMPORARY_NOTE_PREFIX = '# Temporary project, deleted ';

/**
 * Returns `existing` with every key in `values` set: replaced in place when
 * present, appended (under a short header) when not. `notes` are comment
 * lines kept right under the header (a temporary project's expiry and claim
 * link); an earlier temporary note is replaced, never duplicated, so a re-run
 * of `init` leaves exactly one.
 */
export function mergeEnv(existing: string, values: Record<string, string>, notes: readonly string[] = []): string {
  const remaining = new Map(Object.entries(values));
  const lines = existing.length > 0 ? existing.replace(/\r\n/g, '\n').split('\n') : [];
  const updated = lines
    .filter((line) => !(notes.length > 0 && line.startsWith(TEMPORARY_NOTE_PREFIX)))
    .map((line) => {
      const match = KEY.exec(line);
      const key = match?.[1];
      if (key !== undefined && remaining.has(key)) {
        const value = remaining.get(key) ?? '';
        remaining.delete(key);
        return `${key}=${quoteValue(value)}`;
      }
      return line;
    });
  while (updated.length > 0 && updated[updated.length - 1] === '') {
    updated.pop();
  }
  const comments = notes.map((note) => (note.startsWith('#') ? note : `# ${note}`));
  const header = updated.indexOf(HEADER);
  if (remaining.size > 0) {
    if (header < 0) {
      if (updated.length > 0) updated.push('');
      updated.push(HEADER, ...comments);
    } else {
      updated.splice(header + 1, 0, ...comments);
    }
    for (const [key, value] of remaining) {
      updated.push(`${key}=${quoteValue(value)}`);
    }
  } else if (comments.length > 0) {
    if (header < 0) {
      if (updated.length > 0) updated.push('');
      updated.push(HEADER, ...comments);
    } else {
      updated.splice(header + 1, 0, ...comments);
    }
  }
  return `${updated.join('\n')}\n`;
}

/** Reads one key from env file contents. */
export function readEnvValue(contents: string, key: string): string | undefined {
  for (const line of contents.split(/\r?\n/)) {
    const match = KEY.exec(line);
    if (match?.[1] === key) {
      const raw = line.slice(line.indexOf('=') + 1).trim();
      if (raw.startsWith('"')) {
        try {
          return JSON.parse(raw) as string;
        } catch {
          return raw.slice(1, -1);
        }
      }
      return raw;
    }
  }
  return undefined;
}

/** `.gitignore` contents that ignore `envFile`, or null when already ignored. */
export function ensureIgnored(gitignore: string, envFile: string): string | null {
  const patterns = gitignore.split(/\r?\n/).map((line) => line.trim());
  const covered = patterns.some(
    (pattern) =>
      pattern === envFile ||
      pattern === `/${envFile}` ||
      pattern === '.env*' ||
      (envFile.endsWith('.local') && (pattern === '*.local' || pattern === '.env*.local')),
  );
  if (covered) return null;
  const base = gitignore.length === 0 || gitignore.endsWith('\n') ? gitignore : `${gitignore}\n`;
  return `${base}${envFile}\n`;
}

/**
 * `.gitignore` contents that also ignore the directory `dir` (e.g. `.scribase`,
 * which holds a temporary project's claim link), or null when already ignored.
 */
export function ensureDirIgnored(gitignore: string, dir: string): string | null {
  const name = dir.replace(/^\/+|\/+$/g, '');
  const covered = gitignore
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((pattern) => [name, `${name}/`, `/${name}`, `/${name}/`, `${name}/*`, `/${name}/*`].includes(pattern));
  if (covered) return null;
  const base = gitignore.length === 0 || gitignore.endsWith('\n') ? gitignore : `${gitignore}\n`;
  return `${base}${name}/\n`;
}

/**
 * Value shapes that are secrets whatever the variable is called: service-role
 * and secret keys, agent and access tokens, private keys, and URLs with a
 * password. `scribase add` never writes one of these (SP-D1).
 */
const SECRET_VALUE = [
  /^sb_secret_/,
  /^scb_(agt|pat|mt)_/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
];
/** Variable names that hold secrets. Public keys (anon, publishable) are allowed. */
const SECRET_NAME = /(SECRET|PASSWORD|PASSWD|PRIVATE|SERVICE_ROLE|ACCESS_TOKEN|_PASS$|SMTP_PASS)/;

/** True when `name=value` would put a secret in an env file or terminal. */
export function isSecretEnv(name: string, value: string): boolean {
  if (SECRET_NAME.test(name)) return true;
  if (SECRET_VALUE.some((pattern) => pattern.test(value))) return true;
  // A JWT whose payload says service_role.
  const parts = value.split('.');
  if (parts.length === 3 && /^eyJ/.test(value)) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as { role?: unknown };
      if (payload.role === 'service_role') return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * The entries of `values` that are safe to write, and the names refused as
 * secrets. The caller writes only `safe`; refused names are reported by name,
 * never by value.
 */
export function publicEnvOnly(values: Record<string, string>): { safe: Record<string, string>; refused: string[] } {
  const safe: Record<string, string> = {};
  const refused: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (isSecretEnv(name, value)) refused.push(name);
    else safe[name] = value;
  }
  return { safe, refused };
}
