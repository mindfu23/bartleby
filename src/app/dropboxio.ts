/**
 * Browser Dropbox adapter (Android/web prototype). Mirrors fsio.ts / zipio.ts:
 * turns a `.scriv` in Dropbox into a path→bytes map the session opens, and
 * uploads an exported map back. Same HTTP API as the headless DG0 spike, so the
 * round-trip is already proven in Node — the only browser-specific unknown is
 * CORS, which Dropbox's API supports.
 *
 * Credentials come from dropboxauth (OAuth PKCE + self-renewing access tokens).
 */
import { importZip } from './zipio'

const API = 'https://api.dropboxapi.com/2'
const CONTENT = 'https://content.dropboxapi.com/2'

/** The Dropbox-API-Arg header must be ASCII; escape non-ASCII as \uXXXX. */
export function apiArg(obj: unknown): string {
  return JSON.stringify(obj).replace(    /[\u0080-\uffff]/g,    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
}

/** Key a downloaded file relative to (and including) its `.scriv` folder, so
 *  ProjectSession.open normalizes the prefix away. */
export function projectKey(parentPath: string, fullPath: string): string {
  return fullPath.slice(parentPath.length + 1)
}

/** `/…/foo.scriv` → `/…/foo <suffix>.scriv` (sibling path with a name suffix). */
export function siblingPath(scrivPath: string, suffix: string): string {
  const slash = scrivPath.lastIndexOf('/')
  const parent = scrivPath.slice(0, slash)
  const name = scrivPath.slice(slash + 1).replace(/\.scriv$/i, '')
  return `${parent}/${name}${suffix}.scriv`
}
/**
 * Base name of a `.scriv` package path, without extension — the name the
 * package's `.scrivx` must match, or Scrivener mints a rival binder file.
 * `/ebooks/Novel-bartleby.scriv` → `Novel-bartleby`.
 */
export const packageBaseName = (p: string) =>
  p.slice(p.lastIndexOf('/') + 1).replace(/\.scriv$/i, '')

/** Non-destructive save target. */
export const bartlebyCopyPath = (p: string) => siblingPath(p, '-bartleby')
export const conflictCopyPath = (p: string) => siblingPath(p, ' (Bartleby conflict)')

/**
 * Is the project currently open in Scrivener? Scrivener writes `Files/user.lock`
 * while a project is open, so a lock in the server listing means saving now
 * risks racing Scrivener's own next save. Read from hashes we already fetch —
 * no extra request. A crash can leave the lock stale, so warn, never block.
 */
export function isLockedByScrivener(hashes: Map<string, string>): boolean {
  for (const p of hashes.keys()) if (/\/files\/user\.lock$/.test(p)) return true
  return false
}

/**
 * UUIDs of documents whose content changed between two hash maps (lowercased —
 * Dropbox `path_lower` keys are). Project-level files (.scrivx, docs.checksum,
 * search.indexes, user.lock) are ignored on purpose: Scrivener rewrites them on
 * every save, so including them would report a conflict for every document.
 */
export function changedDocUuids(
  base: Map<string, string>,
  current: Map<string, string>,
): Set<string> {
  const out = new Set<string>()
  for (const p of new Set([...base.keys(), ...current.keys()])) {
    if (base.get(p) === current.get(p)) continue
    const m = /\/files\/data\/([^/]+)\/content\.[a-z0-9]+$/.exec(p)
    if (m) out.add(m[1].toLowerCase())
  }
  return out
}

/** Do two path→content-hash maps describe the same folder state? */
export function hashesEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [k, v] of a) if (b.get(k) !== v) return false
  return true
}

/** Upload order rank: content first, then `.scrivx`, then `docs.checksum` last —
 *  so an interrupted save never leaves a binder pointing at not-yet-uploaded docs. */
export function uploadRank(rel: string): number {
  if (rel.endsWith('docs.checksum')) return 2
  if (rel.toLowerCase().endsWith('.scrivx')) return 1
  return 0
}

export class DropboxError extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const MAX_ATTEMPTS = 4

/**
 * Every Dropbox request goes through here: one timing line per request in the
 * console (visible in logcat; never paths or credentials), plus retries.
 *
 * 429 means Dropbox did NOT apply the request, so it is always safe to repeat.
 * After a network drop or a 5xx we can't know, so only `idempotent` requests
 * are repeated: retrying a folder copy could mint a second backup.
 */
async function send(
  token: string,
  label: string,
  url: string,
  init: { headers?: Record<string, string>; body?: BodyInit },
  idempotent = true,
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const t0 = Date.now()
    const last = attempt >= MAX_ATTEMPTS
    let wait = 500 * 2 ** (attempt - 1)
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, ...init.headers },
        body: init.body,
      })
      if (res.ok) {
        console.info(`[dropbox] ${label} ok ${Date.now() - t0}ms`)
        return res
      }
      console.warn(`[dropbox] ${label} HTTP ${res.status} ${Date.now() - t0}ms attempt ${attempt}`)
      const retryable = res.status === 429 || (idempotent && res.status >= 500)
      if (!retryable || last) return res
      const after = Number(res.headers?.get('Retry-After'))
      if (after > 0) wait = Math.min(after, 30) * 1000
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e)
      console.warn(`[dropbox] ${label} network error ${Date.now() - t0}ms attempt ${attempt}: ${why}`)
      if (!idempotent || last) throw new DropboxError(`${label} → no connection to Dropbox (${why})`)
    }
    await sleep(wait)
  }
}

async function rpc(token: string, path: string, body: unknown, idempotent = true): Promise<any> {
  const res = await send(
    token,
    path,
    `${API}${path}`,
    { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    idempotent,
  )
  if (!res.ok) throw new DropboxError(`${path} → ${res.status}: ${await res.text()}`)
  return res.json()
}

/** Run `fn` over `items` with at most `limit` in flight. Order is preserved. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/** One folder level, following pagination. Does NOT recurse. */
async function listFolder(token: string, path: string): Promise<any[]> {
  const out: any[] = []
  let r = await rpc(token, '/files/list_folder', { path, recursive: false, limit: 2000 })
  out.push(...r.entries)
  while (r.has_more) {
    r = await rpc(token, '/files/list_folder/continue', { cursor: r.cursor })
    out.push(...r.entries)
  }
  return out
}

async function listAll(token: string, root: string): Promise<any[]> {
  const out: any[] = []
  let r = await rpc(token, '/files/list_folder', { path: root, recursive: true, limit: 2000 })
  out.push(...r.entries)
  while (r.has_more) {
    r = await rpc(token, '/files/list_folder/continue', { cursor: r.cursor })
    out.push(...r.entries)
  }
  return out
}

/** Validate a token and return the account's display name. */
export async function whoami(token: string): Promise<string> {
  const res = await send(token, 'get_current_account', `${API}/users/get_current_account`, {})
  if (!res.ok) throw new DropboxError(`Token check → ${res.status}: ${await res.text()}`)
  const acct = await res.json()
  return acct?.name?.display_name ?? 'Dropbox user'
}

export interface DropboxProject {
  path: string
  name: string
}

const byName = (a: DropboxProject, b: DropboxProject) => a.name.localeCompare(b.name)

export interface DropboxFolder {
  folders: DropboxProject[]
  projects: DropboxProject[]
}

/** One folder's subfolders and `.scriv` projects: a single request, so browsing
 *  stays fast however large the Dropbox is. `''` is the Dropbox root. */
export async function browseFolder(token: string, path: string): Promise<DropboxFolder> {
  const out: DropboxFolder = { folders: [], projects: [] }
  for (const e of await listFolder(token, path)) {
    if (e['.tag'] !== 'folder') continue
    const item = { path: e.path_display as string, name: e.name as string }
    const isProject = item.name.toLowerCase().endsWith('.scriv')
    ;(isProject ? out.projects : out.folders).push(item)
  }
  out.folders.sort(byName)
  out.projects.sort(byName)
  return out
}

/** How many folder levels below `root` to search for projects. */
const SEARCH_DEPTH = 4

/**
 * Find `.scriv` projects under `root`.
 *
 * Walks level-by-level and **never descends into a `.scriv` package** — a
 * recursive listing would enumerate every content.rtf inside every project
 * (thousands of entries, many pages) just to find folders by name. Sibling
 * folders are listed concurrently, so this is a few fast requests instead of a
 * full-tree crawl. It is still one request per folder, so `onFound` reports
 * matches as they arrive instead of making the user wait for the whole walk.
 */
export async function listScrivProjects(
  token: string,
  root: string,
  onFound?: (soFar: DropboxProject[]) => void,
): Promise<DropboxProject[]> {
  const found: DropboxProject[] = []
  let level = [root]
  for (let depth = 0; depth <= SEARCH_DEPTH && level.length > 0; depth++) {
    const next: string[] = []
    await mapLimit(level, 6, async (p) => {
      const before = found.length
      for (const e of await listFolder(token, p)) {
        if (e['.tag'] !== 'folder') continue
        if (String(e.name).toLowerCase().endsWith('.scriv')) {
          if (p.toLowerCase().startsWith(`${APP_FOLDER.toLowerCase()}/`)) continue // our backups
          found.push({ path: e.path_display as string, name: e.name as string })
        } else {
          next.push(e.path_display as string) // ordinary folder — look inside
        }
      }
      if (found.length > before) onFound?.([...found].sort(byName))
    })
    level = next
  }
  return found.sort(byName)
}

/** Current server file→content-hash map for a project (base for conflict detection). */
export async function projectHashes(token: string, scrivPath: string): Promise<Map<string, string>> {
  const files = (await listAll(token, scrivPath)).filter((e) => e['.tag'] === 'file')
  return new Map(files.map((f) => [f.path_lower as string, f.content_hash as string]))
}

export interface DownloadedProject {
  files: Map<string, Uint8Array>
  /** path_lower → content_hash at download time, for later conflict detection. */
  hashes: Map<string, string>
}

/** Download a `.scriv` into a root-prefixed path→bytes map + its base hashes. */
async function downloadOne(token: string, path: string): Promise<Uint8Array> {
  const res = await send(token, 'download', `${CONTENT}/files/download`, {
    headers: { 'Dropbox-API-Arg': apiArg({ path }) },
  })
  if (!res.ok) throw new DropboxError(`download ${path} → ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

/** The whole folder in ONE request. Capped by Dropbox at 20GB / 10,000 files. */
async function downloadFolderZip(token: string, path: string): Promise<ArrayBuffer> {
  const res = await send(token, 'download_zip', `${CONTENT}/files/download_zip`, {
    headers: { 'Dropbox-API-Arg': apiArg({ path }) },
  })
  if (!res.ok) throw new DropboxError(`download_zip → ${res.status}: ${await res.text()}`)
  return res.arrayBuffer()
}

/**
 * Download a project.
 *
 * Fetches the package as a single zip rather than one request per file — a
 * .scriv holds a content.rtf (plus sidecars) for every document, so per-file
 * downloads meant dozens of sequential round-trips, which dominated load time
 * on mobile. The listing still runs, but only for content hashes (conflict
 * detection), which the zip can't carry.
 *
 * Falls back to parallel per-file downloads if the zip route fails or comes
 * back without a .scrivx (oversized folder, API change) — correctness first.
 * Key layout differs between the two routes, but ProjectSession.open()
 * normalizes the `.scriv/` root prefix either way.
 */
export async function downloadProject(token: string, scrivPath: string): Promise<DownloadedProject> {
  const parent = scrivPath.slice(0, scrivPath.lastIndexOf('/'))
  const entries = (await listAll(token, scrivPath)).filter((e) => e['.tag'] === 'file')
  const hashes = new Map<string, string>()
  for (const f of entries) hashes.set(f.path_lower, f.content_hash)

  try {
    const files = await importZip(await downloadFolderZip(token, scrivPath))
    const usable = [...files.keys()].some((p) => p.toLowerCase().endsWith('.scrivx'))
    if (usable) return { files, hashes }
  } catch {
    // fall through to per-file download
  }

  const files = new Map<string, Uint8Array>()
  await mapLimit(entries, 8, async (f) => {
    files.set(projectKey(parent, f.path_display), await downloadOne(token, f.path_display))
  })
  return { files, hashes }
}

const HASH_BLOCK = 4 * 1024 * 1024

/** Dropbox's `content_hash`: SHA-256 over the concatenated SHA-256 of each 4 MB
 *  block. Lets us tell which files the server already has without sending them. */
export async function contentHash(bytes: Uint8Array): Promise<string> {
  const blocks = Math.ceil(bytes.length / HASH_BLOCK)
  const digests = new Uint8Array(blocks * 32)
  for (let i = 0; i < blocks; i++) {
    const block = bytes.slice(i * HASH_BLOCK, (i + 1) * HASH_BLOCK)
    digests.set(new Uint8Array(await crypto.subtle.digest('SHA-256', block)), i * 32)
  }
  const all = new Uint8Array(await crypto.subtle.digest('SHA-256', digests))
  return [...all].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function uploadOne(token: string, path: string, bytes: Uint8Array): Promise<void> {
  const res = await send(token, `upload ${bytes.length} bytes`, `${CONTENT}/files/upload`, {
    headers: {
      'Dropbox-API-Arg': apiArg({ path, mode: 'overwrite', mute: true }),
      'Content-Type': 'application/octet-stream',
    },
    body: bytes as BodyInit,
  })
  if (!res.ok) throw new DropboxError(`upload ${path} → ${res.status}: ${await res.text()}`)
}

/** Delete one file; already being gone counts as success. */
async function deleteOne(token: string, path: string): Promise<void> {
  try {
    await rpc(token, '/files/delete_v2', { path })
  } catch (e) {
    if (!(e instanceof DropboxError && e.message.includes('not_found'))) throw e
  }
}

export interface SaveHooks {
  /** Called before each upload, 1-based. */
  onProgress?: (n: number, total: number) => void
  /** Called after each change lands: the file's new hash, or null if deleted.
   *  Lets the caller keep its conflict base true if the save dies part-way, so
   *  a retry doesn't mistake our own uploads for someone else's edits. */
  onWrote?: (pathLower: string, hash: string | null) => void
  /** Called once before anything is overwritten or deleted, with the affected
   *  root-relative paths and the server's current hashes. If it throws, the save
   *  stops with nothing changed. */
  beforeWrite?: (rels: string[], server: Map<string, string>) => Promise<void>
}

/**
 * The server's current bytes for `rels` (null = not there). Uses in-memory
 * copies when their hash proves they ARE the server's version, and downloads
 * otherwise, so a backup can never quietly hold the wrong version.
 */
export async function previousVersions(
  token: string,
  scrivPath: string,
  rels: string[],
  server: Map<string, string>,
  known: Map<string, Uint8Array>,
): Promise<Map<string, Uint8Array | null>> {
  const pairs = await mapLimit(rels, 4, async (rel): Promise<[string, Uint8Array | null]> => {
    const path = `${scrivPath}/${rel}`
    const hash = server.get(path.toLowerCase())
    if (!hash) return [rel, null]
    const have = known.get(rel)
    if (have && (await contentHash(have)) === hash) return [rel, have]
    const bytes = await downloadOne(token, path)
    if ((await contentHash(bytes)) !== hash) {
      throw new DropboxError('the project changed in Dropbox while saving. Nothing was overwritten; please save again.')
    }
    return [rel, bytes]
  })
  return new Map(pairs)
}

/** Bartleby's own files live in the conventional Apps folder. */
const APP_FOLDER = '/Apps/Bartleby'
const FULL_BACKUP_DAYS = 7

/** `/ebooks/Novel.scriv` → `/Apps/Bartleby/Backups/ebooks/Novel`. Mirrors the
 *  whole path so same-named projects can't share a backup. */
export const fullBackupDir = (scrivPath: string) =>
  `${APP_FOLDER}/Backups${scrivPath.replace(/\.scriv$/i, '')}`

/**
 * Keep ONE full copy of the project in Dropbox, refreshed weekly; the small
 * per-save backups cover everything in between. The dated folder holds the
 * package under its own name, so it opens in Scrivener as is.
 * Returns false if there was no room for it.
 */
export async function refreshFullBackup(
  token: string,
  scrivPath: string,
  now = new Date(),
): Promise<boolean> {
  const dir = fullBackupDir(scrivPath)
  let dated: string[] = []
  try {
    dated = (await listFolder(token, dir))
      .filter((e) => e['.tag'] === 'folder' && /^\d{4}-\d\d-\d\d$/.test(e.name))
      .map((e) => e.name as string)
      .sort()
  } catch (e) {
    if (!(e instanceof DropboxError && e.message.includes('not_found'))) throw e
  }
  const newest = dated[dated.length - 1]
  if (newest && now.getTime() - Date.parse(newest) < FULL_BACKUP_DAYS * 86_400_000) return true

  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((n) => String(n).padStart(2, '0'))
    .join('-')
  const name = scrivPath.slice(scrivPath.lastIndexOf('/') + 1)
  try {
    await rpc(
      token,
      '/files/copy_v2',
      { from_path: scrivPath, to_path: `${dir}/${today}/${name}`, autorename: false },
      false,
    )
  } catch (e) {
    if (e instanceof DropboxError && e.message.includes('insufficient_space')) return false
    throw e
  }
  // Only after the new copy exists. A leftover is harmless, so don't fail on it.
  for (const old of dated) {
    if (old !== today) await deleteOne(token, `${dir}/${old}`).catch(() => {})
  }
  return true
}

/** Upload only the files whose content differs from `server`, in safe order.
 *  `deletes` (lowercased paths) is only announced to `beforeWrite`, not acted on. */
async function uploadChanged(
  token: string,
  scrivPath: string,
  files: Map<string, Uint8Array>,
  server: Map<string, string>,
  hooks: SaveHooks,
  deletes: string[] = [],
): Promise<void> {
  const changed: { path: string; rel: string; bytes: Uint8Array; hash: string }[] = []
  for (const [rel, bytes] of files) {
    const path = `${scrivPath}/${rel}`
    const hash = await contentHash(bytes)
    if (server.get(path.toLowerCase()) !== hash) changed.push({ path, rel, bytes, hash })
  }
  changed.sort((a, b) => uploadRank(a.rel) - uploadRank(b.rel))
  console.info(`[dropbox] save: ${changed.length} of ${files.size} files changed`)
  await hooks.beforeWrite?.(
    [...changed.map((f) => f.rel), ...deletes.map((p) => p.slice(scrivPath.length + 1))],
    server,
  )
  for (const [i, f] of changed.entries()) {
    hooks.onProgress?.(i + 1, changed.length)
    await uploadOne(token, f.path, f.bytes)
    hooks.onWrote?.(f.path.toLowerCase(), f.hash)
  }
}

/**
 * Write an export to a sibling copy of the project at `sourcePath`.
 *
 * New destination: Dropbox duplicates the source server-side, then we send only
 * the differences and drop leftovers (the source-named .scrivx, stale caches).
 * Existing destination: update changed files but delete nothing, since it may
 * hold documents added there since.
 */
export async function saveProjectCopy(
  token: string,
  sourcePath: string,
  destPath: string,
  files: Map<string, Uint8Array>,
  hooks: SaveHooks = {},
): Promise<void> {
  let existing: Map<string, string> | null = null
  try {
    existing = await projectHashes(token, destPath)
  } catch (e) {
    if (!(e instanceof DropboxError && e.message.includes('not_found'))) throw e
  }
  if (existing) return uploadChanged(token, destPath, files, existing, hooks)
  await rpc(token, '/files/copy_v2', { from_path: sourcePath, to_path: destPath }, false)
  await saveProjectInPlace(token, destPath, files, hooks)
}

/**
 * Write a PARTIAL change-set into an existing project: uploads `writes`, then
 * removes `deletes`. Unlike saveProjectInPlace this does NO orphan cleanup —
 * every file we didn't write is another device's work and must survive. Used
 * for the rebase merge, where most of the project is deliberately left alone.
 */
export async function saveProjectDelta(
  token: string,
  scrivPath: string,
  writes: Map<string, Uint8Array>,
  deletes: string[],
): Promise<void> {
  const ordered = [...writes.entries()].sort(([a], [b]) => uploadRank(a) - uploadRank(b))
  for (const [rel, bytes] of ordered) await uploadOne(token, `${scrivPath}/${rel}`, bytes)
  for (const rel of deletes) {
    try {
      await rpc(token, '/files/delete_v2', { path: `${scrivPath}/${rel}` })
    } catch {
      // already gone — a cache file we wanted removed anyway
    }
  }
}

/**
 * Make the server project match the export: upload the files that differ
 * (content → scrivx → docs.checksum), then delete server files no longer in the
 * export (stale caches, removed docs).
 */
export async function saveProjectInPlace(
  token: string,
  scrivPath: string,
  files: Map<string, Uint8Array>,
  hooks: SaveHooks = {},
): Promise<void> {
  const desired = new Set([...files.keys()].map((rel) => `${scrivPath}/${rel}`.toLowerCase()))
  const server = await projectHashes(token, scrivPath)
  const deletes = [...server.keys()].filter((path) => !desired.has(path))
  await uploadChanged(token, scrivPath, files, server, hooks, deletes)
  for (const path of deletes) {
    await deleteOne(token, path)
    hooks.onWrote?.(path, null)
  }
}
