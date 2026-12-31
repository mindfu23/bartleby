import { useCallback, useEffect, useRef, useState } from 'react'
import { ProjectSession, type BinderNode, type MovePosition } from './app/session'
import { exportZip } from './app/zipio'
import { writeProjectDelta } from './app/fsio'
import {
  localAvailable,
  saveProjectFull as saveLocalProjectFull,
  backupProject as backupLocalProject,
  uniqueProjectName as uniqueLocalName,
} from './app/localfs'
import { saveRecovery, loadRecovery, clearRecovery, type RecoveryRecord } from './app/recovery'
import {
  saveProjectCopy,
  saveProjectInPlace,
  saveProjectDelta,
  projectHashes,
  hashesEqual,
  refreshFullBackup,
  previousVersions,
  bartlebyCopyPath,
  conflictCopyPath,
  packageBaseName,
  isLockedByScrivener,
  changedDocUuids,
  downloadProject,
  DropboxError,
} from './app/dropboxio'
import { getAccessToken, DropboxAuthError } from './app/dropboxauth'
import { addBackup, filesToBackUp, type DocVersion } from './app/backups'
import HistoryDialog from './ui/HistoryDialog'
import { isNative } from './app/storage'
import OpenScreen from './ui/OpenScreen'
import BinderTree, { isFolderType } from './ui/BinderTree'
import EditorPane from './ui/EditorPane'
import AddDocumentDialog from './ui/AddDocumentDialog'
import MoveDialog from './ui/MoveDialog'
import SettingsDialog from './ui/SettingsDialog'
import InsightsPanel from './ui/InsightsPanel'
import { useBackHandler } from './ui/useBackHandler'

/** Titles of the binder items with these (lowercased) uuids. Items Scrivener
 *  added since we opened aren't in our binder, so they simply won't match —
 *  callers report the remainder as a count. */
function titlesFor(session: ProjectSession, uuids: Set<string>): string[] {
  if (uuids.size === 0) return []
  const titles: string[] = []
  const walk = (nodes: BinderNode[]) => {
    for (const n of nodes) {
      if (uuids.has(n.uuid.toLowerCase())) titles.push(n.title || '(untitled)')
      walk(n.children)
    }
  }
  walk(session.binderTree())
  return titles
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

export default function App() {
  const [session, setSession] = useState<ProjectSession | null>(null)
  const [dirHandle, setDirHandle] = useState<FileSystemDirectoryHandle | null>(null)
  // Set when the project lives in on-device local storage (Capacitor app). `name`
  // is its library folder base name; saves rewrite that `.scriv` in place.
  const [local, setLocal] = useState<{ name: string } | null>(null)
  const [backupDone, setBackupDone] = useState(false)
  const [saveStatus, setSaveStatus] = useState<string | null>(null)
  const [selected, setSelected] = useState<BinderNode | null>(null)
  // Mobile app-shell tab (bottom nav). Desktop keeps the two-pane layout and
  // ignores this. 'write' = editor, 'outline' = binder, 'insights' = stats.
  const [mobileTab, setMobileTab] = useState<'outline' | 'write' | 'insights'>('outline')
  const [showSettings, setShowSettings] = useState(false)
  const [showAdd, setShowAdd] = useState(false)
  const [showMove, setShowMove] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [recovery, setRecovery] = useState<RecoveryRecord | null>(null)
  // Set when the project was opened from Dropbox; enables Dropbox saves. `base`
  // is the server file-hash map at open time, for conflict detection. The
  // credential lives in dropboxauth (it refreshes itself), not here.
  const [dropbox, setDropbox] = useState<{
    scrivPath: string
    base: Map<string, string>
  } | null>(null)
  const [showDbxSave, setShowDbxSave] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  // bump to remount the editor after a restore (its text lives in the DOM)
  const [restores, setRestores] = useState(0)
  // What we last wrote to Dropbox from this session, so the next save can back
  // up those files without downloading them again.
  const lastSaved = useRef<{ session: ProjectSession; files: Map<string, Uint8Array> } | null>(null)
  // What the server looks like right now vs when we opened. Refreshed on
  // resume/focus + a slow timer, so divergence surfaces while there's still a
  // cheap decision to make — not an hour later at save time.
  const [remote, setRemote] = useState<{
    changed: boolean
    locked: boolean
    docs: string[]
    extra: number
  }>({ changed: false, locked: false, docs: [], extra: 0 })
  const [rechecking, setRechecking] = useState(false)
  // bump to re-render after session mutations (session is a mutable class instance)
  const [version, setVersion] = useState(0)
  const refresh = useCallback(() => setVersion((v) => v + 1), [])

  // On first load, surface any previously-persisted working session.
  useEffect(() => {
    void loadRecovery().then((r) => setRecovery(r))
  }, [])

  // Tier 2 auto-save: debounce-persist the working session, but ONLY while it has
  // unexported changes — a clean (exported/saved) project needs no recovery copy.
  useEffect(() => {
    if (!session) return
    const t = setTimeout(() => {
      if (session.isDirty()) void saveRecovery(session.serialize(), { dropbox, local })
    }, 2000)
    return () => clearTimeout(t)
  }, [session, version, dropbox, local])

  // Watch Dropbox for changes made elsewhere (e.g. Scrivener on the desktop)
  // while this project is open. Only while visible, so a backgrounded phone
  // isn't burning battery/data; the save-time check stays authoritative.
  const checkRemote = useCallback(async () => {
    if (!session || !dropbox) return
    try {
      const current = await projectHashes(await getAccessToken(), dropbox.scrivPath)
      const changed = !hashesEqual(current, dropbox.base)
      const uuids = changed ? changedDocUuids(dropbox.base, current) : new Set<string>()
      const docs = titlesFor(session, uuids)
      setRemote({
        changed,
        locked: isLockedByScrivener(current),
        docs,
        extra: Math.max(0, uuids.size - docs.length),
      })
    } catch {
      // offline / transient — say nothing; the save path re-checks anyway
    }
  }, [session, dropbox])

  useEffect(() => {
    if (!session || !dropbox) return
    const check = () => {
      if (document.visibilityState === 'visible') void checkRemote()
    }
    check()
    const id = setInterval(check, 60_000)
    document.addEventListener('visibilitychange', check)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', check)
    }
  }, [session, dropbox, checkRemote])

  // Flush to recovery when the tab is hidden/backgrounded (the reliable
  // "save on close" hook — async writes can't be trusted during teardown).
  useEffect(() => {
    if (!session) return
    const onHide = () => {
      if (document.visibilityState === 'hidden' && session.isDirty()) {
        void saveRecovery(session.serialize(), { dropbox, local })
      }
    }
    const onUnload = (e: BeforeUnloadEvent) => {
      if (session.isDirty()) {
        e.preventDefault()
        e.returnValue = ''
      }
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('beforeunload', onUnload)

    // Native: Android can background/kill the app without a reliable
    // visibilitychange, so hook Capacitor's own lifecycle event too. Both may
    // fire — saveRecovery is idempotent, so a double flush is harmless.
    let removeNative: (() => void) | undefined
    if (isNative()) {
      void import('@capacitor/app').then(({ App: CapApp }) =>
        CapApp.addListener('pause', () => {
          if (session.isDirty()) void saveRecovery(session.serialize(), { dropbox, local })
        }).then((h) => {
          removeNative = () => void h.remove()
        }),
      )
    }

    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('beforeunload', onUnload)
      removeNative?.()
    }
  }, [session, dropbox, local])

  const closeProject = () => {
    if (!session) return
    // Keep a recovery copy only if there are unexported changes to lose.
    if (session.isDirty()) {
      const snapshot = session.serialize()
      const source = { dropbox, local }
      void saveRecovery(snapshot, source)
      setRecovery({ projectName: snapshot.projectName, savedAt: Date.now(), snapshot, source })
    } else {
      void clearRecovery()
      setRecovery(null)
    }
    setSession(null)
    setDirHandle(null)
    setDropbox(null)
    setLocal(null)
    setSelected(null)
  }

  // Android back inside a project: step down the shell instead of quitting —
  // Write/Insights → Outline, Outline → close (recovery keeps dirty work) →
  // open screen. Desktop-width layouts have no tabs, so back closes directly.
  // Dialogs register their own handlers on top of this one.
  useBackHandler(session !== null, () => {
    const hasTabs = !window.matchMedia('(min-width: 768px)').matches
    if (hasTabs && mobileTab !== 'outline') setMobileTab('outline')
    else closeProject()
  })
  // The inline save-to-Dropbox sheet closes like any other dialog.
  useBackHandler(showDbxSave, () => setShowDbxSave(false))

  if (!session) {
    return (
      <OpenScreen
        recovery={recovery}
        onRestore={() => {
          if (!recovery) return
          setSession(ProjectSession.deserialize(recovery.snapshot))
          setDirHandle(null)
          setDropbox(recovery.source?.dropbox ?? null)
          setLocal(recovery.source?.local ?? null)
          setBackupDone(false)
          setSaveStatus(null)
          setSelected(null)
          setRecovery(null)
        }}
        onDiscard={() => {
          void clearRecovery()
          setRecovery(null)
        }}
        onOpen={(s, handle) => {
          setSession(s)
          setDirHandle(handle)
          setDropbox(null)
          setLocal(null)
          setBackupDone(false)
          setSaveStatus(null)
          setSelected(null)
          setRecovery(null)
        }}
        onOpenLocal={(s, name) => {
          setSession(s)
          setDirHandle(null)
          setDropbox(null)
          setLocal({ name })
          setBackupDone(false)
          setSaveStatus(null)
          setSelected(null)
          setRecovery(null)
        }}
        onOpenDropbox={(s, scrivPath, baseHashes) => {
          setSession(s)
          setDirHandle(null)
          setDropbox({ scrivPath, base: baseHashes })
          setLocal(null)
          setBackupDone(false)
          setSaveStatus(null)
          setSelected(null)
          setRecovery(null)
        }}
      />
    )
  }

  const selectNode = (node: BinderNode) => {
    setSelected(node)
    // On mobile, picking an item in Outline jumps to the Write tab.
    if (!isFolderType(node.type)) setMobileTab('write')
  }

  const findByUuid = (uuid: string): BinderNode | null => {
    const walk = (nodes: BinderNode[]): BinderNode | null => {
      for (const n of nodes) {
        if (n.uuid === uuid) return n
        const hit = walk(n.children)
        if (hit) return hit
      }
      return null
    }
    return walk(session.binderTree())
  }

  /** Nearest folder containing `target` (null = binder root, undefined = not found). */
  const ancestorFolder = (
    nodes: BinderNode[],
    target: string,
    folder: string | null = null,
  ): string | null | undefined => {
    for (const n of nodes) {
      if (n.uuid === target) return folder
      const hit = ancestorFolder(n.children, target, isFolderType(n.type) ? n.uuid : folder)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  /** Where "Add document" should default: the current folder / the selected item's
   *  folder, else the Draft folder, else binder root. */
  const defaultAddParent = (): string | null => {
    if (selected) {
      if (isFolderType(selected.type)) return selected.uuid
      const folder = ancestorFolder(session.binderTree(), selected.uuid)
      if (folder !== undefined) return folder
    }
    return session.binderTree().find((n) => n.type === 'DraftFolder')?.uuid ?? null
  }

  const saveEdit = (newText: string): string | null => {
    if (!selected) return null
    try {
      session.applyEdit(selected.uuid, newText)
      refresh()
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }

  const addDocument = (parentUuid: string | null, title: string): string | null => {
    try {
      const uuid = session.addDocument(parentUuid, title, '')
      refresh()
      const node = findByUuid(uuid)
      if (node) setSelected(node)
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }

  const moveItem = (dragUuid: string, refUuid: string, position: MovePosition) => {
    try {
      session.moveItem(dragUuid, refUuid, position)
      refresh()
      const node = findByUuid(dragUuid)
      if (node) setSelected(node)
    } catch {
      // illegal move (e.g. into its own descendant) — leave the binder unchanged
    }
  }

  // Touch-friendly move: pick a destination folder (or root) + top/bottom, then
  // translate to a moveItem ref/position. Mirrors the mouse drag-and-drop.
  const moveToLocation = (destFolderUuid: string | null, position: 'top' | 'bottom'): string | null => {
    if (!selected) return null
    try {
      const roots = session.binderTree()
      let refUuid: string
      let pos: MovePosition
      if (destFolderUuid) {
        const folder = findByUuid(destFolderUuid)
        if (!folder) return 'Destination folder not found.'
        if (position === 'bottom' || folder.children.length === 0) {
          refUuid = destFolderUuid
          pos = 'inside'
        } else {
          refUuid = folder.children[0].uuid
          pos = 'before'
        }
      } else if (position === 'top') {
        refUuid = roots[0].uuid
        pos = 'before'
      } else {
        refUuid = roots[roots.length - 1].uuid
        pos = 'after'
      }
      if (refUuid === selected.uuid) return null // already there
      session.moveItem(selected.uuid, refUuid, pos)
      refresh()
      const node = findByUuid(selected.uuid)
      if (node) setSelected(node)
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }

  const trashSelected = () => {
    if (!selected) return
    try {
      session.moveToTrash(selected.uuid)
      refresh()
      setSelected(null)
      setSaveStatus(`Moved “${selected.title || 'item'}” to Trash`)
      setTimeout(() => setSaveStatus(null), 4000)
    } catch (e) {
      setSaveStatus(e instanceof Error ? e.message : String(e))
    }
  }

  const renameItem = (title: string): string | null => {
    if (!selected) return null
    try {
      session.renameItem(selected.uuid, title)
      refresh()
      const node = findByUuid(selected.uuid)
      if (node) setSelected(node) // reparse produced a fresh node; keep selection current
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }

  const addComment = (start: number, end: number, text: string): string | null => {
    if (!selected) return null
    try {
      session.addComment(selected.uuid, start, end, text)
      refresh()
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }

  const editComment = (id: string, text: string) => {
    if (!selected) return
    try {
      session.editComment(selected.uuid, id, text)
      refresh()
    } catch {
      /* ignore — comment edit is best-effort */
    }
  }

  const deleteComment = (id: string) => {
    if (!selected) return
    try {
      session.deleteComment(selected.uuid, id)
      refresh()
    } catch {
      /* ignore */
    }
  }

  const doExport = async () => {
    setExporting(true)
    try {
      const blob = await exportZip(session.exportFiles(), `${session.projectName}.scriv`)
      downloadBlob(blob, `${session.projectName}-edited.scriv.zip`)
      // In zip mode the export IS the save — clear the dirty/unexported state.
      // In folder mode the source folder is still unsaved until "Save to project
      // folder", so leave it dirty there.
      if (!dirHandle) {
        session.markSaved()
        refresh()
        void clearRecovery() // work is now in the exported file; no recovery needed
        setRecovery(null)
      }
    } finally {
      setExporting(false)
    }
  }

  const saveToFolder = async () => {
    if (!dirHandle || !session.isDirty()) return
    if (
      !window.confirm(
        'Save changes directly into the project folder?\n\n' +
          'Make sure the project is CLOSED in Scrivener first. ' +
          (backupDone
            ? ''
            : 'A backup zip of the original project will be downloaded before anything is written.'),
      )
    ) {
      return
    }
    setSaveStatus('Saving…')
    try {
      if (!backupDone) {
        const backup = await exportZip(
          session.exportOriginalFiles(),
          `${session.projectName}.scriv`,
        )
        downloadBlob(backup, `${session.projectName}-backup.scriv.zip`)
        setBackupDone(true)
      }
      const { writes, deletes } = session.exportDelta()
      await writeProjectDelta(dirHandle, writes, deletes)
      session.markSaved()
      refresh()
      void clearRecovery() // saved to the source folder; no recovery needed
      setRecovery(null)
      setSaveStatus('Saved to folder ✓')
      setTimeout(() => setSaveStatus(null), 3000)
    } catch (e) {
      setSaveStatus(`Save failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // Save an already-local project back to its on-device folder. A full write
  // (not a delta) keeps the on-disk `.scrivx` named after the package — the one
  // invariant that, if broken, makes Scrivener mint a rival binder (#6) — and is
  // cheap on-device. A one-time safety copy is made before the first save.
  const saveToLocal = async () => {
    if (!local || !session.isDirty()) return
    setSaveStatus('Saving…')
    try {
      if (!backupDone) {
        await backupLocalProject(local.name) // best-effort; never blocks the save
        setBackupDone(true)
      }
      await saveLocalProjectFull(local.name, session.exportFiles(local.name))
      session.markSaved()
      refresh()
      void clearRecovery()
      setRecovery(null)
      setSaveStatus('Saved to device ✓')
      setTimeout(() => setSaveStatus(null), 3000)
    } catch (e) {
      setSaveStatus(`Save failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // Store the currently-open project (opened from a zip copy, Dropbox, etc.) into
  // on-device storage, then switch to saving it locally from here on.
  const saveCurrentToDevice = async () => {
    setSaveStatus('Saving to this device…')
    try {
      const name = await uniqueLocalName(session.projectName)
      await saveLocalProjectFull(name, session.exportFiles(name))
      session.markSaved()
      setLocal({ name })
      setDirHandle(null)
      setDropbox(null)
      setBackupDone(true) // the fresh full copy is itself the baseline
      refresh()
      void clearRecovery()
      setRecovery(null)
      setSaveStatus(`Saved to this device as “${name}” ✓`)
      setTimeout(() => setSaveStatus(null), 4000)
    } catch (e) {
      setSaveStatus(`Save failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1)

  const afterDropboxSave = (msg: string) => {
    session.markSaved()
    refresh()
    void clearRecovery()
    setRecovery(null)
    setSaveStatus(msg)
    setTimeout(() => setSaveStatus(null), 7000)
  }

  const dropboxErr = (e: unknown): string => {
    if (e instanceof DropboxAuthError) return `Dropbox: ${e.message}`
    if (e instanceof DropboxError && /→ 401/.test(e.message)) {
      return 'Dropbox rejected the credential — Close and connect again.'
    }
    if (e instanceof DropboxError && e.message.includes('insufficient_space')) {
      return 'Dropbox save failed: your Dropbox is full. Free some space, then save again. Your changes are still here.'
    }
    return `Dropbox save failed: ${e instanceof Error ? e.message : String(e)}`
  }

  const saveDropboxCopy = async () => {
    if (!dropbox) return
    setShowDbxSave(false)
    const dest = bartlebyCopyPath(dropbox.scrivPath)
    setSaveStatus('Saving a copy to Dropbox…')
    try {
      await saveProjectCopy(
        await getAccessToken(),
        dropbox.scrivPath,
        dest,
        session.exportFiles(packageBaseName(dest)),
        { onProgress: (n, total) => setSaveStatus(`Saving a copy to Dropbox… file ${n} of ${total}`) },
      )
      afterDropboxSave(`Saved copy → ${basename(dest)} ✓`)
    } catch (e) {
      setSaveStatus(dropboxErr(e))
    }
  }

  /** Keep the versions a save is about to replace. Throws → the save stops. */
  const backUpBeforeWrite =
    (token: string, scrivPath: string) =>
    async (rels: string[], server: Map<string, string>) => {
      const wanted = filesToBackUp(rels)
      if (wanted.length === 0) return
      const known =
        lastSaved.current?.session === session
          ? lastSaved.current.files
          : session.exportOriginalFiles()
      const files = await previousVersions(token, scrivPath, wanted, server, known)
      try {
        await addBackup({
          project: scrivPath.toLowerCase(),
          replacedAt: Date.now(),
          reason: 'save',
          files,
        })
      } catch (e) {
        console.warn('backup failed', e)
        throw new DropboxError('couldn’t keep a backup on this device (is it out of space?). Nothing was overwritten.')
      }
    }

  const restoreVersion = async (v: DocVersion): Promise<string | null> => {
    if (!dropbox || !selected) return 'Open the document first.'
    try {
      // The text being replaced may never have been saved, so keep it too.
      await addBackup({
        project: dropbox.scrivPath.toLowerCase(),
        replacedAt: Date.now(),
        reason: 'restore',
        files: session.docFiles(selected.uuid),
      })
      session.restoreDoc(selected.uuid, v.content, v.comments)
    } catch (e) {
      return `Couldn’t restore: ${e instanceof Error ? e.message : String(e)}`
    }
    setRestores((n) => n + 1)
    refresh()
    setSaveStatus('Earlier version restored here. Save to Dropbox to keep it.')
    setTimeout(() => setSaveStatus(null), 7000)
    return null
  }

  const saveDropboxInPlace = async () => {
    if (!dropbox) return
    setShowDbxSave(false)
    setSaveStatus('Checking Dropbox for other changes…')
    try {
      const token = await getAccessToken()
      // Did the project change on another device since we opened it?
      const current = await projectHashes(token, dropbox.scrivPath)
      if (!hashesEqual(current, dropbox.base)) {
        const theirs = changedDocUuids(dropbox.base, current)
        const ours = new Set(session.dirtyDocUuids().map((u) => u.toLowerCase()))
        const collided = [...ours].filter((u) => theirs.has(u))

        // Divergence isn't automatically a conflict. If they touched only
        // documents we didn't, our edits can be rebased onto their newer
        // version and both survive. Binder changes can't be rebased (their
        // .scrivx may hold renames/moves we can't see), so those still fork.
        if (collided.length === 0 && !session.hasBinderChanges()) {
          if (!backupDone) {
            setSaveStatus('Checking the full backup…')
            await refreshFullBackup(token, dropbox.scrivPath)
            setBackupDone(true)
          }
          setSaveStatus('Merging your changes into the newer Dropbox version…')
          const { writes, deletes } = session.exportRebase()
          await backUpBeforeWrite(token, dropbox.scrivPath)([...writes.keys(), ...deletes], current)
          await saveProjectDelta(token, dropbox.scrivPath, writes, deletes)
          const names = titlesFor(session, theirs)
          // Our in-memory copy still lacks THEIR edits, so take the merged
          // result from the server — safe now that our work is saved.
          await reloadAfterSave(
            `Merged ✓ Your edits saved${names.length ? `; ${names.map((n) => `“${n}”`).join(', ')} updated from Scrivener` : ''}.`,
          )
          return
        }

        const dest = conflictCopyPath(dropbox.scrivPath)
        setSaveStatus('Same document changed in both places — writing a conflict copy…')
        await saveProjectCopy(
          token,
          dropbox.scrivPath,
          dest,
          session.exportFiles(packageBaseName(dest)),
        )
        const names = titlesFor(session, new Set(collided))
        const why = session.hasBinderChanges()
          ? 'the binder changed here and the project changed there'
          : `also edited elsewhere: ${names.map((n) => `“${n}”`).join(', ') || 'a document'}`
        setSaveStatus(
          `⚠ ${why} — your version saved to ${basename(dest)}; the original is untouched.`,
        )
        return
      }
      let fullBackup = true
      if (!backupDone) {
        setSaveStatus('Checking the full backup…')
        fullBackup = await refreshFullBackup(token, dropbox.scrivPath)
        setBackupDone(true)
      }
      setSaveStatus('Saving in place…')
      const out = session.exportFiles(packageBaseName(dropbox.scrivPath))
      await saveProjectInPlace(
        token,
        dropbox.scrivPath,
        out,
        {
          beforeWrite: backUpBeforeWrite(token, dropbox.scrivPath),
          onProgress: (n, total) => setSaveStatus(`Saving in place… file ${n} of ${total}`),
          // Track our own writes in the base as they land, so retrying a save
          // that died part-way isn't mistaken for a conflict with ourselves.
          onWrote: (path, hash) => {
            if (hash) dropbox.base.set(path, hash)
            else dropbox.base.delete(path)
          },
        },
      )
      setDropbox({ ...dropbox, base: await projectHashes(token, dropbox.scrivPath) })
      lastSaved.current = { session, files: out }
      afterDropboxSave(
        fullBackup
          ? 'Saved in place to Dropbox ✓'
          : 'Saved in place to Dropbox ✓ (no room there for a full backup; earlier versions are kept on this device)',
      )
    } catch (e) {
      // `base` may have moved on if some files landed; keep recovery in step.
      if (session.isDirty()) void saveRecovery(session.serialize(), { dropbox, local })
      setSaveStatus(dropboxErr(e))
    }
  }

  /** Human-readable summary of what changed in Dropbox. */
  const describeRemote = (): string => {
    const names = remote.docs.map((d) => `“${d}”`)
    if (remote.extra > 0) names.push(`${remote.extra} new/unknown document${remote.extra === 1 ? '' : 's'}`)
    return names.length ? names.join(', ') : 'project settings or structure'
  }

  /** Re-open from Dropbox after our work is safely written, so the session
   *  reflects the merged result. Keeps the reader where they were. */
  const reloadAfterSave = async (msg: string) => {
    if (!dropbox) return
    const keep = selected?.uuid ?? null
    const { files, hashes } = await downloadProject(await getAccessToken(), dropbox.scrivPath)
    const fresh = ProjectSession.open(files)
    setSession(fresh)
    setDropbox({ ...dropbox, base: hashes })
    setRemote({ changed: false, locked: isLockedByScrivener(hashes), docs: [], extra: 0 })
    const find = (nodes: BinderNode[]): BinderNode | null => {
      for (const n of nodes) {
        if (n.uuid === keep) return n
        const hit = find(n.children)
        if (hit) return hit
      }
      return null
    }
    setSelected(keep ? find(fresh.binderTree()) : null)
    void clearRecovery()
    setRecovery(null)
    setSaveStatus(msg)
    setTimeout(() => setSaveStatus(null), 8000)
  }

  /** Throw away the local session and take the server's current version. */
  const reloadFromDropbox = async () => {
    if (!dropbox) return
    if (
      session.isDirty() &&
      !window.confirm(
        'Reload the latest version from Dropbox?\n\n' +
          'Your unsaved Bartleby changes will be LOST. To keep them, cancel and use ' +
          '“Save to Dropbox → Save a copy” first.',
      )
    ) {
      return
    }
    setSaveStatus('Reloading from Dropbox…')
    try {
      const { files, hashes } = await downloadProject(await getAccessToken(), dropbox.scrivPath)
      setSession(ProjectSession.open(files))
      setDropbox({ ...dropbox, base: hashes })
      setSelected(null)
      setBackupDone(false)
      setRemote({ changed: false, locked: isLockedByScrivener(hashes), docs: [], extra: 0 })
      void clearRecovery()
      setRecovery(null)
      setSaveStatus('Reloaded the latest version ✓')
      setTimeout(() => setSaveStatus(null), 4000)
    } catch (e) {
      setSaveStatus(dropboxErr(e))
    }
  }

  return (
    <div className="flex h-full flex-col overflow-x-hidden bg-canvas">
      <header className="flex flex-wrap items-center gap-2 border-b border-edge px-3 py-2">
        <span className="font-serif text-lg text-accent">Bartleby</span>
        <span className="truncate text-sm text-ink-soft">
          {session.projectName}.scriv
          {session.isDirty() && (
            <span className="ml-2 text-xs text-accent">● unexported changes</span>
          )}
        </span>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <button
            onClick={() => setShowSettings(true)}
            aria-label="Settings"
            title="Settings"
            className="rounded-full p-2 text-lg text-ink-soft hover:bg-surface"
          >
            ⚙
          </button>
          {saveStatus && (
            <span
              className={`min-w-0 text-xs [overflow-wrap:anywhere] ${/failed|rejected|^Dropbox:/.test(saveStatus) ? 'text-red-400' : 'text-emerald-400'}`}
            >
              {saveStatus}
            </span>
          )}
          <button
            onClick={() => setShowAdd(true)}
            className="rounded border border-edge px-3 py-1.5 text-sm text-ink hover:bg-surface"
          >
            Add document
          </button>
          {dirHandle && (
            <button
              onClick={saveToFolder}
              disabled={!session.isDirty()}
              className="rounded bg-accent px-3 py-1.5 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-40"
            >
              Save to project folder
            </button>
          )}
          {dropbox && (
            <button
              onClick={() => setShowDbxSave(true)}
              className="rounded bg-sky-700 px-3 py-1.5 text-sm font-medium text-sky-50 hover:bg-sky-600"
            >
              {session.isDirty() ? '● ' : ''}Save to Dropbox
            </button>
          )}
          {local && (
            <button
              onClick={saveToLocal}
              disabled={!session.isDirty()}
              className="rounded bg-accent px-3 py-1.5 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-40"
            >
              {session.isDirty() ? '● ' : ''}Save
            </button>
          )}
          {!local && localAvailable() && (
            <button
              onClick={saveCurrentToDevice}
              className="rounded border border-edge px-3 py-1.5 text-sm text-ink hover:bg-surface"
            >
              Save to this device
            </button>
          )}
          <button
            onClick={doExport}
            disabled={exporting}
            title={session.isDirty() ? 'You have changes to export' : undefined}
            className={`rounded px-3 py-1.5 text-sm font-medium disabled:opacity-50 ${
              dirHandle && !session.isDirty()
                ? 'border border-edge text-ink hover:bg-surface'
                : 'bg-accent text-on-accent hover:bg-accent-hover'
            }`}
          >
            {exporting
              ? 'Exporting…'
              : `${session.isDirty() ? '● ' : ''}Export copy (.zip)`}
          </button>
          <button
            onClick={closeProject}
            className="hidden rounded px-3 py-1.5 text-sm text-ink-soft hover:bg-surface md:inline-block"
          >
            Close
          </button>
        </div>
      </header>

      {dropbox && (remote.changed || remote.locked) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-700/50 bg-amber-950/40 px-3 py-2 text-xs text-amber-100">
          {remote.changed ? (
            <span>
              ⚠ Changed in Dropbox since you opened it — {describeRemote()}. Saving now would
              write a separate copy instead of merging.
            </span>
          ) : (
            <span>⚠ This project is open in Scrivener — close it there before saving.</span>
          )}
          {remote.changed && (
            <button
              onClick={reloadFromDropbox}
              className="rounded border border-amber-600 px-2 py-0.5 font-medium hover:bg-amber-900/50"
            >
              Reload latest{session.isDirty() ? ' (discards my edits)' : ''}
            </button>
          )}
          {remote.locked && !remote.changed && (
            <button
              disabled={rechecking}
              onClick={async () => {
                setRechecking(true)
                try {
                  await checkRemote()
                } finally {
                  setRechecking(false)
                }
              }}
              className="rounded border border-amber-600 px-2 py-0.5 font-medium hover:bg-amber-900/50 disabled:opacity-50"
            >
              {rechecking ? 'Checking…' : 'Check again'}
            </button>
          )}
          <button
            onClick={() => setRemote({ ...remote, changed: false, locked: false })}
            className="rounded px-2 py-0.5 text-amber-200/80 hover:bg-amber-900/50"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1">
        {/* Desktop binder — always visible in the two-pane layout. */}
        <aside className="hidden w-72 shrink-0 overflow-y-auto border-r border-edge bg-panel md:block">
          <BinderTree
            roots={session.binderTree()}
            selected={selected?.uuid ?? null}
            isDirty={(uuid) => session.isDirty(uuid)}
            onSelect={selectNode}
            onMove={moveItem}
          />
        </aside>

        <main className="relative min-w-0 flex-1">
          {/* Editor: shown on desktop always; on mobile only for the Write tab.
              Kept mounted so an in-progress edit survives tab switches. */}
          <div className={`h-full ${mobileTab === 'write' ? 'block' : 'hidden'} md:block`}>
            <EditorPane
              key={restores}
              node={selected}
              text={selected && !isFolderType(selected.type) ? session.readDoc(selected.uuid) : ''}
              comments={selected && !isFolderType(selected.type) ? session.getComments(selected.uuid) : []}
              onSave={saveEdit}
              onRename={renameItem}
              onAddComment={addComment}
              onEditComment={editComment}
              onDeleteComment={deleteComment}
              onMoveRequest={() => setShowMove(true)}
              onTrash={trashSelected}
              onHistory={dropbox ? () => setShowHistory(true) : undefined}
            />
          </div>

          {/* Mobile Outline tab — the binder full-width. */}
          <div
            className={`h-full overflow-y-auto ${mobileTab === 'outline' ? 'block' : 'hidden'} md:hidden`}
          >
            <BinderTree
              roots={session.binderTree()}
              selected={selected?.uuid ?? null}
              isDirty={(uuid) => session.isDirty(uuid)}
              onSelect={selectNode}
              onMove={moveItem}
            />
          </div>

          {/* Mobile Insights tab — mounted only when active. */}
          {mobileTab === 'insights' && (
            <div className="h-full overflow-y-auto md:hidden">
              <InsightsPanel session={session} version={version} />
            </div>
          )}
        </main>
      </div>

      {/* Bottom navigation — mobile app shell (Figma). Desktop uses the two-pane layout. */}
      <nav className="flex shrink-0 border-t border-edge bg-panel text-ink-soft md:hidden">
        {[
          { key: 'home', label: 'Home', icon: '📚', onClick: closeProject },
          { key: 'outline', label: 'Outline', icon: '≡', onClick: () => setMobileTab('outline') },
          { key: 'write', label: 'Write', icon: '✎', onClick: () => setMobileTab('write') },
          { key: 'insights', label: 'Insights', icon: '📊', onClick: () => setMobileTab('insights') },
        ].map((tab) => {
          const active = tab.key === mobileTab
          return (
            <button
              key={tab.key}
              onClick={tab.onClick}
              aria-current={active ? 'page' : undefined}
              className={`flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px] ${
                active ? 'text-accent' : 'hover:text-ink'
              }`}
            >
              <span className="text-base leading-none">{tab.icon}</span>
              {tab.label}
            </button>
          )
        })}
      </nav>

      {showSettings && <SettingsDialog onClose={() => setShowSettings(false)} />}

      {showAdd && (
        <AddDocumentDialog
          roots={session.binderTree()}
          defaultParent={defaultAddParent()}
          onAdd={addDocument}
          onClose={() => setShowAdd(false)}
        />
      )}

      {showMove && selected && (
        <MoveDialog
          roots={session.binderTree()}
          node={selected}
          onMove={moveToLocation}
          onClose={() => setShowMove(false)}
        />
      )}

      {showHistory && dropbox && selected && (
        <HistoryDialog
          project={dropbox.scrivPath.toLowerCase()}
          node={selected}
          currentText={session.readDoc(selected.uuid)}
          onRestore={restoreVersion}
          onClose={() => setShowHistory(false)}
        />
      )}

      {showDbxSave && dropbox && (
        <div
          className="fixed inset-0 z-20 flex items-center justify-center bg-black/60 p-4"
          onClick={() => setShowDbxSave(false)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-edge bg-canvas p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-medium text-ink">Save to Dropbox</h3>
            <p className="mt-1 text-xs text-ink-faint">{basename(dropbox.scrivPath)}</p>
            <button
              onClick={saveDropboxCopy}
              className="mt-4 w-full rounded-lg border border-edge px-4 py-3 text-left hover:bg-surface"
            >
              <div className="text-sm font-medium text-ink">Save a copy (safe)</div>
              <div className="text-xs text-ink-soft">
                Writes {basename(bartlebyCopyPath(dropbox.scrivPath))} — your original is never touched.
              </div>
            </button>
            <button
              onClick={saveDropboxInPlace}
              className="mt-2 w-full rounded-lg border border-sky-800 bg-sky-950/40 px-4 py-3 text-left hover:bg-sky-900/40"
            >
              <div className="text-sm font-medium text-sky-100">Save in place (overwrite original)</div>
              <div className="text-xs text-ink-soft">
                Checks for changes made elsewhere, keeps the versions it replaces (see History), then
                uploads only what changed.
              </div>
            </button>
            <button
              onClick={() => setShowDbxSave(false)}
              className="mt-4 w-full rounded px-3 py-1.5 text-sm text-ink-soft hover:bg-surface"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
