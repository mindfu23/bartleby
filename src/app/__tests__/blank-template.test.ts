import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { importZip } from '../zipio'
import { ProjectSession } from '../session'

// Guards the bundled "New blank project" template: it must open cleanly in the
// engine with the expected blank structure, and rename to the destination
// package on export. Rebuild with `node scripts/make-blank-template.mjs`.
describe('blank project template (public/blank-template.scriv.zip)', () => {
  it('opens as a valid, empty Scrivener project', async () => {
    const buf = readFileSync('public/blank-template.scriv.zip')
    const files = await importZip(
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    )
    const s = ProjectSession.open(files)
    expect(s.projectName).toBe('Blank')

    const roots = s.binderTree()
    const draft = roots.find((n) => n.type === 'DraftFolder')
    expect(draft).toBeTruthy()
    expect(draft!.children.map((c) => c.title)).toEqual(['Untitled Document'])
    expect(roots.some((n) => n.type === 'ResearchFolder')).toBe(true)
    expect(roots.some((n) => n.type === 'TrashFolder')).toBe(true)

    // On save-as it must become <Package>.scrivx and drop the template name
    // (invariant #6), so a new project never carries a mismatched binder.
    const out = s.exportFiles('My New Book')
    expect([...out.keys()]).toContain('My New Book.scrivx')
    expect([...out.keys()]).not.toContain('Blank.scrivx')
  })
})
