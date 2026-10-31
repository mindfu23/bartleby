import { useState } from 'react'
import type { BinderNode } from '../app/session'
import { isFolderType } from './BinderTree'
import { useBackHandler } from './useBackHandler'

interface Props {
  roots: BinderNode[]
  defaultParent: string | null
  onAdd: (parentUuid: string | null, title: string) => string | null
  onClose: () => void
}

function folderOptions(
  nodes: BinderNode[],
  depth = 0,
): { uuid: string; label: string }[] {
  const out: { uuid: string; label: string }[] = []
  for (const n of nodes) {
    if (isFolderType(n.type)) {
      out.push({ uuid: n.uuid, label: `${' '.repeat(depth * 3)}${n.title || '(untitled)'}` })
      out.push(...folderOptions(n.children, depth + 1))
    }
  }
  return out
}

export default function AddDocumentDialog({ roots, defaultParent, onAdd, onClose }: Props) {
  const [title, setTitle] = useState('')
  const [parent, setParent] = useState<string>(defaultParent ?? '')
  const [error, setError] = useState<string | null>(null)
  useBackHandler(true, onClose)
  const folders = folderOptions(roots)

  const submit = () => {
    if (!title.trim()) {
      setError('Give the document a title.')
      return
    }
    const err = onAdd(parent || null, title.trim())
    if (err) setError(err)
    else onClose()
  }

  return (
    <div
      className="fixed inset-0 z-20 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-xl border border-edge bg-canvas p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-medium text-ink">Add document</h3>
        <label className="mt-4 block text-sm text-ink-soft">
          Title
          <input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && submit()}
            className="mt-1 w-full rounded border border-edge bg-surface px-3 py-2 text-ink outline-none focus:border-accent"
            placeholder="New scene"
          />
        </label>
        <label className="mt-3 block text-sm text-ink-soft">
          Location
          <select
            value={parent}
            onChange={(e) => setParent(e.target.value)}
            className="mt-1 w-full rounded border border-edge bg-surface px-3 py-2 text-ink outline-none focus:border-accent"
          >
            <option value="">Binder root</option>
            {folders.map((f) => (
              <option key={f.uuid} value={f.uuid}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
        {error && <p className="mt-3 text-sm text-red-400">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button
            onClick={onClose}
            className="rounded px-4 py-2 text-sm text-ink-soft hover:bg-surface"
          >
            Cancel
          </button>
          <button
            onClick={submit}
            className="rounded bg-accent px-4 py-2 text-sm font-medium text-on-accent hover:bg-accent-hover"
          >
            Add document
          </button>
        </div>
      </div>
    </div>
  )
}
