/**
 * `npx scribase migrate --dry-run` in a folder with no connected project (no
 * `.scribase/project.json` yet — this folder has never run `npx scribase
 * init`): HomePlan hit this dogfooding the CLI and reported it as real
 * friction ("`migrate --dry-run` needs a connected project, no offline
 * lint" — `done/big-projects/homeplan/OWNERS.md` line 85).
 *
 * Normally `migrate --dry-run` sends every local migration file to the
 * real, authoritative server-side engine (`crates/migrate`, a real
 * pg_query-based parser) and previews exactly what it would do — that path
 * is unchanged here and stays the one source of truth once a project
 * exists. This module is what runs instead when there is no project to
 * talk to yet: a local-only, dependency-free syntactic scan for the single
 * rule the real engine's own comments call "the single most common
 * Supabase data leak" (`crates/migrate/src/rules/missing_rls.rs`): a
 * `public`-schema table shipped without row-level security enabled and at
 * least one policy attached.
 *
 * This is explicitly NOT a reimplementation of the real engine. It has no
 * real SQL parser behind it — just a statement splitter (aware of string
 * literals, quoted identifiers, dollar-quoted bodies and comments, so a
 * semicolon inside a trigger function does not cut a statement in half)
 * and a few anchored regexes for `CREATE TABLE`, `ALTER TABLE ... ENABLE
 * ROW LEVEL SECURITY` and `CREATE POLICY ... ON`. It can miss patterns a
 * real parser would catch (RLS enabled inside a `DO` block, a table
 * created by a function call, dynamic SQL, etc.) and every finding it
 * returns says so. `formatMigrate` always tells the caller to re-run the
 * real check once a project exists, before applying anything for real.
 */

import { createHash } from 'node:crypto';
import type { MigrationInput, MigrationLintFinding, MigrationPlan } from '../types.gen.js';

export interface OfflineStatement {
  readonly sql: string;
  /** 1-based line number this statement starts on, within its own migration file. */
  readonly line: number;
}

/**
 * Splits SQL into top-level statements on `;`, skipping one found inside a
 * `--` line comment, a `/* *\/` block comment, a `'...'` string (`''`
 * escapes a literal quote), a `"..."` quoted identifier, or a `$tag$...$tag$`
 * dollar-quoted body (the construct every `CREATE FUNCTION`/`CREATE POLICY
 * ... USING (...)` with a semicolon inside it relies on).
 */
export function splitStatements(sql: string): OfflineStatement[] {
  const statements: OfflineStatement[] = [];
  const n = sql.length;
  let i = 0;
  let line = 1;
  let startLine = 1;
  /** True once the current statement has seen its first non-whitespace character, so leading
   * blank lines between two statements are not attributed as the next one's start line. */
  let anchored = false;
  let current = '';

  const take = (length: number): string => {
    const chunk = sql.slice(i, Math.min(i + length, n));
    for (const char of chunk) if (char === '\n') line += 1;
    i += chunk.length;
    return chunk;
  };

  while (i < n) {
    const ch = sql[i];
    if (!anchored && ch !== undefined && !/\s/.test(ch)) {
      startLine = line;
      anchored = true;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      current += take(end === -1 ? n - i : end - i + 1);
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      current += take(end === -1 ? n - i : end - i + 2);
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "'" && sql[j + 1] === "'") {
          j += 2;
          continue;
        }
        if (sql[j] === "'") {
          j += 1;
          break;
        }
        j += 1;
      }
      current += take(j - i);
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < n && sql[j] !== '"') j += 1;
      current += take(Math.min(j + 1, n) - i);
      continue;
    }
    if (ch === '$') {
      const tagMatch = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeAt = sql.indexOf(tag, i + tag.length);
        const end = closeAt === -1 ? n : closeAt + tag.length;
        current += take(end - i);
        continue;
      }
    }
    if (ch === ';') {
      current += take(1);
      if (current.trim().length > 0) statements.push({ sql: current, line: startLine });
      current = '';
      anchored = false;
      continue;
    }
    current += take(1);
  }
  if (current.trim().length > 0) statements.push({ sql: current, line: startLine });
  return statements;
}

/** `[schema.]name`, both optionally double-quoted; schema defaults to `public`. */
interface QualifiedName {
  readonly schema: string;
  readonly name: string;
}

const CREATE_TABLE_RE = /^\s*create\s+table\s+(?:if\s+not\s+exists\s+)?(?:"?([a-zA-Z_]\w*)"?\s*\.\s*)?"?([a-zA-Z_]\w*)"?/i;
const ENABLE_RLS_RE =
  /^\s*alter\s+table\s+(?:if\s+exists\s+)?(?:"?([a-zA-Z_]\w*)"?\s*\.\s*)?"?([a-zA-Z_]\w*)"?\s+enable\s+row\s+level\s+security\b/i;
const CREATE_POLICY_RE = /^\s*create\s+policy\s+.*?\bon\s+(?:"?([a-zA-Z_]\w*)"?\s*\.\s*)?"?([a-zA-Z_]\w*)"?/is;

function matchQualifiedName(regex: RegExp, sql: string): QualifiedName | null {
  const match = regex.exec(sql);
  const name = match?.[2];
  if (!match || !name) return null;
  return { schema: (match[1] ?? 'public').toLowerCase(), name: name.toLowerCase() };
}

interface TableState {
  readonly subject: string;
  readonly line: number;
  hasRls: boolean;
  hasPolicy: boolean;
}

/**
 * The offline equivalent of `missing_rls`: scans every local migration file
 * (the same full set `migrate`/`migrate --dry-run` already sends the real
 * engine every time) for `public`-schema tables with no RLS enabled and no
 * policy attached. See the module comment above for what this does and does
 * not catch.
 */
export function lintMissingRlsOffline(migrations: readonly MigrationInput[]): MigrationLintFinding[] {
  const tables = new Map<string, TableState>();
  for (const migration of migrations) {
    for (const statement of splitStatements(migration.up)) {
      const created = matchQualifiedName(CREATE_TABLE_RE, statement.sql);
      if (created) {
        const key = `${created.schema}.${created.name}`;
        if (!tables.has(key)) tables.set(key, { subject: key, line: statement.line, hasRls: false, hasPolicy: false });
        continue;
      }
      const enabled = matchQualifiedName(ENABLE_RLS_RE, statement.sql);
      if (enabled) {
        const state = tables.get(`${enabled.schema}.${enabled.name}`);
        if (state) state.hasRls = true;
        continue;
      }
      const policy = matchQualifiedName(CREATE_POLICY_RE, statement.sql);
      if (policy) {
        const state = tables.get(`${policy.schema}.${policy.name}`);
        if (state) state.hasPolicy = true;
      }
    }
  }
  const findings: MigrationLintFinding[] = [];
  for (const state of tables.values()) {
    if (!state.subject.startsWith('public.')) continue;
    if (state.hasRls && state.hasPolicy) continue;
    const detail = !state.hasRls && !state.hasPolicy
      ? 'has neither RLS enabled nor any policy'
      : state.hasRls
        ? 'enables RLS but defines no policy (so every row is denied)'
        : 'has a policy but never enables RLS (so the policy is inert)';
    findings.push({
      rule: 'missing_rls',
      severity: 'BLOCK',
      subject: state.subject,
      line: state.line,
      message:
        `[offline check, local scan only] table ${state.subject} ${detail}. Add ` +
        `\`ALTER TABLE ${state.subject} ENABLE ROW LEVEL SECURITY;\` and at least one ` +
        `\`CREATE POLICY ... ON ${state.subject}\` before shipping. Run \`npx scribase init\` ` +
        'then `migrate --dry-run` again once connected for the real, authoritative check.',
    });
  }
  return findings;
}

/** A plan shaped like the server's, built from local files alone: every file is "pending" (an
 * offline scan has no ledger to know what is already applied), so every step is `up`/unapplied. */
export function offlinePlan(migrations: readonly MigrationInput[]): MigrationPlan {
  return {
    steps: migrations.map((migration) => ({
      version: Number(migration.version),
      name: migration.name,
      direction: 'up',
      checksum: createHash('sha256').update(migration.up).digest('hex'),
    })),
  };
}
