/**
 * Small per-save backups, kept on this device (IndexedDB, web and Android).
 *
 * Before a Dropbox save overwrites anything, the caller hands us the previous
 * bytes of ONLY the files about to be replaced or deleted. A text edit costs a
 * few KB instead of a second copy of the whole project, so we can keep one for
 * every recent save and undo a single document.
 *
 * Unlike recovery.ts, writes here THROW: a save must not go ahead believing it
 * has a backup when it doesn't.
 */

const DB_NAME = 'bartleby-backups'
const STORE = 'saves'
const BY_PROJECT = 'project'

/** Saves kept per project; older ones are pruned. */
export const KEEP_PER_PROJECT = 20

export interface SaveBackup {
  id?: number
  /** Dropbox path of the project, lowercased. */
  project: string
  /** epoch ms: when these versions were replaced. Display only, never compared. */
  replacedAt: number
  reason: 'save' | 'restore'
  /** Root-relative path → previous bytes, or null if the file didn't exist yet. */
  files: Map<string, Uint8Array | null>
}

/** One earlier version of one document. */
export interface DocVersion {
  id: number
  replacedAt: number
  reason: SaveBackup['reason']
  content: Uint8Array
  /** Comment sidecar at that time; null = the document had no comments. */
  comments: Uint8Array | null
}

const contentPath = (uuid: string) => `Files/Data/${uuid}/content.rtf`
const commentsPath = (uuid: string) => `Files/Data/${uuid}/content.comments`

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      req.result
        .createObjectStore(STORE, { keyPath: 'id', autoIncrement: true })
        .createIndex(BY_PROJECT, 'project')
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** Store one backup and prune the project's oldest, as a single transaction. */
export async function addBackup(backup: SaveBackup, keep = KEEP_PER_PROJECT): Promise<void> {
  const db = await openDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite')
      const store = tx.objectStore(STORE)
      store.add(backup)
      const keys = store.index(BY_PROJECT).getAllKeys(backup.project)
      keys.onsuccess = () => {
        // Keys auto-increment, so ascending order is oldest first.
        for (const k of keys.result.slice(0, -keep)) store.delete(k)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

/** Earlier versions of one document, newest first. */
export async function docVersions(project: string, uuid: string): Promise<DocVersion[]> {
  const db = await openDb()
  try {
    const all = await new Promise<SaveBackup[]>((resolve, reject) => {
      const req = db.transaction(STORE).objectStore(STORE).index(BY_PROJECT).getAll(project)
      req.onsuccess = () => resolve(req.result as SaveBackup[])
      req.onerror = () => reject(req.error)
    })
    const out: DocVersion[] = []
    for (const b of all) {
      const content = b.files.get(contentPath(uuid))
      if (!content) continue
      out.push({
        id: b.id!,
        replacedAt: b.replacedAt,
        reason: b.reason,
        content,
        comments: b.files.get(commentsPath(uuid)) ?? null,
      })
    }
    return out.reverse()
  } finally {
    db.close()
  }
}

/** The files worth backing up when `touched` are about to change: skips caches
 *  that get regenerated, and keeps a document's text and comments together. */
export function filesToBackUp(touched: Iterable<string>): string[] {
  const out = new Set<string>()
  for (const rel of touched) {
    if (/^files\/(search\.indexes|binder\.(autosave|backup)|user\.lock|data\/docs\.checksum)$/i.test(rel)) continue
    out.add(rel)
    const doc = /^(Files\/Data\/[^/]+)\/content\.(rtf|comments)$/i.exec(rel)
    if (doc) {
      out.add(`${doc[1]}/content.rtf`)
      out.add(`${doc[1]}/content.comments`)
    }
  }
  return [...out]
}
