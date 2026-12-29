// Build public/blank-template.scriv.zip — a minimal, valid blank Scrivener 3
// project (Draft + one empty "Untitled Document" + Research + Trash), cloned
// from the example_v1 fixture so all Scrivener boilerplate stays valid. The app
// clones this for "New blank project" (the engine can't author RTF from
// nothing — invariant #3). Re-run after changing the template.
import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import JSZip from '../node_modules/jszip/dist/jszip.min.js'

const FX = 'example_v1.scriv'
const DOC = 'D9AAD581-BD33-4B81-A0F9-48341DF57B79'

const minimalBinder = `<Binder>
        <BinderItem UUID="1FA6DF18-D7CB-4C13-BDAE-377B54AABAE8" Type="DraftFolder" Created="2026-07-01 20:20:08 -0400" Modified="2026-07-01 20:20:08 -0400">
            <Title>Draft</Title>
            <MetaData>
                <IncludeInCompile>Yes</IncludeInCompile>
            </MetaData>
            <Children>
                <BinderItem UUID="${DOC}" Type="Text" Created="2026-07-01 20:20:08 -0400" Modified="2026-07-01 20:20:08 -0400">
                    <Title>Untitled Document</Title>
                    <MetaData>
                        <IncludeInCompile>Yes</IncludeInCompile>
                    </MetaData>
                </BinderItem>
            </Children>
        </BinderItem>
        <BinderItem UUID="E5CC23FA-8D39-43B3-A20C-2114DA0FB64E" Type="ResearchFolder" Created="2026-07-01 20:20:08 -0400" Modified="2026-07-01 20:20:08 -0400">
            <Title>Research</Title>
            <MetaData>
                <IncludeInCompile>Yes</IncludeInCompile>
            </MetaData>
        </BinderItem>
        <BinderItem UUID="8E5EF46B-2DFE-4DA3-8710-7D4B91259390" Type="TrashFolder" Created="2026-07-01 20:20:08 -0400" Modified="2026-07-01 20:20:08 -0400">
            <Title>Trash</Title>
            <MetaData>
                <IncludeInCompile>Yes</IncludeInCompile>
            </MetaData>
        </BinderItem>
    </Binder>`

const scrivx = readFileSync(`${FX}/${FX.replace('.scriv', '')}.scrivx`, 'utf8')
  .replace(/<Binder>[\s\S]*<\/Binder>/, minimalBinder)

// Empty the one doc's body but keep the exact RTF header valid.
const rtf = readFileSync(`${FX}/Files/Data/${DOC}/content.rtf`, 'utf8')
const emptyRtf = rtf.replace('This is a test draft of an article.\\', '')
if (emptyRtf.includes('test draft')) throw new Error('body not emptied — check the fixture text')

const zip = new JSZip()
const R = 'Blank.scriv'
zip.file(`${R}/Blank.scrivx`, scrivx)
zip.file(`${R}/Files/version.txt`, readFileSync(`${FX}/Files/version.txt`))
zip.file(`${R}/Files/styles.xml`, readFileSync(`${FX}/Files/styles.xml`))
zip.file(`${R}/Files/Data/${DOC}/content.rtf`, emptyRtf)
const buf = await zip.generateAsync({ type: 'nodebuffer' })
mkdirSync('public', { recursive: true })
writeFileSync('public/blank-template.scriv.zip', buf)
console.log('wrote public/blank-template.scriv.zip', buf.length, 'bytes; empty rtf bytes:', emptyRtf.length)
