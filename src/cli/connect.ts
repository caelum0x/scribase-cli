/**
 * `npx scribase connect [tool...]`: writes the Scribase remote MCP server
 * (`https://api.scribase.com/mcp`) into every AI coding tool this machine has
 * installed, in one command — the Neon `neon init` / Vercel `npx add-mcp`
 * pattern (see `research/scribase-ai-default-2026-11-11.md` P4).
 *
 * Supported tools and exactly what each one gets, matching its own documented
 * config shape (sources: `research/scribase-ai-default-2026-11-11.md` §4):
 *
 *   claude-code  `claude mcp add --transport http --scope user scribase <url>`
 *   cursor       ~/.cursor/mcp.json              {"mcpServers":{"scribase":{"url":...}}}
 *   vscode       ./.vscode/mcp.json              {"servers":{"scribase":{"type":"http","url":...}}}
 *   codex        ~/.codex/config.toml            [mcp_servers.scribase]\n url = "..."\n auth = "oauth"
 *   windsurf     ~/.codeium/windsurf/mcp_config.json  {"mcpServers":{"scribase":{"serverUrl":...}}}
 *   zed          ~/.config/zed/settings.json     {"context_servers":{"scribase":{"url":...}}}
 *
 * No `Authorization` header is written for the JSON/TOML tools: the server
 * answers `tools/list` without a token and asks for OAuth only on the first
 * tool call that needs one, so the client's own OAuth flow (Claude Code,
 * Cursor, VS Code, Codex all support MCP OAuth) is what runs — never a pasted
 * token. Every write is idempotent: an identical entry already present is
 * left untouched and reported as `already_configured`, never duplicated.
 *
 * `--dry-run` runs every detection and diff but writes nothing. `--tool <id>`
 * (repeatable, or positional ids) configures exactly those tools, skipping
 * auto-detection for them. Auto mode (no `--tool`) only touches tools this
 * machine actually has (a config directory or a binary on PATH) so a clean
 * machine's filesystem is left alone.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

import { DEFAULT_API_URL } from './init.js';
import { InitError } from './init.js';

export const TOOL_IDS = ['claude-code', 'cursor', 'vscode', 'codex', 'windsurf', 'zed'] as const;
export type ToolId = (typeof TOOL_IDS)[number];

const TOOL_ALIASES: Record<string, ToolId> = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  'claude code': 'claude-code',
  cursor: 'cursor',
  vscode: 'vscode',
  'vs-code': 'vscode',
  'vs code': 'vscode',
  code: 'vscode',
  codex: 'codex',
  windsurf: 'windsurf',
  zed: 'zed',
};

const TOOL_LABELS: Record<ToolId, string> = {
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
  vscode: 'VS Code',
  codex: 'Codex',
  windsurf: 'Windsurf',
  zed: 'Zed',
};

export interface ConnectOptions {
  json: boolean;
  dryRun: boolean;
  /** `null` = auto-detect every tool; otherwise configure exactly these, unconditionally. */
  tools: ToolId[] | null;
  apiUrl?: string;
}

export interface RunOutcome {
  ok: boolean;
  output: string;
}

export interface ConnectIo {
  cwd: string;
  home: string;
  env: Record<string, string | undefined>;
  readFile: (path: string) => string | null;
  writeFile: (path: string, contents: string) => void;
  exists: (path: string) => boolean;
  /** Is `command` runnable on PATH? (e.g. a plain `which`/`where` check.) */
  which: (command: string) => boolean;
  /** Runs `command` with `args`, no shell. Used only for the Claude Code CLI. */
  run: (command: string, args: string[]) => RunOutcome;
}

export type ToolStatus = 'configured' | 'already_configured' | 'would_configure' | 'skipped_not_detected' | 'failed';

export interface ToolResult {
  tool: ToolId;
  label: string;
  detected: boolean;
  status: ToolStatus;
  path?: string;
  detail?: string;
}

export interface ConnectResult {
  ok: true;
  mcp_url: string;
  dry_run: boolean;
  tools: ToolResult[];
}

function join(root: string, relative: string): string {
  return `${root.replace(/\/+$/, '')}/${relative}`;
}

/** Parses one `--tool` value (or positional argument) into a {@link ToolId}. */
function parseToolId(raw: string): ToolId {
  const id = TOOL_ALIASES[raw.toLowerCase()];
  if (!id) {
    throw new InitError('invalid_argument', `"${raw}" is not a known tool`, `run \`npx scribase connect --help\` for the list (${TOOL_IDS.join(', ')})`);
  }
  return id;
}

/** Parses `connect` arguments. */
export function parseConnectArgs(argv: string[]): ConnectOptions {
  const options: ConnectOptions = { json: false, dryRun: false, tools: null };
  const selected: ToolId[] = [];
  let anySelected = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--json') options.json = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--tool' || arg.startsWith('--tool=')) {
      const raw = arg.startsWith('--tool=') ? arg.slice('--tool='.length) : argv[++index];
      if (!raw) throw new InitError('invalid_argument', '--tool needs a value', `one of ${TOOL_IDS.join(', ')}`);
      anySelected = true;
      const id = parseToolId(raw);
      if (!selected.includes(id)) selected.push(id);
    } else if (arg === '--api-url' || arg.startsWith('--api-url=')) {
      const raw = arg.startsWith('--api-url=') ? arg.slice('--api-url='.length) : argv[++index];
      if (!raw) throw new InitError('invalid_argument', '--api-url needs a value');
      options.apiUrl = raw;
    } else if (arg.startsWith('--')) {
      throw new InitError('invalid_argument', `unknown option ${arg}`, 'run `npx scribase connect --help`');
    } else {
      anySelected = true;
      const id = parseToolId(arg);
      if (!selected.includes(id)) selected.push(id);
    }
  }
  if (anySelected) options.tools = selected;
  return options;
}

function mcpUrl(options: ConnectOptions, io: Pick<ConnectIo, 'env'>): string {
  const apiUrl = (options.apiUrl ?? io.env.SCRIBASE_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, '');
  return `${apiUrl}/mcp`;
}

/** Deep-equal for the small plain-object entries this file writes; order-independent. */
function sameEntry(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const aKeys = Object.keys(a as Record<string, unknown>).sort();
  const bKeys = Object.keys(b as Record<string, unknown>).sort();
  if (aKeys.length !== bKeys.length || aKeys.some((key, index) => key !== bKeys[index])) return false;
  return aKeys.every((key) => sameEntry((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

interface MergeOutcome {
  content: string;
  changed: boolean;
}

/**
 * Merges `{ [topKey]: { [entryKey]: entry } }` into an existing JSON file's
 * text (or a fresh object when there is none yet), preserving every other
 * key. Throws {@link InitError} `invalid_config` when the existing file is
 * not valid JSON — this command never overwrites a file it cannot parse.
 */
export function mergeJsonServer(existing: string | null, path: string, topKey: string, entryKey: string, entry: Record<string, unknown>): MergeOutcome {
  let parsed: Record<string, unknown> = {};
  if (existing !== null && existing.trim().length > 0) {
    try {
      parsed = JSON.parse(existing) as Record<string, unknown>;
    } catch {
      throw new InitError('invalid_config', `${path} is not valid JSON`, 'fix or remove it, then run `npx scribase connect` again');
    }
  }
  const container = { ...((parsed[topKey] as Record<string, unknown> | undefined) ?? {}) };
  if (sameEntry(container[entryKey], entry)) {
    return { content: existing ?? `${JSON.stringify(parsed, null, 2)}\n`, changed: false };
  }
  container[entryKey] = entry;
  const next = { ...parsed, [topKey]: container };
  return { content: `${JSON.stringify(next, null, 2)}\n`, changed: true };
}

/**
 * Appends a `[header]` TOML table when it is not already present (checked by
 * a literal `[header]` line, not a full parse — safe because this command
 * only ever adds a brand-new table, never edits one). Idempotent: a file
 * that already declares the table is returned unchanged.
 */
export function mergeTomlSection(existing: string | null, header: string, lines: readonly string[]): MergeOutcome {
  const text = existing ?? '';
  const headerLine = `[${header}]`;
  if (text.split('\n').some((line) => line.trim() === headerLine)) {
    return { content: text, changed: false };
  }
  const prefix = text.length === 0 ? '' : text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return { content: `${text}${prefix}${headerLine}\n${lines.map((line) => `${line}\n`).join('')}`, changed: true };
}

function detect(id: ToolId, io: ConnectIo): boolean {
  switch (id) {
    case 'claude-code':
      return io.which('claude');
    case 'cursor':
      return io.exists(join(io.home, '.cursor')) || io.exists(join(io.home, '.cursor/mcp.json'));
    case 'vscode':
      return io.which('code') || io.exists(join(io.cwd, '.vscode'));
    case 'codex':
      return io.exists(join(io.home, '.codex')) || io.which('codex');
    case 'windsurf':
      return io.exists(join(io.home, '.codeium/windsurf')) || io.exists(join(io.home, '.windsurf'));
    case 'zed':
      return io.exists(join(io.home, '.config/zed'));
  }
}

function applyClaudeCode(io: ConnectIo, url: string, dryRun: boolean): ToolResult {
  const label = TOOL_LABELS['claude-code'];
  if (dryRun) {
    return { tool: 'claude-code', label, detected: true, status: 'would_configure', detail: `claude mcp add --transport http --scope user scribase ${url}` };
  }
  const outcome = io.run('claude', ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'scribase', url]);
  if (outcome.ok) {
    const firstLine = outcome.output.trim().split('\n')[0];
    return firstLine ? { tool: 'claude-code', label, detected: true, status: 'configured', detail: firstLine } : { tool: 'claude-code', label, detected: true, status: 'configured' };
  }
  if (/already exists/i.test(outcome.output)) {
    return { tool: 'claude-code', label, detected: true, status: 'already_configured' };
  }
  return { tool: 'claude-code', label, detected: true, status: 'failed', detail: outcome.output.trim().slice(0, 300) || 'claude mcp add failed' };
}

function applyJsonTool(io: ConnectIo, id: ToolId, path: string, topKey: string, entry: Record<string, unknown>, dryRun: boolean): ToolResult {
  const label = TOOL_LABELS[id];
  let merge: MergeOutcome;
  try {
    merge = mergeJsonServer(io.readFile(path), path, topKey, 'scribase', entry);
  } catch (error) {
    return { tool: id, label, detected: true, status: 'failed', path, detail: (error as Error).message };
  }
  if (!merge.changed) return { tool: id, label, detected: true, status: 'already_configured', path };
  if (dryRun) return { tool: id, label, detected: true, status: 'would_configure', path };
  io.writeFile(path, merge.content);
  return { tool: id, label, detected: true, status: 'configured', path };
}

function applyCodex(io: ConnectIo, url: string, dryRun: boolean): ToolResult {
  const path = join(io.home, '.codex/config.toml');
  const merge = mergeTomlSection(io.readFile(path), 'mcp_servers.scribase', [`url = "${url}"`, 'auth = "oauth"']);
  if (!merge.changed) return { tool: 'codex', label: TOOL_LABELS.codex, detected: true, status: 'already_configured', path };
  if (dryRun) return { tool: 'codex', label: TOOL_LABELS.codex, detected: true, status: 'would_configure', path };
  io.writeFile(path, merge.content);
  return { tool: 'codex', label: TOOL_LABELS.codex, detected: true, status: 'configured', path };
}

function applyTool(io: ConnectIo, id: ToolId, url: string, dryRun: boolean): ToolResult {
  switch (id) {
    case 'claude-code':
      return applyClaudeCode(io, url, dryRun);
    case 'cursor':
      return applyJsonTool(io, 'cursor', join(io.home, '.cursor/mcp.json'), 'mcpServers', { url }, dryRun);
    case 'vscode':
      return applyJsonTool(io, 'vscode', join(io.cwd, '.vscode/mcp.json'), 'servers', { type: 'http', url }, dryRun);
    case 'windsurf':
      return applyJsonTool(io, 'windsurf', join(io.home, '.codeium/windsurf/mcp_config.json'), 'mcpServers', { serverUrl: url }, dryRun);
    case 'zed':
      return applyJsonTool(io, 'zed', join(io.home, '.config/zed/settings.json'), 'context_servers', { url }, dryRun);
    case 'codex':
      return applyCodex(io, url, dryRun);
  }
}

/** Runs `connect` and returns its result. Never throws for a single tool's own failure. */
export function runConnect(options: ConnectOptions, io: ConnectIo): ConnectResult {
  const url = mcpUrl(options, io);
  const targets = options.tools ?? [...TOOL_IDS];
  const tools: ToolResult[] = [];
  for (const id of targets) {
    const detected = detect(id, io);
    if (options.tools === null && !detected) {
      tools.push({ tool: id, label: TOOL_LABELS[id], detected: false, status: 'skipped_not_detected' });
      continue;
    }
    tools.push(applyTool(io, id, url, options.dryRun));
  }
  return { ok: true, mcp_url: url, dry_run: options.dryRun, tools };
}

/** The human-readable output of {@link runConnect}. */
export function formatConnect(result: ConnectResult): string {
  const lines: string[] = [`MCP server: ${result.mcp_url}${result.dry_run ? ' (dry run, nothing written)' : ''}`, ''];
  for (const tool of result.tools) {
    const mark =
      tool.status === 'configured'
        ? 'done'
        : tool.status === 'already_configured'
          ? 'already set up'
          : tool.status === 'would_configure'
            ? 'would configure'
            : tool.status === 'skipped_not_detected'
              ? 'not detected, skipped'
              : 'FAILED';
    lines.push(`  ${tool.label.padEnd(12)} ${mark}${tool.path ? `  (${tool.path})` : ''}${tool.detail ? `  ${tool.detail}` : ''}`);
  }
  lines.push('');
  if (!result.dry_run && result.tools.some((tool) => tool.status === 'configured')) {
    lines.push('Restart or reload the configured tool(s) to pick up the new server.', '');
  }
  return lines.join('\n');
}

export const CONNECT_HELP = `Usage: npx scribase connect [tool...] [--tool <id>]... [--dry-run] [--json] [--api-url <url>]

Writes the Scribase MCP server (https://api.scribase.com/mcp) into every AI
coding tool this machine has installed: ${TOOL_IDS.join(', ')}.

With no tool named, only tools actually detected on this machine (a config
directory or a binary on PATH) are configured; everything else is reported
as "not detected, skipped". Naming one or more tools (as arguments or
repeated --tool) configures exactly those, regardless of detection.

Every write is idempotent: an identical entry already there is left alone.
No access token or secret is ever written; tools that support MCP OAuth
(Claude Code, Cursor, VS Code, Codex) authenticate in the browser on first
use instead.

  --dry-run         show what would change; write nothing
  --json            print one JSON object
  --tool <id>       configure only this tool (repeatable)
  --api-url <url>   control plane (default: SCRIBASE_API_URL or https://api.scribase.com)
`;

/** The real-process IO for `connect`. */
export function nodeConnectIo(json: boolean): ConnectIo {
  const which = (command: string): boolean => {
    const probe =
      process.platform === 'win32' ? spawnSync('where', [command], { encoding: 'utf8' }) : spawnSync('command', ['-v', command], { encoding: 'utf8', shell: true });
    return probe.status === 0;
  };
  void json; // reserved: nothing is logged outside the one JSON/text result line today.
  return {
    cwd: process.cwd(),
    home: homedir(),
    env: process.env,
    readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
    writeFile: (path, contents) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
    },
    exists: (path) => existsSync(path),
    which,
    run: (command, args) => {
      const result = spawnSync(command, args, { encoding: 'utf8' });
      return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
    },
  };
}

/** Entry point for the `connect` command; returns the exit code. */
export function connectMain(argv: string[], io: ConnectIo, write: (text: string) => void): number {
  if (argv.includes('--help') || argv.includes('-h')) {
    write(CONNECT_HELP);
    return 0;
  }
  try {
    const options = parseConnectArgs(argv);
    const result = runConnect(options, io);
    write(options.json ? `${JSON.stringify(result)}\n` : formatConnect(result));
    return result.tools.some((tool) => tool.status === 'failed') ? 1 : 0;
  } catch (error) {
    const failure =
      error instanceof InitError
        ? { code: error.code, message: error.message, next: error.next ?? null }
        : { code: 'unexpected_error', message: (error as Error).message, next: null };
    const json = argv.includes('--json');
    write(json ? `${JSON.stringify({ ok: false, error: failure })}\n` : `scribase connect: ${failure.message}\n${failure.next ? `  next: ${failure.next}\n` : ''}`);
    return 1;
  }
}
