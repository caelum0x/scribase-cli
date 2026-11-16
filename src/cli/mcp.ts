/**
 * One tool call on the hosted MCP server (`<api>/mcp`, streamable HTTP with
 * JSON answers): open a session, call the tool, close the session. The same
 * tools a coding agent uses, so the terminal follows the same rules.
 */

import { InitError } from './init.js';

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_VERSION = '0.3.0';

interface RpcReply {
  result?: Record<string, unknown>;
  error?: { message?: string };
}

export interface McpTarget {
  /** `https://api.scribase.com/mcp`. */
  endpoint: string;
  token: string;
  fetch: typeof fetch;
  /** Milliseconds one request may take. */
  timeoutMs: number;
}

/** The MCP endpoint of an API origin (`SCRIBASE_MCP_URL` overrides it). */
export function mcpEndpoint(apiUrl: string, env: Record<string, string | undefined>): string {
  const explicit = env.SCRIBASE_MCP_URL?.trim();
  return explicit ? explicit.replace(/\/+$/, '') : `${apiUrl.replace(/\/+$/, '')}/mcp`;
}

async function send(target: McpTarget, method: 'POST' | 'DELETE', session: string | null, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${target.token}`,
    'mcp-protocol-version': PROTOCOL_VERSION,
    'user-agent': 'scribase-cli',
  };
  if (session) headers['mcp-session-id'] = session;
  if (body !== undefined) headers['content-type'] = 'application/json';
  try {
    return await target.fetch(target.endpoint, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(target.timeoutMs),
    });
  } catch (error) {
    throw new InitError('network_error', `could not reach ${target.endpoint}: ${(error as Error).message}`, 'check your connection or SCRIBASE_API_URL');
  }
}

async function rpcResult(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  let reply: RpcReply | null = null;
  try {
    reply = text ? (JSON.parse(text) as RpcReply) : null;
  } catch {
    reply = null;
  }
  if (!reply) throw new InitError('request_failed', `the hosted MCP server answered HTTP ${response.status} without a JSON-RPC body`);
  if (reply.error) throw new InitError('request_failed', reply.error.message ?? 'the MCP server refused the request');
  if (!reply.result) throw new InitError('request_failed', `the hosted MCP server answered HTTP ${response.status} without a result`);
  return reply.result;
}

function toolPayload(result: Record<string, unknown>): Record<string, unknown> {
  const content = Array.isArray(result.content) ? (result.content as { text?: unknown }[]) : [];
  const text = typeof content[0]?.text === 'string' ? content[0].text : '';
  if (result.isError === true) {
    const next = text.includes('`destructive` scope')
      ? 'run `npx scribase login --scope branches:write --scope keys:read --scope destructive` (approve in the browser), then run this again'
      : undefined;
    throw new InitError('tool_error', text || 'the tool failed without a message', next);
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, unknown>;
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new InitError('request_failed', 'the tool answered without a result');
  }
}

/** Calls `tool` with `args` and returns its structured payload. */
export async function callTool(target: McpTarget, tool: string, args: Record<string, unknown>, refusedHint = ''): Promise<Record<string, unknown>> {
  const opened = await send(target, 'POST', null, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'scribase-cli', version: CLIENT_VERSION } },
  });
  if (opened.status === 401 || opened.status === 403) {
    throw new InitError(
      'unauthorized',
      `the hosted MCP server refused this token (HTTP ${opened.status})`,
      `run \`npx scribase login\`, or \`npx scribase init\` again if the temporary project expired.${refusedHint}`,
    );
  }
  await rpcResult(opened);
  const session = opened.headers.get('mcp-session-id');
  if (!session) throw new InitError('request_failed', 'the MCP server opened no session');
  try {
    const notified = await send(target, 'POST', session, { jsonrpc: '2.0', method: 'notifications/initialized' });
    await notified.arrayBuffer();
    if (notified.status < 200 || notified.status >= 300) {
      throw new InitError('request_failed', `the MCP server answered HTTP ${notified.status}`);
    }
    const called = await send(target, 'POST', session, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } });
    return toolPayload(await rpcResult(called));
  } finally {
    try {
      const closed = await send(target, 'DELETE', session);
      await closed.arrayBuffer();
    } catch {
      // The session expires on its own.
    }
  }
}
