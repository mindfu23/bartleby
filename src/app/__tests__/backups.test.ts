import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { addBackup, docVersions, filesToBackUp } from '../backups'
import { importZip } from '../zipio'
import { ProjectSession, rtfPlainText } from '../session'

const enc = (s: string) => new TextEncoder().encode(s)
const C = 'Files/Data/A/content.rtf'
const save = (project: string, n: number, keep?: number) =>
  addBackup({ project, replacedAt: n, reason: 'save', files: new Map([[C, enc(`v${n}`)]]) }, keep)

describe('small backups', () => {
  it('lists newest first and prunes the oldest, per project', async () => {
    await save('/other', 1, 3)
    for (let n = 1; n <= 5; n++) await save('/p', n, 3)
    expect((await docVersions('/p', 'A')).map((v) => v.replacedAt)).toEqual([5, 4, 3])
    expect(await docVersions('/other', 'A')).toHaveLength(1)
    expect(await docVersions('/p', 'B')).toEqual([])
  })

  it('does not offer a version from before the document existed', async () => {
    await addBackup({ project: '/new', replacedAt: 1, reason: 'save', files: new Map([[C, null]]) })
    expect(await docVersions('/new', 'A')).toEqual([])
  })

  it('skips regenerated caches and keeps text and comments together', () => {
    expect(
      filesToBackUp([C, 'N.scrivx', 'files/search.indexes', 'Files/binder.backup', 'Files/Data/docs.checksum']),
    ).toEqual([C, 'Files/Data/A/content.comments', 'N.scrivx'])
  })
})

describe('restoring a document', () => {
  const open = async () => {
    const buf = readFileSync('public/blank-template.scriv.zip')
    const s = ProjectSession.open(await importZip(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) as ArrayBuffer))
    const uuid = s.binderTree().flatMap((r) => r.children)[0].uuid
    s.applyEdit(uuid, 'first version')
    return { s, uuid, path: `Files/Data/${uuid}/content.rtf` }
  }

  it('brings back text and comments exactly, and marks the project unsaved', async () => {
    const { s, uuid, path } = await open()
    s.addComment(uuid, 0, 5, 'a note')
    s.markSaved()
    const old = s.docFiles(uuid)
    const [content, comments] = [...old.values()]
    s.deleteComment(uuid, s.getComments(uuid)[0].id)
    s.applyEdit(uuid, 'second version')
    s.markSaved()

    s.restoreDoc(uuid, content!, comments)
    expect(s.readDoc(uuid)).toBe('first version')
    expect(rtfPlainText(content!)).toBe('first version')
    expect(s.getComments(uuid).map((c) => c.text)).toEqual(['a note'])
    expect(s.isDirty(uuid)).toBe(true)
    expect(s.exportFiles().get(path)).toEqual(content)
  })

  it('refuses a document that is gone, changing nothing', async () => {
    const { s, path } = await open()
    const before = s.exportFiles().get(path)
    expect(() => s.restoreDoc('NOPE', enc('{\\rtf1 x}'), null)).toThrow()
    expect(s.exportFiles().get(path)).toEqual(before)
  })
})
