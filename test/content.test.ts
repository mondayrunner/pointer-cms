import { describe, expect, it } from 'vitest'
import { checkEntry } from '../src/checks.js'
import { parseConfig } from '../src/config.js'
import { newCode } from '../src/code.js'
import { create, edit, parse } from '../src/content.js'
import { differences, words } from '../worker/diff.js'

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
    expect(() => parseConfig(col({ path: 'x', fields: { g: { type: 'object', fields: {} } } }))).toThrow(/only a list has "fields"/)
    expect(() => parseConfig(col({ path: 'x', fields: { l: { type: 'list', fields: { s: { type: 'select' } } } } }))).toThrow(/collections\.a\.fields\.l\.fields\.s: a select needs/)
    expect(() => parseConfig(JSON.stringify({ branch: '--output=x', collections: {} }))).toThrow(/branch/)
  })
})

it('checks the fields of every item in a list, also a list in a list', async () => {
  const config = parseConfig(
    JSON.stringify({ collections: { people: { path: 'p' }, a: { file: 'a.json', fields: { menu: { type: 'list', fields: { name: { required: true, max: 5 }, by: { type: 'reference', collection: 'people' }, sizes: { type: 'list', fields: { price: { type: 'number', required: true } } } } } } } } }),
  )
  const menu = [{ name: 'Rye', by: 'sam', sizes: [{ price: 4 }] }, { name: '', sizes: [{ price: 'four' }, {}] }, { name: 'Sourdough', by: 'nobody' }, 'Bun']
  const found = await checkEntry(config.collections.a!, 'json', { menu }, { config, live: { menu }, exists: async () => true, entryExists: async (_c, slug) => slug === 'sam' })
  expect(found.map((f) => `${f.level} ${f.field} ${f.message}`)).toEqual([
    'block menu.1.name is required and still empty',
    'block menu.1.sizes.0.price must be a number, not a string',
    'block menu.1.sizes.1.price is required and still empty',
    'warning menu.2.name has 9 characters, the advice is at most 5',
    'block menu.2.by points to "nobody", which does not exist in people',
    'block menu.3 must be a group of fields, not a string',
  ])
})

it('does not let an old problem block a new edit', async () => {
  const config = parseConfig(JSON.stringify({ collections: { a: { path: 'a' } } }))
  const ctx = { config, live: { body: '<script>x</script>' }, exists: async () => true, entryExists: async () => true }
  expect(await checkEntry(config.collections.a!, 'md', { title: 'B', body: '<script>x</script>' }, ctx)).toEqual([])
  expect(await checkEntry(config.collections.a!, 'md', { body: 'See [Name](https://x.nl), [link](/y) and [1]' }, ctx)).toEqual([])
  expect(await checkEntry(config.collections.a!, 'mdx', { body: 'import x from "y"' }, ctx)).toMatchObject([{ level: 'block' }])
})

describe('code in content', () => {
  const md = (body: string, before?: string) => newCode('md', before === undefined ? null : { body: before }, { body }).length > 0
  const mdx = (body: string, before?: string) => newCode('mdx', before === undefined ? null : { body: before }, { body }).length > 0

  it.each([
    '<script>x</script>', '<SCRIPT src=x>', '<svg/onload=alert(1)>', '<img src="x"onerror="alert(1)">', '<a title=">" onclick=x()>', '<img\nonerror\n=x>',
    '<a href="javascript:x">', '<a href="javascript&#58;x">', '<a href="java&Tab;script&colon;x">', '<a href=" &#x6a;avascript:x">', '[a](javascript:x)', '[a](javascript\\:x)', '[a](<java\nscript:x>)', '[a]: javascript:x',
    '<iframe src=x>', '<base href=x>', '<meta http-equiv=refresh>', 'javascript:x',
  ])('finds %s', (body) => expect(md(body)).toBe(true))

  it.each(['A < b and c > d', 'In JavaScript: a list', 'Use <strong>bold</strong> on Monday', 'a { b }', '<img src="/a.png" alt="On time">', 'Online = always'])('leaves %s alone', (body) => expect(md(body)).toBe(false))

  it('finds what MDX would run, also when it hides in code that was there', () => {
    for (const body of ['{process.env.X}', 'Hi {f()}', '```\n{x}', '<A b={1} />', '\\\\{x}', 'import x from "y"', 'a\n\nexport const a = 1', '{', 'a }']) expect(mdx(body)).toBe(true)
    expect(mdx('A \\{ brace \\} and <Note>text</Note>')).toBe(false)
    const old = 'import A from "a"\n\nHi {name}, see <A b={1} />.\n\n{"}" + "x"}'
    expect(mdx(old.replace('Hi', 'Hello'), old)).toBe(false)
    expect(mdx(old.replace('{name}', '{evil()}'), old)).toBe(true)
    expect(mdx(old.replace('"x"', 'evil()'), old)).toBe(true)
    expect(mdx(old + ' {name}', old)).toBe(true)
    expect(mdx('export const a = [\n  evil()\n]', 'export const a = [\n  1\n]')).toBe(true)
  })

  it('looks in every field and in the names', () => {
    expect(newCode('json', null, { a: [{ b: '<script>' }] })).toMatchObject([{ field: 'a.0.b' }])
    expect(newCode('json', null, { '<script>': 1 })).toHaveLength(1)
  })
})

describe('what the approval screen shows', () => {
  it('names the smallest field that changed', () => {
    expect(differences('menu', [{ name: 'Rye', price: 4 }, { name: 'Bun' }], [{ name: 'Rye', price: 5 }])).toEqual([
      { field: 'menu.0.price', before: '4', after: '5' },
      { field: 'menu.1', before: '{\n  "name": "Bun"\n}', after: null },
    ])
  })
  it('loses no word, also in a very long text', () => {
    const long = Array.from({ length: 900 }, (_, i) => `w${i}`).join(' ')
    for (const [before, after] of [['We open at eight.\n\nBring a bag.', 'We open at nine.\n\nBring a big bag.'], ['', 'New'], ['Old', ''], ['a a b', 'a b b'], [long, long.split(' ').reverse().join(' ')]] as const) {
      const pieces = words(before, after)
      expect(pieces.filter((p) => p.kind !== 'in').map((p) => p.text).join('')).toBe(before)
      expect(pieces.filter((p) => p.kind !== 'out').map((p) => p.text).join('')).toBe(after)
    }
  })
})
