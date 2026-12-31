import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  browseFolder,
  contentHash,
  fullBackupDir,
  hashesEqual,
  previousVersions,
  refreshFullBackup,
  projectHashes,
  saveProjectCopy,
  saveProjectInPlace,
} from '../dropboxio'

const enc = (s: string) => new TextEncoder().encode(s)
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest()
/** Independent implementation of Dropbox's published content_hash algorithm. */
const dbxHash = (b: Uint8Array) => {
  const parts: Buffer[] = []
  for (let i = 0; i < b.length; i += 4194304) parts.push(sha(b.subarray(i, i + 4194304)))
  return sha(Buffer.concat(parts)).toString('hex')
}

/** In-memory Dropbox holding files by path. */
class FakeDropbox {
  files = new Map<string, Uint8Array>()
  uploads: string[] = []
  calls: string[] = []
  full = false
  failUpload: (n: number) => 'network' | number | null = () => null
  private attempts = 0
  fetch = async (url: string, init: any) => {
    const ep = url.replace(/^.*\/2/, '')
    this.calls.push(ep)
    const ok = (json: unknown) => new Response(JSON.stringify(json))
    if (ep === '/files/upload') {
      const fail = this.failUpload(++this.attempts)
      if (fail === 'network') throw new TypeError('Failed to fetch')
      if (fail) return new Response('busy', { status: fail })
      const { path } = JSON.parse(init.headers['Dropbox-API-Arg'])
      this.files.set(path, init.body)
      this.uploads.push(path)
      return ok({})
    }
    if (ep === '/files/download') {
      const { path } = JSON.parse(init.headers['Dropbox-API-Arg'])
      return new Response(this.files.get(path) as BodyInit)
    }
    const body = JSON.parse(init.body)
    if (ep === '/files/list_folder' && !body.recursive) {
      const kids = [...this.files.keys()].filter((p) => p.startsWith(`${body.path}/`))
      if (!kids.length) return new Response('path/not_found/', { status: 409 })
      const names = new Set(kids.map((p) => p.slice(body.path.length + 1).split('/')[0]))
      return ok({ has_more: false, entries: [...names].map((name) => ({ '.tag': 'folder', name })) })
    }
    if (ep === '/files/list_folder') {
      const hits = [...this.files].filter(([p]) => p.startsWith(`${body.path}/`))
      if (!hits.length) return new Response('path/not_found/', { status: 409 })
      return ok({
        has_more: false,
        entries: hits.map(([p, b]) => ({
          '.tag': 'file', path_display: p, path_lower: p.toLowerCase(), content_hash: dbxHash(b),
        })),
      })
    }
    if (ep === '/files/copy_v2') {
      if (this.full) return new Response('to/insufficient_space', { status: 409 })
      for (const [p, b] of [...this.files])
        if (p.startsWith(`${body.from_path}/`)) this.files.set(p.replace(body.from_path, body.to_path), b)
      return ok({})
    }
    if (ep === '/files/delete_v2') {
      const gone = body.path.toLowerCase()
      for (const p of [...this.files.keys()])
        if (p.toLowerCase() === gone || p.toLowerCase().startsWith(`${gone}/`)) this.files.delete(p)
      return ok({})
    }
    throw new Error(`unexpected ${ep}`)
  }
}

const SRC = '/e/Novel.scriv'
let dbx: FakeDropbox
let out: Map<string, Uint8Array>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  dbx = new FakeDropbox()
  for (let i = 0; i < 50; i++) dbx.files.set(`${SRC}/Files/Data/D${i}/content.rtf`, enc(`doc ${i}`))
  dbx.files.set(`${SRC}/Novel.scrivx`, enc('binder'))
  dbx.files.set(`${SRC}/Files/Data/docs.checksum`, enc('sums'))
  dbx.files.set(`${SRC}/Files/search.indexes`, enc('cache'))
  vi.stubGlobal('fetch', dbx.fetch)
  // The export: one edited document, refreshed binder + checksums, cache stripped.
  out = new Map([...dbx.files].map(([p, b]) => [p.slice(SRC.length + 1), b]))
  out.delete('Files/search.indexes')
  out.set('Files/Data/D7/content.rtf', enc('doc 7 edited'))
  out.set('Novel.scrivx', enc('binder v2'))
  out.set('Files/Data/docs.checksum', enc('sums v2'))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
/** Run past retry back-off without really waiting. */
const settle = async <T,>(p: Promise<T>): Promise<T> => {
  let done = false
  void p.then(() => (done = true), () => (done = true))
  while (!done) {
    await vi.advanceTimersByTimeAsync(1000)
    await new Promise((r) => setImmediate(r))
  }
  return p
}
const under = (root: string) =>
  new Map([...dbx.files].filter(([p]) => p.startsWith(`${root}/`)).map(([p, b]) => [p.slice(root.length + 1), b]))

describe('contentHash', () => {
  it('matches the Dropbox algorithm across block boundaries', async () => {
    for (const n of [0, 5, 4194304, 4194305, 9000000]) {
      const b = new Uint8Array(n).map((_, i) => i % 251)
      expect(await contentHash(b)).toBe(dbxHash(b))
    }
  })
})

describe('saving to Dropbox', () => {
  it('uploads only changed files, checksum last, and ends identical to the export', async () => {
    await settle(saveProjectInPlace('t', SRC, out))
    expect(dbx.uploads.map((p) => p.slice(SRC.length + 1))).toEqual([
      'Files/Data/D7/content.rtf', 'Novel.scrivx', 'Files/Data/docs.checksum',
    ])
    expect(under(SRC)).toEqual(out)
  })

  it('retries a dropped connection and a rate limit', async () => {
    dbx.failUpload = (n) => (n === 1 ? 'network' : n === 2 ? 429 : null)
    await settle(saveProjectInPlace('t', SRC, out))
    expect(under(SRC)).toEqual(out)
  })

  it('a save that dies part-way leaves the conflict base matching the server', async () => {
    const base = await projectHashes('t', SRC)
    const onWrote = (p: string, h: string | null) => void (h ? base.set(p, h) : base.delete(p))
    dbx.failUpload = (n) => (n > 1 ? 'network' : null)
    await expect(settle(saveProjectInPlace('t', SRC, out, { onWrote }))).rejects.toThrow(/no connection/)
    expect(dbx.uploads).toHaveLength(1)
    expect(hashesEqual(base, await projectHashes('t', SRC))).toBe(true)
    dbx.failUpload = () => null
    await settle(saveProjectInPlace('t', SRC, out, { onWrote }))
    expect(dbx.uploads).toHaveLength(3) // resumed: the first file was not re-sent
    expect(hashesEqual(base, await projectHashes('t', SRC))).toBe(true)
  })

  it('a new copy is duplicated server-side, has one binder, and leaves the original alone', async () => {
    const before = under(SRC)
    const copy = new Map(out)
    copy.delete('Novel.scrivx')
    copy.set('Novel-bartleby.scrivx', enc('binder v2'))
    await settle(saveProjectCopy('t', SRC, '/e/Novel-bartleby.scriv', copy))
    expect(dbx.uploads).toHaveLength(3)
    expect(under('/e/Novel-bartleby.scriv')).toEqual(copy)
    expect(under(SRC)).toEqual(before)
  })

  it('updating an existing copy never deletes documents added there', async () => {
    const dest = '/e/Novel-bartleby.scriv'
    dbx.files.set(`${dest}/Files/Data/THEIRS/content.rtf`, enc('added in Scrivener'))
    await settle(saveProjectCopy('t', SRC, dest, out))
    expect(dbx.files.has(`${dest}/Files/Data/THEIRS/content.rtf`)).toBe(true)
    expect(dbx.calls).not.toContain('/files/copy_v2')
  })

  it('announces exactly what it will replace, before touching anything', async () => {
    const before = under(SRC)
    let seen: string[] = []
    const beforeWrite = async (rels: string[]) => {
      seen = rels
      expect(under(SRC)).toEqual(before)
    }
    await settle(saveProjectInPlace('t', SRC, out, { beforeWrite }))
    expect(seen.map((r) => r.toLowerCase()).sort()).toEqual([
      'files/data/d7/content.rtf', 'files/data/docs.checksum', 'files/search.indexes', 'novel.scrivx',
    ])
  })

  it('overwrites nothing if the backup fails', async () => {
    const before = under(SRC)
    const beforeWrite = async () => { throw new Error('no room') }
    await expect(settle(saveProjectInPlace('t', SRC, out, { beforeWrite }))).rejects.toThrow('no room')
    expect(under(SRC)).toEqual(before)
  })
})

describe('previousVersions', () => {
  const rels = ['Files/Data/D7/content.rtf', 'Files/Data/NEW/content.rtf']
  it('uses the in-memory copy when it matches the server, and downloads when it does not', async () => {
    const server = await projectHashes('t', SRC)
    const want = new Map<string, Uint8Array | null>([[rels[0], enc('doc 7')], [rels[1], null]])
    dbx.calls = []
    expect(await previousVersions('t', SRC, rels, server, new Map([[rels[0], enc('doc 7')]]))).toEqual(want)
    expect(dbx.calls).toEqual([])
    expect(await previousVersions('t', SRC, rels, server, new Map([[rels[0], enc('stale')]]))).toEqual(want)
    expect(dbx.calls).toEqual(['/files/download'])
  })
  it('stops if the file changes on the server mid-save', async () => {
    const server = await projectHashes('t', SRC)
    dbx.files.set(`${SRC}/${rels[0]}`, enc('someone else'))
    await expect(previousVersions('t', SRC, rels, server, new Map())).rejects.toThrow(/save again/)
  })
})

describe('refreshFullBackup', () => {
  const dir = fullBackupDir(SRC)
  const day = (n: number) => new Date(2026, 11, n, 12)
  const dates = () =>
    [...new Set([...dbx.files.keys()].filter((p) => p.startsWith(dir)).map((p) => p.slice(dir.length + 1).split('/')[0]))]

  it('keeps one dated copy that opens under its own name, refreshed weekly', async () => {
    expect(dir).toBe('/Apps/Bartleby/Backups/e/Novel')
    expect(await refreshFullBackup('t', SRC, day(1))).toBe(true)
    expect(under(`${dir}/2026-12-01/Novel.scriv`)).toEqual(under(SRC))
    await refreshFullBackup('t', SRC, day(5))
    expect(dates()).toEqual(['2026-12-01'])
    dbx.files.set(`${dir}/keep me/x.txt`, enc('user file'))
    await refreshFullBackup('t', SRC, day(20))
    expect(dates().sort()).toEqual(['2026-12-20', 'keep me'])
  })

  it('keeps the old copy, and does not throw, when Dropbox is full', async () => {
    await refreshFullBackup('t', SRC, day(1))
    dbx.full = true
    expect(await refreshFullBackup('t', SRC, day(20))).toBe(false)
    expect(dates()).toEqual(['2026-12-01'])
  })

  it('does not repeat the copy after a network error', async () => {
    let copies = 0
    vi.stubGlobal('fetch', async (url: string, init: any) => {
      if (!url.includes('copy_v2')) return dbx.fetch(url, init)
      copies++
      throw new TypeError('Failed to fetch')
    })
    await expect(settle(refreshFullBackup('t', SRC, day(1)))).rejects.toThrow()
    expect(copies).toBe(1)
  })
})

it('browseFolder makes one request and separates folders from projects', async () => {
  let n = 0
  vi.stubGlobal('fetch', async () => {
    n++
    return new Response(JSON.stringify({ has_more: false, entries: [
      { '.tag': 'folder', name: 'B.scriv', path_display: '/B.scriv' },
      { '.tag': 'folder', name: 'sub', path_display: '/sub' },
      { '.tag': 'file', name: 'x.txt', path_display: '/x.txt' },
    ] }))
  })
  const r = await browseFolder('t', '')
  expect([n, r.folders.map((f) => f.name), r.projects.map((p) => p.name)]).toEqual([1, ['sub'], ['B.scriv']])
})
