import { useEffect, useState } from 'react'
import { rtfPlainText, type BinderNode } from '../app/session'
import { docVersions, type DocVersion } from '../app/backups'
import { useBackHandler } from './useBackHandler'

interface Props {
  /** backup key of the open project */
  project: string
  node: BinderNode
  /** the text in the editor now, to point out identical versions */
  currentText: string
  /** returns an error message, or null when restored */
  onRestore: (version: DocVersion) => Promise<string | null>
  onClose: () => void
}

/** Earlier versions of one document, kept on this device by each Dropbox save. */
export default function HistoryDialog({ project, node, currentText, onRestore, onClose }: Props) {
  const [versions, setVersions] = useState<(DocVersion & { text: string })[] | null>(null)
  const [open, setOpen] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useBackHandler(true, () => (open === null ? onClose() : setOpen(null)))

  useEffect(() => {
    let alive = true
    docVersions(project, node.uuid)
      .then((list) => alive && setVersions(list.map((v) => ({ ...v, text: rtfPlainText(v.content) }))))
      .catch(() => {
        if (!alive) return
        setVersions([])
        setError('Couldn’t read the earlier versions on this device.')
      })
    return () => {
      alive = false
    }
  }, [project, node.uuid])

  const shown = versions?.find((v) => v.id === open)

  const restore = async (v: DocVersion) => {
    setBusy(true)
    const err = await onRestore(v)
    setBusy(false)
    if (err) setError(err)
    else onClose()
  }

  return (
    <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-xl border border-edge bg-canvas p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-medium text-ink">
          Earlier versions of <span className="text-accent">{node.title || '(untitled)'}</span>
        </h3>
        <p className="mt-1 text-xs text-ink-soft">
          Kept on this device each time you save over the original in Dropbox.
        </p>

        {shown ? (
          <>
            <p className="mt-3 text-sm text-ink-soft">{describe(shown)}</p>
            <pre className="mt-2 min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap rounded border border-edge bg-surface p-3 font-serif text-sm text-ink">
              {shown.text || '(empty)'}
            </pre>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button
                disabled={busy}
                onClick={() => restore(shown)}
                className="rounded bg-accent px-4 py-2 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-40"
              >
                Restore this version
              </button>
              <button
                onClick={() => setOpen(null)}
                className="rounded px-3 py-2 text-sm text-ink-soft hover:bg-surface"
              >
                Back to list
              </button>
            </div>
            <p className="mt-2 text-xs text-ink-faint">
              This replaces the text here only. Dropbox changes when you next save, and the current
              text is kept in this list.
            </p>
          </>
        ) : (
          <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
            {versions === null && <p className="text-sm text-ink-faint">Loading…</p>}
            {versions?.length === 0 && !error && (
              <p className="text-sm text-ink-faint">
                No earlier versions yet. One is added each time you change this document and save it
                in place to Dropbox.
              </p>
            )}
            {versions?.map((v) => (
              <button
                key={v.id}
                onClick={() => setOpen(v.id)}
                className="block w-full rounded px-3 py-2 text-left hover:bg-surface"
              >
                <span className="block text-sm text-ink">
                  {describe(v)}
                  {v.text === currentText && <span className="text-ink-faint"> · same text as now</span>}
                </span>
                <span className="block truncate text-xs text-ink-soft">
                  {wordCount(v.text)} · {v.text.trim().slice(0, 80) || '(empty)'}
                </span>
              </button>
            ))}
          </div>
        )}

        {error && <p className="mt-3 text-sm text-red-400">{error}</p>}
        <button
          onClick={onClose}
          className="mt-4 self-end rounded px-3 py-1.5 text-sm text-ink-soft hover:bg-surface"
        >
          Close
        </button>
      </div>
    </div>
  )
}

const wordCount = (s: string) => {
  const n = s.split(/\s+/).filter(Boolean).length
  return `${n} ${n === 1 ? 'word' : 'words'}`
}

const describe = (v: DocVersion) => {
  const when = new Date(v.replacedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  return `${v.reason === 'restore' ? 'Before restoring' : 'Before the save'} on ${when}`
}
