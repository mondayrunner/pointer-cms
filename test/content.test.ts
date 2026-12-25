import { describe, expect, it } from 'vitest'
import { checkEntry } from '../src/checks.js'
import { parseConfig } from '../src/config.js'
import { create, edit, parse } from '../src/content.js'

describe('files', () => {
  it('keeps comments, order and line style in YAML', () => {
    const text = '# top\nb: 1 # why\na:\n  - x\n  - y\nlong: ' + 'word '.repeat(40).trim() + '\n'
    expect(edit(text, 'yaml', { 'a.1': 'z' })).toBe(text.replace('- y', '- z'))
    expect(edit(text, 'yaml', { b: undefined })).not.toContain('b:')
  })
  it('swaps a JSON value in place', () => {
    const text = '{\n\t"a": { "b": [1, 2] },\n\t"c": "x"\n}'
    expect(edit(text, 'json', { 'a.b.1': 3, c: 'é "q"' })).toBe('{\n\t"a": { "b": [1, 3] },\n\t"c": "é \\"q\\""\n}')
    expect(JSON.parse(edit(text, 'json', { d: { e: 1 } }))).toEqual({ a: { b: [1, 2] }, c: 'x', d: { e: 1 } })
  })
  it('leaves the text alone when only the frontmatter changes, and the other way round', () => {
    const text = '---\ntitle: A\n---\n\n\nOne  \n\n---\n\nTwo\n\n\n'
    expect(edit(text, 'md', { title: 'B' })).toBe(text.replace('A', 'B'))
    expect(edit('---\ntitle:   A\n---\nx\n', 'md', { body: 'y' })).toBe('---\ntitle:   A\n---\n\ny\n')
    expect(edit('Just text\n', 'md', { title: 'New' })).toBe('---\ntitle: New\n---\nJust text\n')
    expect(edit('Just text\n', 'md', { body: 'Other' })).toBe('Other\n')
  })
  it('writes text that looks like something else as text', () => {
    for (const title of ['yes: no', '# x', '2026', 'true', '- a', '---', 'a\n---\nb']) expect(parse(create('md', { title, body: 'b' }), 'md')).toEqual({ title, body: 'b' })
  })
  it('refuses TOML and broken files', () => {
    expect(() => parse('+++\na = 1\n+++\n', 'md')).toThrow(/TOML/)
    expect(() => parse('---\na: [\n---\n', 'md')).toThrow(/YAML/)
    expect(() => parse('[]', 'json')).toThrow(/object at the top/)
    expect(() => edit('{"a":[1]}', 'json', { 'a.5': 1 })).toThrow(/1 items/)
  })
})

describe('settings', () => {
  const col = (c: object) => JSON.stringify({ collections: { a: c } })
  it('says what is wrong, and where', () => {
    expect(() => parseConfig('{')).toThrow(/not valid JSON/)
    expect(() => parseConfig(col({ path: '../x' }))).toThrow(/collections\.a\.path/)
    expect(() => parseConfig(col({}))).toThrow(/either "path"/)
    expect(() => parseConfig(col({ path: 'x', fields: { t: { type: 'select' } } }))).toThrow(/options/)
    expect(() => parseConfig(col({ path: 'x', feilds: {} }))).toThrow(/feilds/)
    expect(() => parseConfig(JSON.stringify({ branch: '--output=x', collections: {} }))).toThrow(/branch/)
  })
})

it('does not let an old problem block a new edit', async () => {
  const config = parseConfig(JSON.stringify({ collections: { a: { path: 'a' } } }))
  const ctx = { config, live: { body: '<script>x</script>' }, exists: async () => true, entryExists: async () => true }
  expect(await checkEntry(config.collections.a!, 'md', { title: 'B', body: '<script>x</script>' }, ctx)).toEqual([])
  expect(await checkEntry(config.collections.a!, 'md', { body: 'See [Name](https://x.nl), [link](/y) and [1]' }, ctx)).toEqual([])
  expect(await checkEntry(config.collections.a!, 'mdx', { body: 'import x from "y"' }, ctx)).toMatchObject([{ level: 'block' }])
})
