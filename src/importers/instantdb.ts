/**
 * Export an InstantDB app into the layout `POST /v1/imports` reads with
 * `source: 'instantdb'`:
 *
 * ```text
 * <dir>/instant-export.json   { appId, exportedAt, namespaces, users, files }
 * <dir>/files/<path>          the bytes of every $files entity
 * ```
 *
 * Instant's hosted cloud shuts down on 2027-08-31. This uses Instant's admin
 * HTTP API (`POST /admin/query`, the same endpoint `@instantdb/admin` calls)
 * with your app id and admin token, so no Instant SDK is required.
 */

const DEFAULT_API_URL = 'https://api.instantdb.com';

export interface InstantAccess {
  /** The Instant app id (a UUID). */
  appId: string;
  /** The app's admin token (Instant dashboard → Admin). Never logged. */
  adminToken: string;
  /** Override for a privately run Instant deployment. */
  apiUrl?: string;
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

export interface InstantExportOptions extends InstantAccess {
  /** Namespaces to export, e.g. `['todos', 'projects']`. `$users`/`$files` are always included. */
  namespaces: string[];
  /**
   * Links to flatten per namespace, e.g. `{ todos: ['owner', 'tags'] }`. Each
   * link is stored on the entity as an array of linked ids under the label.
   */
  links?: Record<string, string[]>;
}

/** The `instant-export.json` document. */
export interface InstantExportDocument {
  appId: string;
  exportedAt: string;
  namespaces: Record<string, Record<string, unknown>[]>;
  users: Record<string, unknown>[];
  files: { id: string; path: string; url?: string; contentType?: string }[];
}

/** A failure talking to Instant. The message never includes the admin token. */
export class InstantExportError extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'InstantExportError';
    this.status = status;
  }
}

const NAMESPACE_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

async function adminQuery(
  access: InstantAccess,
  query: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const fetchImpl = access.fetch ?? fetch;
  const base = (access.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
  const response = await fetchImpl(`${base}/admin/query?app_id=${encodeURIComponent(access.appId)}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'app-id': access.appId,
      authorization: `Bearer ${access.adminToken}`,
    },
    body: JSON.stringify({ query, 'inference?': false }),
  });
  if (!response.ok) {
    throw new InstantExportError(
      response.status === 401 || response.status === 403
        ? 'Instant rejected the admin token for this app'
        : `Instant admin query failed (${response.status})`,
      response.status,
    );
  }
  return (await response.json()) as Record<string, unknown>;
}

function entities(result: Record<string, unknown>, namespace: string): Record<string, unknown>[] {
  const value = result[namespace];
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

/** Replaces nested linked entities with their ids so rows stay flat and joinable. */
function flattenLinks(entity: Record<string, unknown>, labels: string[]): Record<string, unknown> {
  const flat: Record<string, unknown> = { ...entity };
  for (const label of labels) {
    const linked = entity[label];
    const list = Array.isArray(linked) ? linked : linked ? [linked] : [];
    flat[label] = list
      .map((item) => (item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined))
      .filter((id): id is string => typeof id === 'string');
  }
  return flat;
}

/** Reads every requested namespace plus `$users` and `$files`. */
export async function exportInstantApp(options: InstantExportOptions): Promise<InstantExportDocument> {
  if (!options.appId || !options.adminToken) {
    throw new InstantExportError('appId and adminToken are required');
  }
  const namespaces: Record<string, Record<string, unknown>[]> = {};
  for (const namespace of options.namespaces) {
    if (!NAMESPACE_PATTERN.test(namespace) || namespace.startsWith('$')) {
      throw new InstantExportError(`"${namespace}" is not an exportable namespace name`);
    }
    const labels = options.links?.[namespace] ?? [];
    for (const label of labels) {
      if (!NAMESPACE_PATTERN.test(label)) {
        throw new InstantExportError(`"${label}" is not a valid link label`);
      }
    }
    const query: Record<string, unknown> = {
      [namespace]: Object.fromEntries(labels.map((label) => [label, {}])),
    };
    const result = await adminQuery(options, query);
    namespaces[namespace] = entities(result, namespace).map((entity) => flattenLinks(entity, labels));
  }
  const users = entities(await adminQuery(options, { $users: {} }), '$users');
  const files = entities(await adminQuery(options, { $files: {} }), '$files')
    .map((file) => ({
      id: String(file.id ?? ''),
      path: String(file.path ?? ''),
      ...(typeof file.url === 'string' ? { url: file.url } : {}),
      ...(typeof file['content-type'] === 'string' ? { contentType: file['content-type'] as string } : {}),
    }))
    .filter((file) => file.id && file.path);

  return {
    appId: options.appId,
    exportedAt: new Date().toISOString(),
    namespaces,
    users,
    files,
  };
}

export interface WriteInstantExportOptions extends InstantExportOptions {
  /** Destination folder; created if missing. */
  directory: string;
  onProgress?: (event: { phase: 'data' | 'files'; count: number; detail?: string }) => void;
}

export interface InstantExportSummary {
  directory: string;
  namespaces: number;
  entities: number;
  users: number;
  files: number;
  bytes: number;
}

function safePath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !value.includes('\0') &&
    value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

/**
 * Writes a complete Instant export folder, downloading every `$files` object
 * (Node only). Import it with
 * `scribase.imports.createFrom({ source: 'instantdb', sourceExportDir: '<folder>', … })`.
 */
export async function writeInstantExport(
  options: WriteInstantExportOptions,
): Promise<InstantExportSummary> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const fetchImpl = options.fetch ?? fetch;
  const document = await exportInstantApp(options);
  await fs.mkdir(options.directory, { recursive: true });

  const entityCount = Object.values(document.namespaces).reduce((sum, rows) => sum + rows.length, 0);
  options.onProgress?.({ phase: 'data', count: entityCount });

  let files = 0;
  let bytes = 0;
  for (const file of document.files) {
    if (!file.url || !safePath(file.path)) {
      continue;
    }
    const response = await fetchImpl(file.url);
    if (!response.ok) {
      throw new InstantExportError(`could not download ${file.path}`, response.status);
    }
    const data = new Uint8Array(await response.arrayBuffer());
    const target = path.join(options.directory, 'files', ...file.path.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data);
    files += 1;
    bytes += data.byteLength;
    options.onProgress?.({ phase: 'files', count: files, detail: file.path });
  }

  // Signed download URLs expire and are not needed by the importer.
  const persisted: InstantExportDocument = {
    ...document,
    files: document.files.map(({ url: _url, ...rest }) => rest),
  };
  await fs.writeFile(
    path.join(options.directory, 'instant-export.json'),
    JSON.stringify(persisted, null, 2),
  );

  return {
    directory: options.directory,
    namespaces: Object.keys(document.namespaces).length,
    entities: entityCount,
    users: document.users.length,
    files,
    bytes,
  };
}
