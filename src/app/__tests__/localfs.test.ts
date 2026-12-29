import { describe, it, expect, beforeEach, vi } from 'vitest'

// In-memory fake of @capacitor/filesystem (Directory.Data only). Files are
// stored by normalized path → base64, matching how the real plugin moves bytes.
const store = new Map<string, string>()
const norm = (p: string) => p.replace(/^\/+|\/+$/g, '')

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Filesystem: {
    writeFile: async ({ path, data }: { path: string; data: string }) => {
      store.set(norm(path), data)
    },
    readFile: async ({ path }: { path: string }) => {
      const d = store.get(norm(path))
      if (d === undefined) throw new Error('not found')
      return { data: d }
    },
    readdir: async ({ path }: { path: string }) => {
      const base = norm(path)
      const children = new Map<string, boolean>()
      let found = false
      for (const key of store.keys()) {
        if (base !== '' && key === base) found = true
        if (base === '' || key.startsWith(base + '/')) {
          found = true
          const rest = base === '' ? key : key.slice(base.length + 1)
          const seg = rest.split('/')[0]
          if (seg) children.set(seg, rest.includes('/'))
        }
      }
      if (!found) throw new Error('directory not found')
      return {
        files: [...children].map(([name, isDir]) => ({
          name,
          type: isDir ? 'directory' : 'file',
        })),
      }
    },
    stat: async ({ path }: { path: string }) => {
      const base = norm(path)
      for (const key of store.keys()) {
        if (key === base || key.startsWith(base + '/')) return { type: 'directory' }
      }
      throw new Error('not found')
    },
    deleteFile: async ({ path }: { path: string }) => {
      store.delete(norm(path))
    },
    rmdir: async ({ path }: { path: string }) => {
      const base = norm(path)
      for (const k of [...store.keys()]) if (k === base || k.startsWith(base + '/')) store.delete(k)
    },
    copy: async ({ from, to }: { from: string; to: string }) => {
      const f = norm(from)
      const t = norm(to)
      for (const [k, v] of [...store.entries()]) {
        if (k === f || k.startsWith(f + '/')) store.set(t + k.slice(f.length), v)
      }
    },
  },
}))
vi.mock('../storage', () => ({ isNative: () => true }))

import * as localfs from '../localfs'

const bytes = (s: string) => new TextEncoder().encode(s)
const text = (u?: Uint8Array) => (u ? new TextDecoder().decode(u) : undefined)

describe('localfs', () => {
  beforeEach(() => store.clear())

  it('round-trips a project: saveProjectFull → readProject', async () => {
    const files = new Map<string, Uint8Array>([
      ['My Book.scrivx', bytes('<binder/>')],
      ['Files/Data/abc/content.rtf', bytes('{\\rtf1 hello}')],
    ])
    await localfs.saveProjectFull('My Book', files)

    expect(await localfs.listProjects()).toEqual(['My Book'])
    expect(await localfs.projectExists('My Book')).toBe(true)

    const back = await localfs.readProject('My Book')
    // keys come back root-prefixed with "<Name>.scriv/"
    expect(text(back.get('My Book.scriv/My Book.scrivx'))).toBe('<binder/>')
    expect(text(back.get('My Book.scriv/Files/Data/abc/content.rtf'))).toBe('{\\rtf1 hello}')
  })

  it('saveProjectFull removes files no longer present (no orphans)', async () => {
    await localfs.saveProjectFull(
      'P',
      new Map([
        ['P.scrivx', bytes('a')],
        ['Files/Data/x/content.rtf', bytes('x')],
        ['Files/search.indexes', bytes('stale')],
      ]),
    )
    // Re-save without the stale index and with the doc changed.
    await localfs.saveProjectFull(
      'P',
      new Map([
        ['P.scrivx', bytes('a2')],
        ['Files/Data/x/content.rtf', bytes('x2')],
      ]),
    )
    const back = await localfs.readProject('P')
    expect(text(back.get('P.scriv/P.scrivx'))).toBe('a2')
    expect(text(back.get('P.scriv/Files/Data/x/content.rtf'))).toBe('x2')
    expect(back.has('P.scriv/Files/search.indexes')).toBe(false) // orphan removed
  })

  it('saveProjectDelta writes and deletes by root-relative path', async () => {
    await localfs.saveProjectFull(
      'D',
      new Map([
        ['D.scrivx', bytes('b1')],
        ['Files/Data/u/content.rtf', bytes('old')],
        ['Files/Data/u/content.comments', bytes('cmt')],
      ]),
    )
    await localfs.saveProjectDelta(
      'D',
      new Map([
        ['D.scrivx', bytes('b2')],
        ['Files/Data/u/content.rtf', bytes('new')],
      ]),
      ['Files/Data/u/content.comments'],
    )
    const back = await localfs.readProject('D')
    expect(text(back.get('D.scriv/D.scrivx'))).toBe('b2')
    expect(text(back.get('D.scriv/Files/Data/u/content.rtf'))).toBe('new')
    expect(back.has('D.scriv/Files/Data/u/content.comments')).toBe(false)
  })

  it('uniqueProjectName avoids collisions', async () => {
    await localfs.saveProjectFull('Draft', new Map([['Draft.scrivx', bytes('x')]]))
    expect(await localfs.uniqueProjectName('Draft')).toBe('Draft 2')
    expect(await localfs.uniqueProjectName('Fresh')).toBe('Fresh')
  })

  it('backupProject deep-copies the project into .backups', async () => {
    await localfs.saveProjectFull(
      'B',
      new Map([
        ['B.scrivx', bytes('x')],
        ['Files/Data/d/content.rtf', bytes('body')],
      ]),
    )
    const dest = await localfs.backupProject('B')
    expect(dest).toMatch(/^projects\/\.backups\/B-/)
    const copied = [...store.keys()].filter((k) => k.includes('/.backups/B-'))
    expect(copied.some((k) => k.endsWith('B.scrivx'))).toBe(true)
    expect(copied.some((k) => k.endsWith('content.rtf'))).toBe(true)
  })

  it('deleteProject removes it from the library', async () => {
    await localfs.saveProjectFull('Gone', new Map([['Gone.scrivx', bytes('x')]]))
    await localfs.deleteProject('Gone')
    expect(await localfs.listProjects()).toEqual([])
  })
})
