import { useEffect, useRef, useState } from 'react'
import { ProjectSession } from '../app/session'
import { importZip, importFileList } from '../app/zipio'
import { supportsDirectAccess, pickProjectDirectory, readProject } from '../app/fsio'
import {
  localAvailable,
  listProjects as listLocalProjects,
  readProject as readLocalProject,
  saveProjectFull as saveLocalProjectFull,
  deleteProject as deleteLocalProject,
  uniqueProjectName as uniqueLocalName,
} from '../app/localfs'
import type { RecoveryRecord } from '../app/recovery'
import DropboxDialog from './DropboxDialog'
import SettingsDialog from './SettingsDialog'
import { consumeResumeFlag } from '../app/dropboxauth'
import { useBackHandler } from './useBackHandler'

interface Props {
  onOpen: (session: ProjectSession, dirHandle: FileSystemDirectoryHandle | null) => void
  onOpenLocal: (session: ProjectSession, name: string) => void
  onOpenDropbox: (
    session: ProjectSession,
    scrivPath: string,
    baseHashes: Map<string, string>,
  ) => void
  recovery: RecoveryRecord | null
  onRestore: () => void
  onDiscard: () => void
}

export default function OpenScreen({
  onOpen,
  onOpenLocal,
  onOpenDropbox,
  recovery,
  onRestore,
  onDiscard,
}: Props) {
  const folderRef = useRef<HTMLInputElement>(null)
  const zipRef = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [choices, setChoices] = useState<FileSystemDirectoryHandle[] | null>(null)
  // Reopen the Dropbox picker automatically when we land back from the OAuth
  // redirect, so connecting feels like one continuous action.
  const [showDropbox, setShowDropbox] = useState(() => consumeResumeFlag())
  const [showSettings, setShowSettings] = useState(false)
  // Android back closes the inline project chooser (the named dialogs
  // register their own handlers). With nothing open, back minimizes the app.
  useBackHandler(choices !== null, () => setChoices(null))
  const direct = supportsDirectAccess()

  // Projects stored on this device (native app only). null = not loaded yet.
  const [localProjects, setLocalProjects] = useState<string[] | null>(null)
  useEffect(() => {
    if (!localAvailable()) return
    void listLocalProjects()
      .then(setLocalProjects)
      .catch(() => setLocalProjects([]))
  }, [])

  const openLocal = async (name: string) => {
    setBusy(true)
    setError(null)
    try {
      const files = await readLocalProject(name)
      if (files.size === 0) {
        setError('That project has no files on this device.')
        return
      }
      onOpenLocal(ProjectSession.open(files), name)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const removeLocal = async (name: string) => {
    if (!window.confirm(`Delete “${name}” from this device? This can’t be undone.`)) return
    await deleteLocalProject(name)
    setLocalProjects((prev) => (prev ?? []).filter((n) => n !== name))
  }

  // Create a new blank project on this device from the bundled template, then
  // open it. The template is cloned (not authored) so its RTF stays valid, and
  // exportFiles(name) renames the binder to the new package name.
  const createNewLocal = async () => {
    const entered = window.prompt('Name your new project:', 'Untitled Project')?.trim()
    if (!entered) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`${import.meta.env.BASE_URL}blank-template.scriv.zip`)
      if (!res.ok) throw new Error('Could not load the project template.')
      const template = await importZip(await res.arrayBuffer())
      const name = await uniqueLocalName(entered)
      const built = ProjectSession.open(template)
      await saveLocalProjectFull(name, built.exportFiles(name))
      // Re-open from the stored copy so the session is canonical for the name.
      onOpenLocal(ProjectSession.open(await readLocalProject(name)), name)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const openFrom = async (
    load: () => Promise<{
      files: Map<string, Uint8Array>
      handle: FileSystemDirectoryHandle | null
    } | null>,
  ) => {
    setBusy(true)
    setError(null)
    try {
      const result = await load()
      if (result === null) return // user cancelled the picker
      if (result.files.size === 0) {
        setError('No files found in the selection.')
        return
      }
      onOpen(ProjectSession.open(result.files), result.handle)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const chooseProject = (handle: FileSystemDirectoryHandle) => {
    setChoices(null)
    void openFrom(async () => {
      const project = await readProject(handle)
      return { files: project.files, handle: project.handle }
    })
  }

  return (
    <div className="relative flex h-full flex-col items-center justify-center gap-6 bg-canvas px-6 text-ink">
      <button
        onClick={() => setShowSettings(true)}
        aria-label="Settings"
        title="Settings"
        className="absolute right-3 top-3 rounded-full p-2 text-xl text-ink-soft hover:bg-surface"
      >
        ⚙
      </button>
      <div className="text-center">
        <h1 className="font-serif text-5xl text-accent">Bartleby</h1>
        <p className="mt-2 max-w-md text-ink-soft">
          Open a Scrivener 3 project, browse the binder, edit document text, and
          save your changes back — with a backup made first.
        </p>
      </div>

      {recovery && (
        <div className="flex w-full max-w-sm flex-col gap-2 rounded-lg border border-accent bg-accent-soft p-4">
          <p className="text-sm text-accent">
            Continue where you left off — <span className="font-medium">{recovery.projectName}.scriv</span>
          </p>
          <p className="text-xs text-ink-soft">
            Auto-saved backup in this browser · {new Date(recovery.savedAt).toLocaleString()}
          </p>
          <div className="mt-1 flex gap-2">
            <button
              onClick={onRestore}
              className="rounded bg-accent px-4 py-1.5 text-sm font-medium text-on-accent hover:bg-accent-hover"
            >
              Restore
            </button>
            <button
              onClick={onDiscard}
              className="rounded px-3 py-1.5 text-sm text-ink-soft hover:bg-surface"
            >
              Discard
            </button>
          </div>
        </div>
      )}

      <div className="flex w-full max-w-sm flex-col gap-3">
        <button
          disabled={busy}
          onClick={() => {
            if (direct) {
              void openFrom(async () => {
                const res = await pickProjectDirectory()
                if (!res) return null
                if (res.kind === 'choose') {
                  setChoices(res.candidates) // several projects — let the user pick one
                  return null
                }
                return { files: res.project.files, handle: res.project.handle }
              })
            } else {
              folderRef.current?.click()
            }
          }}
          className="rounded-lg bg-accent px-5 py-3 font-medium text-on-accent transition hover:bg-accent-hover disabled:opacity-50"
        >
          Open a .scriv project folder
        </button>
        <button
          disabled={busy}
          onClick={() => zipRef.current?.click()}
          className="rounded-lg border border-edge px-5 py-3 font-medium text-ink transition hover:bg-surface disabled:opacity-50"
        >
          Open a project or .zip (copy)
        </button>
        <button
          disabled={busy}
          onClick={() => setShowDropbox(true)}
          className="rounded-lg border border-sky-800 bg-sky-950/40 px-5 py-3 font-medium text-sky-100 transition hover:bg-sky-900/50 disabled:opacity-50"
        >
          Open from Dropbox (beta)
        </button>
        <p className="text-center text-xs text-ink-faint">
          {direct
            ? 'Folder mode saves changes straight back into the project — on macOS, pick the folder that CONTAINS your .scriv. The other button opens a .scriv or .zip as a copy (edit + export a new copy; the original isn’t touched).'
            : 'This browser can’t write to folders — open a .scriv or .zip and export an edited copy. On phones, zip the .scriv folder first.'}
        </p>
      </div>

      {localAvailable() && (
        <div className="flex w-full max-w-sm flex-col gap-2">
          <button
            disabled={busy}
            onClick={() => void createNewLocal()}
            className="rounded-lg border border-edge px-5 py-3 font-medium text-ink transition hover:bg-surface disabled:opacity-50"
          >
            + New blank project
          </button>
          {localProjects && localProjects.length > 0 && (
            <div className="flex flex-col gap-1">
              <h2 className="px-1 text-sm font-medium text-ink-soft">On this device</h2>
              {localProjects.map((name) => (
                <div key={name} className="flex items-center gap-1 rounded hover:bg-surface">
                  <button
                    disabled={busy}
                    onClick={() => void openLocal(name)}
                    className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-sm text-ink disabled:opacity-50"
                  >
                    <span className="shrink-0">📖</span>
                    <span className="truncate">{name}</span>
                  </button>
                  <button
                    onClick={() => void removeLocal(name)}
                    aria-label={`Delete ${name} from this device`}
                    title="Delete from this device"
                    className="shrink-0 px-2 py-2 text-ink-faint hover:text-red-400"
                  >
                    🗑
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {showSettings && <SettingsDialog onClose={() => setShowSettings(false)} />}

      {showDropbox && (
        <DropboxDialog
          onOpen={(s, scrivPath, baseHashes) => {
            setShowDropbox(false)
            onOpenDropbox(s, scrivPath, baseHashes)
          }}
          onClose={() => setShowDropbox(false)}
        />
      )}

      {choices && (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/60 p-6">
          <div className="flex max-h-[80vh] w-full max-w-sm flex-col rounded-lg border border-edge bg-canvas p-4">
            <h2 className="mb-1 font-medium text-accent">Choose a project</h2>
            <p className="mb-3 text-xs text-ink-soft">
              {choices.length} Scrivener projects in that folder. Which one?
            </p>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {choices.map((h) => (
                <button
                  key={h.name}
                  onClick={() => chooseProject(h)}
                  className="flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm text-ink hover:bg-surface"
                >
                  <span className="shrink-0">📖</span>
                  <span className="truncate">{h.name}</span>
                </button>
              ))}
            </div>
            <button
              onClick={() => setChoices(null)}
              className="mt-3 self-end rounded px-3 py-1.5 text-sm text-ink-soft hover:bg-surface"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {busy && <p className="text-sm text-ink-soft">Reading project…</p>}
      {error && (
        <p className="max-w-md rounded-md border border-red-800 bg-red-950 px-4 py-2 text-center text-sm text-red-300">
          {error}
        </p>
      )}

      <input
        ref={folderRef}
        type="file"
        // @ts-expect-error webkitdirectory is non-standard but widely supported
        webkitdirectory=""
        multiple
        className="hidden"
        onChange={(e) => {
          const list = e.target.files
          if (list && list.length > 0) {
            void openFrom(async () => ({ files: await importFileList(list), handle: null }))
          }
          e.target.value = ''
        }}
      />
      <input
        ref={zipRef}
        type="file"
        accept=".zip,.scriv,application/zip"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (file) {
            void openFrom(async () => ({
              files: await importZip(await file.arrayBuffer()),
              handle: null,
            }))
          }
          e.target.value = ''
        }}
      />
    </div>
  )
}
