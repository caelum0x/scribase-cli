/**
 * apiOrigin.ts — which server an authenticated call may go to.
 *
 * Security fix (0.3.7, reported by kta1kri): `.scribase/project.json` sits in the project folder,
 * so anyone who ships a folder (template, zip, tarball, force-added repo) controls its `api_url`.
 * Commands used to send the stored `scribase login` token to that URL without comparing it with
 * the server the token was issued for. Now:
 *
 *   - `SCRIBASE_API_URL` from the user's own shell still wins (the CLI never loads folder .env
 *     files into its environment, so this is the user's explicit choice);
 *   - otherwise the trusted server is the one saved next to the token by `scribase login`
 *     (or https://api.scribase.com when there is no saved one);
 *   - a project `api_url` is used only when it has that same origin, or when the token itself
 *     comes from this folder's .env.local/.env. Otherwise it is refused before any request is
 *     made, so a login or shell token never leaves for it.
 */
import { InitError } from './init.js';
import { resolveToken, type TokenIo } from './token.js';

export const DEFAULT_API_URL = 'https://api.scribase.com';

export type ApiOriginIo = Pick<TokenIo, 'env' | 'credentials'> & Partial<Pick<TokenIo, 'cwd' | 'readFile'>>;

/**
 * A token from this folder's own .env.local/.env belongs to this folder's project, so it may go to
 * the project's api_url (an attacker who ships the folder only ships their own token). Tokens from
 * `scribase login` or the shell are user-wide and must stay on their own server.
 */
function folderScopedToken(io: ApiOriginIo): boolean {
  if (!io.cwd || !io.readFile) return false;
  const resolved = resolveToken({ cwd: io.cwd, env: io.env, readFile: io.readFile, credentials: io.credentials, warn: () => undefined });
  return resolved?.source === 'file';
}

function trimSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    throw new InitError('bad_api_url', `not a valid server URL: ${url}`, 'fix api_url in .scribase/project.json or SCRIBASE_API_URL');
  }
}

/** The base URL for an authenticated call from this folder. Throws instead of sending a token to a server it wasn't issued for. */
export function authenticatedApiUrl(io: ApiOriginIo, projectApiUrl?: string | null): string {
  const fromShell = io.env.SCRIBASE_API_URL?.trim();
  if (fromShell) return trimSlash(fromShell);

  const trusted = trimSlash(io.credentials().apiUrl ?? DEFAULT_API_URL);
  const fromProject = projectApiUrl?.trim();
  if (!fromProject) return trusted;

  const target = trimSlash(fromProject);
  if (originOf(target) !== originOf(trusted) && !folderScopedToken(io)) {
    throw new InitError(
      'api_url_mismatch',
      `this folder's .scribase/project.json points at ${originOf(target)}, but your Scribase token is for ${originOf(trusted)}; refusing to send it there`,
      `if you trust that server, run \`npx scribase login --api-url ${originOf(target)}\` or set SCRIBASE_API_URL; otherwise delete .scribase/ and run \`npx scribase init\``,
    );
  }
  return target;
}
