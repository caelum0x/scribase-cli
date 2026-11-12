/**
 * Export a Firebase project into the folder layout `POST /v1/imports` reads
 * with `source: 'firebase'`:
 *
 * ```text
 * <dir>/firestore.ndjson     one Firestore REST Document per line
 * <dir>/auth.json            copy of `firebase auth:export auth.json --format=JSON`
 * <dir>/hash-config.json     the console's password hash parameters (optional)
 * <dir>/storage/<bucket>/…   every Cloud Storage object
 * ```
 *
 * Only Google's public REST APIs are used (Firestore v1, Cloud Storage JSON v1,
 * OAuth 2.0 JWT bearer), with the runtime's `fetch` and WebCrypto — no Google
 * SDK dependency. Auth users are exported with the Firebase CLI because their
 * password hashes are only available through it.
 */

const FIRESTORE_API = 'https://firestore.googleapis.com/v1';
const STORAGE_API = 'https://storage.googleapis.com/storage/v1';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SCOPES = [
  'https://www.googleapis.com/auth/datastore',
  'https://www.googleapis.com/auth/devstorage.read_only',
].join(' ');
const PAGE_SIZE = 300;

/** The fields of a Google service-account key file this module uses. */
export interface GoogleServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface FirebaseAccess {
  /** Firebase / Google Cloud project id. */
  projectId: string;
  /** A service-account key with Firestore and Storage read access. */
  serviceAccount?: GoogleServiceAccount;
  /** Or a ready OAuth access token, e.g. from `gcloud auth print-access-token`. */
  accessToken?: string;
  /** Firestore database id. Defaults to `(default)`. */
  databaseId?: string;
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

/** One Firestore REST `Document`, exactly as the API returns it. */
export interface FirestoreDocument {
  name: string;
  fields?: Record<string, unknown>;
  createTime?: string;
  updateTime?: string;
}

/** A failure talking to a Google API. The message never includes tokens or keys. */
export class FirebaseExportError extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'FirebaseExportError';
    this.status = status;
  }
}

function base64Url(bytes: Uint8Array | string): string {
  const buffer = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  let binary = '';
  for (const byte of buffer) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/, '')
    .replace(/-----END [^-]+-----/, '')
    .replace(/\\n/g, '')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

/**
 * Exchanges a service-account key for an OAuth access token (RFC 7523 JWT
 * bearer grant), signing the assertion with WebCrypto RS256.
 */
export async function googleAccessToken(
  account: GoogleServiceAccount,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (!account.client_email || !account.private_key) {
    throw new FirebaseExportError('the service account needs client_email and private_key');
  }
  const tokenUri = account.token_uri ?? DEFAULT_TOKEN_URI;
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64Url(
    JSON.stringify({ iss: account.client_email, scope: SCOPES, aud: tokenUri, iat: now, exp: now + 3600 }),
  );
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(account.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${claims}`)),
  );
  const response = await fetchImpl(tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claims}.${base64Url(signature)}`,
    }).toString(),
  });
  if (!response.ok) {
    throw new FirebaseExportError('Google rejected the service-account token request', response.status);
  }
  const body = (await response.json()) as { access_token?: string };
  if (!body.access_token) {
    throw new FirebaseExportError('Google returned no access token');
  }
  return body.access_token;
}

async function resolveToken(access: FirebaseAccess, fetchImpl: typeof fetch): Promise<string> {
  if (access.accessToken) {
    return access.accessToken;
  }
  if (access.serviceAccount) {
    return googleAccessToken(access.serviceAccount, fetchImpl);
  }
  throw new FirebaseExportError('provide serviceAccount or accessToken');
}

async function googleJson<T>(
  fetchImpl: typeof fetch,
  token: string,
  url: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetchImpl(url, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  if (!response.ok) {
    throw new FirebaseExportError(
      `Google API request failed (${response.status}) for ${new URL(url).pathname}`,
      response.status,
    );
  }
  return (await response.json()) as T;
}

/**
 * Streams every Firestore document — every collection and every nested
 * subcollection — in the REST `Document` shape the importer reads.
 */
export async function* exportFirestoreDocuments(
  access: FirebaseAccess,
): AsyncGenerator<FirestoreDocument> {
  const fetchImpl = access.fetch ?? fetch;
  const token = await resolveToken(access, fetchImpl);
  const database = encodeURIComponent(access.databaseId ?? '(default)');
  const root = `projects/${encodeURIComponent(access.projectId)}/databases/${database}/documents`;

  const listCollectionIds = async (parent: string): Promise<string[]> => {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const page = await googleJson<{ collectionIds?: string[]; nextPageToken?: string }>(
        fetchImpl,
        token,
        `${FIRESTORE_API}/${parent}:listCollectionIds`,
        { method: 'POST', body: { pageSize: PAGE_SIZE, ...(pageToken ? { pageToken } : {}) } },
      );
      ids.push(...(page.collectionIds ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return ids;
  };

  // Depth-first over (parent document path, collection id). `showMissing`
  // surfaces documents that exist only as parents of subcollections; they are
  // walked but not emitted, because they have no fields of their own.
  const pending: string[] = (await listCollectionIds(root)).map((id) => `${root}/${encodeURIComponent(id)}`);
  while (pending.length > 0) {
    const collection = pending.pop() as string;
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({ pageSize: String(PAGE_SIZE), showMissing: 'true' });
      if (pageToken) {
        query.set('pageToken', pageToken);
      }
      const page = await googleJson<{ documents?: FirestoreDocument[]; nextPageToken?: string }>(
        fetchImpl,
        token,
        `${FIRESTORE_API}/${collection}?${query.toString()}`,
      );
      for (const document of page.documents ?? []) {
        if (document.createTime) {
          yield document;
        }
        for (const child of await listCollectionIds(document.name)) {
          pending.push(`${document.name}/${encodeURIComponent(child)}`);
        }
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
  }
}

/** One Cloud Storage object's metadata. */
export interface StorageObjectInfo {
  name: string;
  size: number;
  contentType?: string;
}

/** Lists every object in a Cloud Storage bucket. */
export async function listStorageObjects(
  access: FirebaseAccess,
  bucket: string,
): Promise<StorageObjectInfo[]> {
  const fetchImpl = access.fetch ?? fetch;
  const token = await resolveToken(access, fetchImpl);
  const objects: StorageObjectInfo[] = [];
  let pageToken: string | undefined;
  do {
    const query = new URLSearchParams({ maxResults: '1000', fields: 'items(name,size,contentType),nextPageToken' });
    if (pageToken) {
      query.set('pageToken', pageToken);
    }
    const page = await googleJson<{
      items?: { name: string; size: string; contentType?: string }[];
      nextPageToken?: string;
    }>(fetchImpl, token, `${STORAGE_API}/b/${encodeURIComponent(bucket)}/o?${query.toString()}`);
    for (const item of page.items ?? []) {
      if (item.name.endsWith('/')) {
        continue; // folder placeholder objects hold no data
      }
      objects.push({
        name: item.name,
        size: Number(item.size),
        ...(item.contentType ? { contentType: item.contentType } : {}),
      });
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  return objects;
}

export interface WriteFirebaseExportOptions extends FirebaseAccess {
  /** Destination folder; created if missing. */
  directory: string;
  /** Path to the file written by `firebase auth:export auth.json --format=JSON`. */
  authExportPath?: string;
  /** The console's password hash parameters, written to hash-config.json. */
  hashConfig?: {
    base64_signer_key: string;
    base64_salt_separator: string;
    rounds: number;
    mem_cost: number;
  };
  /** Buckets to copy, e.g. `my-app.appspot.com` or `my-app.firebasestorage.app`. */
  buckets?: string[];
  /** Progress callback. */
  onProgress?: (event: { phase: 'firestore' | 'storage'; count: number; detail?: string }) => void;
}

/** Summary of what {@link writeFirebaseExport} wrote. */
export interface FirebaseExportSummary {
  directory: string;
  documents: number;
  objects: number;
  bytes: number;
  auth: boolean;
  hashConfig: boolean;
}

function safeObjectPath(name: string): boolean {
  return (
    name.length > 0 &&
    !name.startsWith('/') &&
    !name.includes('\\') &&
    !name.includes('\0') &&
    name.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

/**
 * Writes a complete Firebase export folder (Node only). Place the folder in the
 * control plane's `SCRIBASE_IMPORT_EXPORTS_DIR`, then import it with
 * `scribase.imports.createFrom({ source: 'firebase', sourceExportDir: '<folder>', … })`.
 */
export async function writeFirebaseExport(
  options: WriteFirebaseExportOptions,
): Promise<FirebaseExportSummary> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const fetchImpl = options.fetch ?? fetch;
  const token = await resolveToken(options, fetchImpl);
  const access: FirebaseAccess = { ...options, accessToken: token };
  await fs.mkdir(options.directory, { recursive: true });

  const firestore = await fs.open(path.join(options.directory, 'firestore.ndjson'), 'w');
  let documents = 0;
  try {
    for await (const document of exportFirestoreDocuments(access)) {
      await firestore.write(`${JSON.stringify(document)}\n`);
      documents += 1;
      if (documents % 500 === 0) {
        options.onProgress?.({ phase: 'firestore', count: documents });
      }
    }
  } finally {
    await firestore.close();
  }
  options.onProgress?.({ phase: 'firestore', count: documents });

  if (options.authExportPath) {
    await fs.copyFile(options.authExportPath, path.join(options.directory, 'auth.json'));
  }
  if (options.hashConfig) {
    await fs.writeFile(
      path.join(options.directory, 'hash-config.json'),
      JSON.stringify({ algorithm: 'SCRYPT', ...options.hashConfig }, null, 2),
      { mode: 0o600 },
    );
  }

  let objects = 0;
  let bytes = 0;
  for (const bucket of options.buckets ?? []) {
    if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket) || bucket.includes('..')) {
      throw new FirebaseExportError(`"${bucket}" is not a valid Cloud Storage bucket name`);
    }
    for (const object of await listStorageObjects(access, bucket)) {
      if (!safeObjectPath(object.name)) {
        throw new FirebaseExportError(`refusing unsafe object path in bucket ${bucket}`);
      }
      const response = await fetchImpl(
        `${STORAGE_API}/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object.name)}?alt=media`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      if (!response.ok) {
        throw new FirebaseExportError(`could not download an object from ${bucket}`, response.status);
      }
      const target = path.join(options.directory, 'storage', bucket, ...object.name.split('/'));
      await fs.mkdir(path.dirname(target), { recursive: true });
      const data = new Uint8Array(await response.arrayBuffer());
      await fs.writeFile(target, data);
      objects += 1;
      bytes += data.byteLength;
      options.onProgress?.({ phase: 'storage', count: objects, detail: `${bucket}/${object.name}` });
    }
  }

  return {
    directory: options.directory,
    documents,
    objects,
    bytes,
    auth: Boolean(options.authExportPath),
    hashConfig: Boolean(options.hashConfig),
  };
}
