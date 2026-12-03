/**
 * Tests for `offlineLint.ts`: the local-only statement splitter and the
 * `missing_rls` offline scan `migrate --dry-run` falls back to when no
 * project is connected (see `migrate.test.ts` for that integration).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { lintMissingRlsOffline, offlinePlan, splitStatements } from '../src/cli/offlineLint.js';
import type { MigrationInput } from '../src/types.gen.js';

function migration(up: string, version = '1', name = 'm'): MigrationInput {
  return { version, name, up };
}

describe('splitStatements', () => {
  it('splits plain statements on `;` and reports each one\'s starting line', () => {
    const statements = splitStatements('select 1;\nselect 2;\n');
    assert.equal(statements.length, 2);
    assert.equal(statements[0]?.line, 1);
    assert.equal(statements[1]?.line, 2);
  });

  it('does not split on a `;` inside a single-quoted string, including an escaped `\'\'` quote', () => {
    const statements = splitStatements("insert into t (s) values ('a;b''c;d');\nselect 1;");
    assert.equal(statements.length, 2);
    assert.match(statements[0]?.sql ?? '', /a;b''c;d/);
  });

  it('does not split on a `;` inside a double-quoted identifier', () => {
    const statements = splitStatements('select 1 as "weird;name";\nselect 2;');
    assert.equal(statements.length, 2);
  });

  it('does not split on a `;` inside a dollar-quoted function body, tagged or untagged', () => {
    const sql = [
      'create function f() returns void as $body$',
      'begin',
      '  delete from t; insert into t default values;',
      'end;',
      '$body$ language plpgsql;',
      'select 1;',
    ].join('\n');
    const statements = splitStatements(sql);
    assert.equal(statements.length, 2);
    assert.match(statements[0]?.sql ?? '', /delete from t; insert into t default values;/);
  });

  it('ignores `;` inside `--` line comments and `/* */` block comments', () => {
    const sql = ['-- a comment; with a semicolon', 'select 1; /* another ; here */ select 2;'].join('\n');
    const statements = splitStatements(sql);
    assert.equal(statements.length, 2);
  });
});

describe('lintMissingRlsOffline', () => {
  it('blocks a public table with neither RLS nor a policy', () => {
    const findings = lintMissingRlsOffline([migration('create table public.notes (id int);')]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.rule, 'missing_rls');
    assert.equal(findings[0]?.severity, 'BLOCK');
    assert.equal(findings[0]?.subject, 'public.notes');
    assert.match(findings[0]?.message ?? '', /neither RLS enabled nor any policy/);
  });

  it('passes a public table that enables RLS and attaches a policy, across separate statements', () => {
    const sql = [
      'create table public.notes (id int);',
      'alter table public.notes enable row level security;',
      'create policy "notes read" on public.notes for select using (true);',
    ].join('\n');
    assert.deepEqual(lintMissingRlsOffline([migration(sql)]), []);
  });

  it('flags RLS enabled with no policy, and a policy with RLS never enabled, with distinct messages', () => {
    const rlsOnly = lintMissingRlsOffline([
      migration(['create table public.a (id int);', 'alter table public.a enable row level security;'].join('\n')),
    ]);
    assert.match(rlsOnly[0]?.message ?? '', /defines no policy/);

    const policyOnly = lintMissingRlsOffline([
      migration(['create table public.b (id int);', 'create policy "b read" on public.b for select using (true);'].join('\n')),
    ]);
    assert.match(policyOnly[0]?.message ?? '', /never enables RLS/);
  });

  it('ignores schema-qualified non-public tables entirely', () => {
    assert.deepEqual(lintMissingRlsOffline([migration('create table private.secrets (id int);')]), []);
  });

  it('is case-insensitive and tolerates "if not exists" / "if exists"', () => {
    const sql = [
      'CREATE TABLE IF NOT EXISTS Public.Notes (id int);',
      'ALTER TABLE IF EXISTS public.notes ENABLE ROW LEVEL SECURITY;',
      'CREATE POLICY "p" ON public.notes FOR SELECT USING (true);',
    ].join('\n');
    assert.deepEqual(lintMissingRlsOffline([migration(sql)]), []);
  });

  it('matches a table created in one migration file against RLS/policy statements in a later one', () => {
    const findings = lintMissingRlsOffline([
      migration('create table public.notes (id int);', '1', 'notes'),
      migration('alter table public.notes enable row level security;', '2', 'rls'),
    ]);
    // Still blocked: a policy was never attached, in either file.
    assert.equal(findings.length, 1);
    assert.match(findings[0]?.message ?? '', /defines no policy/);
  });

  it('does not flag a table with no CREATE TABLE statement at all (nothing to check)', () => {
    assert.deepEqual(lintMissingRlsOffline([migration('insert into public.notes (id) values (1);')]), []);
  });
});

describe('offlinePlan', () => {
  it('marks every local migration as an unapplied "up" step with a stable checksum', () => {
    const plan = offlinePlan([migration('select 1;', '20261203000001', 'a'), migration('select 2;', '20261203000002', 'b')]);
    assert.equal(plan.steps.length, 2);
    assert.deepEqual(
      plan.steps.map((step) => ({ version: step.version, name: step.name, direction: step.direction })),
      [
        { version: 20261203000001, name: 'a', direction: 'up' },
        { version: 20261203000002, name: 'b', direction: 'up' },
      ],
    );
    assert.equal(plan.steps[0]?.checksum.length, 64, 'sha256 hex digest');
    assert.notEqual(plan.steps[0]?.checksum, plan.steps[1]?.checksum);
  });
});
