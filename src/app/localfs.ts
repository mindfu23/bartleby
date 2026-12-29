/**
 * Local on-device project storage for the Capacitor (Android/iOS) app, so a
 * `.scriv` can be created, edited and saved entirely on the tablet — no cloud
 * account required. Mirrors the fsio.ts/dropboxio.ts adapter shape over the
 * SAME core/session engine; this file holds no DOM, React or session logic.
 *
 * Projects live in an app-managed library under the app's private data dir:
 *   projects/<Name>.scriv/<files…>
 * They're reached through Bartleby's own UI (not the system file picker);
 * Export-copy (.zip) remains the way to move a project off the device.
 */
import { Filesystem, Directory } from '@capacitor/filesystem'
import { isNative } from './storage'

const DIR = Directory.Data
const ROOT = 'projects'

/** Local storage is only wired for the native app; the web build uses the
 *  File System Access / zip / Dropbox adapters instead. */
export function localAvailable(): boolean {
  return isNative()
}

const projectDir = (name: string) => `${ROOT}/${name}.scriv`

// Capacitor Filesystem moves binary as base64. These stay within the WebView's
// btoa/atob, chunked so a large file can't overflow the call stack.
function u8ToB64(u8: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode(...u8.subarray(i, i + chunk))
  }
  return btoa(bin)
}
function b64ToU8(b64: string): Uint8Array {
  const bin = atob(b64)
  const u8 = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
  return u8
}

async function listdir(path: string): Promise<{ name: string; dir: boolean }[]> {
  try {
    const res = await Filesystem.readdir({ path, directory: DIR })
    return res.files.map((f) => ({ name: f.name, dir: f.type === 'directory' }))
  } catch {
    return [] // missing directory → empty
  }
}

/** Names (without the .scriv suffix) of the projects stored on this device. */
export async function listProjects(): Promise<string[]> {
  const entries = await listdir(ROOT)
  return entries
    .filter((e) => e.dir && e.name.toLowerCase().endsWith('.scriv'))
    .map((e) => e.name.replace(/\.scriv$/i, ''))
    .sort((a, b) => a.localeCompare(b))
}

export async function projectExists(name: string): Promise<boolean> {
  try {
    await Filesystem.stat({ path: projectDir(name), directory: DIR })
    return true
  } catch {
    return false
  }
}

/** Read a stored project into a root-prefixed (`<Name>.scriv/…`) path→bytes map,
 *  the shape ProjectSession.open expects. */
export async function readProject(name: string): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>()
  const base = projectDir(name)
  const walk = async (rel: string): Promise<void> => {
    const here = rel ? `${base}/${rel}` : base
    for (const entry of await listdir(here)) {
      if (entry.name.startsWith('.')) continue
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.dir) {
        await walk(childRel)
      } else {
        const { data } = await Filesystem.readFile({ path: `${base}/${childRel}`, directory: DIR })
        files.set(`${name}.scriv/${childRel}`, b64ToU8(typeof data === 'string' ? data : ''))
      }
    }
  }
  await walk('')
  return files
}

async function writeOne(name: string, rel: string, bytes: Uint8Array): Promise<void> {
  await Filesystem.writeFile({
    path: `${projectDir(name)}/${rel}`,
    data: u8ToB64(bytes),
    directory: DIR,
    recursive: true, // create parent folders as needed
  })
}

async function deleteOne(name: string, rel: string): Promise<void> {
  try {
    await Filesystem.deleteFile({ path: `${projectDir(name)}/${rel}`, directory: DIR })
  } catch {
    /* already gone — fine */
  }
}

/**
 * Write a whole project (keys relative to the .scriv root, as
 * session.exportFiles() produces). Any files already present that aren't in
 * `files` are removed, so a full save never leaves orphans behind.
 */
export async function saveProjectFull(
  name: string,
  files: Map<string, Uint8Array>,
): Promise<void> {
  const existing = await readProject(name) // keys are `<Name>.scriv/…`
  const keep = new Set(files.keys())
  for (const [path, bytes] of files) await writeOne(name, path, bytes)
  for (const path of existing.keys()) {
    const rel = path.slice(`${name}.scriv/`.length)
    if (!keep.has(rel)) await deleteOne(name, rel)
  }
}

/** Incremental save (dirty docs + freshened .scrivx), as session.exportDelta()
 *  produces. Keys are relative to the .scriv root. */
export async function saveProjectDelta(
  name: string,
  writes: Map<string, Uint8Array>,
  deletes: string[],
): Promise<void> {
  for (const [rel, bytes] of writes) await writeOne(name, rel, bytes)
  for (const rel of deletes) await deleteOne(name, rel)
}

/**
 * One-time safety copy of the on-disk project before the first destructive save
 * of a session, into `projects/.backups/<name>-<timestamp>.scriv`. Done as a
 * deep file-by-file copy rather than Filesystem.copy, which doesn't recurse
 * directories on older Android WebViews. Best-effort: a failure must not block
 * the save, so it's caught and reported as null.
 */
export async function backupProject(name: string): Promise<string | null> {
  try {
    const files = await readProject(name) // keys: `<name>.scriv/<rel>`
    if (files.size === 0) return null
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    const dest = `${ROOT}/.backups/${name}-${stamp}.scriv`
    const prefix = `${name}.scriv/`
    for (const [path, bytes] of files) {
      const rel = path.startsWith(prefix) ? path.slice(prefix.length) : path
      await Filesystem.writeFile({
        path: `${dest}/${rel}`,
        data: u8ToB64(bytes),
        directory: DIR,
        recursive: true,
      })
    }
    return dest
  } catch {
    return null
  }
}

export async function deleteProject(name: string): Promise<void> {
  try {
    await Filesystem.rmdir({ path: projectDir(name), directory: DIR, recursive: true })
  } catch {
    /* already gone — fine */
  }
}

/** A device-unique project name: appends " 2", " 3", … if the base is taken. */
export async function uniqueProjectName(base: string): Promise<string> {
  const taken = new Set((await listProjects()).map((n) => n.toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  for (let i = 2; ; i++) {
    const candidate = `${base} ${i}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
}
