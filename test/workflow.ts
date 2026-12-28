// The whole workflow, on both sources: the repository on disk and the GitHub API. Same steps, same outcome.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Cms } from '../src/cms.js'
import { GitSource } from '../src/source/git.js'
import { GitHubSource } from '../src/source/github.js'
import { FakeGitHub } from './fake-github.js'
import { CONFIG, FILES, Repo } from './repo.js'

afterEach(() => vi.unstubAllGlobals())

export const setups = {
  git: (config?: object, files?: Record<string, string>) => {
    const repo = new Repo(config, files)
    return { repo, cms: new Cms(new GitSource(repo.dir)), github: null }
  },
  github: (config?: object, files?: Record<string, string>) => {
    const repo = new Repo(config, files)
    const github = new FakeGitHub(repo)
    vi.stubGlobal('fetch', (input: string, init: RequestInit) => github.fetch(new Request(input, init)))
    return { repo, github, cms: new Cms(new GitHubSource('acme/bakery', 'good')) }
  },
}

export const workflow = (kind: 'git' | 'github') => describe(`with ${kind}`, () => {
  const setup = setups[kind]

  it('says what the site has', async () => {
    const { cms } = setup()
    const info = await cms.info()
    expect(info.site).toBe('Harbour Bakery')
    expect(info.you).toMatchObject({ can_edit: true, can_publish: true })
    expect(info.collections.map((c) => c.name)).toEqual(['posts', 'people', 'home'])
    expect(await cms.list('posts')).toMatchObject([{ slug: 'bread', title: 'Bread' }, { slug: 'hello', title: 'Hello', address: '/news/hello' }])
    expect(await cms.list('posts', { search: 'SPELT' })).toHaveLength(1)
  })

  it('changes a draft, previews it, publishes it as one commit, and leaves the rest of the file alone', async () => {
    const { cms, repo } = setup()
    const before = repo.count()
    await cms.updateEntry('winter', 'posts', 'hello', { title: 'Winter hours' }, 'the season')
    await cms.editText('winter', 'posts', 'hello', 'body', 'at eight', 'at nine')
    await cms.updateEntry('winter', 'home', 'home', { 'hero.items.1.text': 'three' })
    expect(repo.count()).toBe(before)
    expect((await cms.get('posts', 'hello')).fields.title).toBe('Hello')
    expect((await cms.get('posts', 'hello', 'winter')).fields.body).toBe('We open at nine.\n\nBring a bag.')

    const review = await cms.review('winter')
    expect(review.preview).toEqual(['https://pointer-winter.bakery.pages.dev/', 'https://pointer-winter.bakery.pages.dev/news/hello'])
    expect(review.before_publishing).toEqual({ blocks: [], warnings: [] })
    expect(review.history).toHaveLength(3)

    const done = await cms.publish('winter', 'Winter opening hours')
    expect(done.pages).toEqual(['https://bakery.example/', 'https://bakery.example/news/hello'])
    expect(repo.count()).toBe(before + 1)
    expect(repo.show('content/posts/hello.md')).toBe('---\n# keep this comment\ntitle: Winter hours\ndate: 2026-12-01\nauthor: sam\n---\n\nWe open at nine.\n\nBring a bag.\n')
    expect(repo.git('diff', '--shortstat', 'main~1', 'main', '--', 'content/home.json')).toContain('1 insertion(+), 1 deletion(-)')
    expect(await cms.drafts()).toEqual([])
    expect((await cms.versions())[0]).toMatchObject({ what: 'Winter opening hours', live: true })
  })

  it('makes, checks and deletes entries', async () => {
    const { cms, repo } = setup()
    await cms.createEntry('new', 'posts', 'cake', { title: 'Cake [PLACEHOLDER: which]', author: 'nobody', body: 'Soon.' })
    const { blocks } = (await cms.review('new')).before_publishing
    expect(blocks.join('\n')).toMatch(/"date" is required/)
    expect(blocks.join('\n')).toMatch(/placeholder/)
    expect(blocks.join('\n')).toMatch(/"nobody", which does not exist/)
    await expect(cms.publish('new')).rejects.toThrow(/Not published/)
    await cms.updateEntry('new', 'posts', 'cake', { title: 'Cake', date: '2026-12-24', author: null })
    await cms.deleteEntry('new', 'posts', 'bread')
    await cms.publish('new')
    expect(repo.git('ls-tree', '--name-only', 'main', 'content/posts/').split('\n')).toEqual(['content/posts/cake.md', 'content/posts/hello.md'])
    expect(repo.show('content/posts/cake.md')).toBe('---\ntitle: Cake\ndate: 2026-12-24\n---\n\nSoon.\n')
  })

  it('refuses what the settings do not allow', async () => {
    const { cms } = setup()
    await expect(cms.updateEntry('x', 'home', 'home', { price: 1 })).rejects.toThrow(/locked/)
    await expect(cms.updateEntry('x', 'posts', 'hello', { date: 'tomorrow' })).rejects.toThrow(/date like/)
    await expect(cms.updateEntry('x', 'posts', 'hello', { colour: 'red' })).rejects.toThrow(/no field "colour"/)
    await expect(cms.updateEntry('x', 'posts', '../../src/app', { title: 'x' })).rejects.toThrow(/does not exist/)
    await expect(cms.createEntry('x', 'posts', '../evil', { title: 'x' })).rejects.toThrow(/address/)
    await expect(cms.createEntry('x', 'people', 'kim', { name: 'Kim' })).rejects.toThrow(/switched off/)
    await expect(cms.updateEntry('X Y', 'posts', 'hello', { title: 'x' })).rejects.toThrow(/draft name/)
    await expect(cms.updateEntry('x', 'constructor', 'hello', { title: 'x' })).rejects.toThrow(/no collection/)
    await expect(cms.updateEntry('x', 'home', 'home', { 'hero.__proto__.a': 1 })).rejects.toThrow(/valid field path/)
    await expect(cms.editText('x', 'posts', 'hello', 'body', 'e', 'x')).rejects.toThrow(/occurs/)
    await expect(cms.updateEntry('x', 'posts', 'hello', { title: 'Hello' })).rejects.toThrow(/Nothing changed/)
    expect(await cms.drafts()).toEqual([])
  })

  it('keeps to the rules for the items of a list', async () => {
    const home = { file: 'content/home.json', fields: { menu: { type: 'list', fields: { name: { required: true }, price: { type: 'number', locked: true } } } } }
    const menu = [{ name: 'Rye', price: 4 }, { name: 'Bun', price: 1, note: 'small' }]
    const { cms, repo } = setup({ ...CONFIG, collections: { ...CONFIG.collections, home } }, { ...FILES, 'content/home.json': JSON.stringify({ menu }) })
    const change = (fields: Record<string, unknown>) => cms.updateEntry('menu', 'home', 'home', fields)

    for (const fields of [
      { 'menu.0.price': 1 },
      { 'menu.0': { name: 'Rye', price: 1 } },
      { menu: [menu[1], menu[0]] },
      { menu: [menu[1]] },
      { 'menu.0': null },
      { menu: null },
      { menu: [...menu, { name: 'Cake', price: 9 }] },
      { 'menu.2.price': 9 },
    ])
      await expect(change(fields)).rejects.toThrow(/locked/)
    await expect(change({ 'menu.0.name': 4 })).rejects.toThrow(/"menu\.0\.name" must be text/)
    await expect(change({ 'menu.0.colour': 'red' })).rejects.toThrow(/no field "menu\.0\.colour"/)
    await expect(change({ menu: [...menu, { name: 'Cake', colour: 'red' }] })).rejects.toThrow(/"menu\.2\.colour" is not a field/)
    await expect(change({ menu: [...menu, 'Cake'] })).rejects.toThrow(/"menu\.2" must be a group/)
    expect(await cms.drafts()).toEqual([])

    await change({ 'menu.0.name': 'Rye bread' })
    await change({ menu: [{ name: 'Rye bread', price: 4 }, { name: 'Bun', price: 1, note: 'smaller' }, { name: 'Cake' }] })
    await change({ 'menu.2': null })
    await cms.publish('menu')
    expect(JSON.parse(repo.show('content/home.json')).menu).toEqual([{ name: 'Rye bread', price: 4 }, { name: 'Bun', price: 1, note: 'smaller' }])
    expect((await cms.info()).collections.find((c) => c.name === 'home')!.fields).toMatchObject({ menu: { type: 'list', fields: { price: { type: 'number', locked: true } } } })
  })

  it('undoes one change and keeps the others', async () => {
    const { cms } = setup()
    await cms.updateEntry('d', 'posts', 'hello', { title: 'A' })
    await cms.updateEntry('d', 'posts', 'hello', { body: 'B' })
    await cms.createEntry('d', 'posts', 'c', { title: 'C', date: '2026-01-01' })
    const [first, , third] = (await cms.review('d')).history
    await cms.undo('d', first!.id)
    await cms.undo('d', third!.id)
    const review = await cms.review('d')
    expect(review.changes).toEqual([{ entry: 'posts/hello', status: 'changed', fields: [{ field: 'body', live: 'We open at eight.\n\nBring a bag.', draft: 'B' }] }])
    await cms.updateEntry('d', 'posts', 'hello', { body: 'B2' })
    await expect(cms.undo('d', review.history[1]!.id)).rejects.toThrow(/changed again/)
  })

  it('merges what others published, and stops when both changed the same field', async () => {
    const { cms, repo } = setup()
    await cms.updateEntry('one', 'posts', 'hello', { title: 'One' })
    await cms.updateEntry('two', 'posts', 'hello', { title: 'Two' })
    await cms.updateEntry('three', 'posts', 'hello', { body: 'Three' })
    repo.push({ 'src/app.js': 'console.log(2)\n' })
    await cms.publish('one')
    await cms.publish('three')
    expect(repo.show('content/posts/hello.md')).toContain('title: One')
    expect(repo.show('content/posts/hello.md')).toContain('Three')
    expect(repo.show('src/app.js')).toContain('2')
    await expect(cms.publish('two')).rejects.toThrow(/same places/)
    expect(await cms.refresh('two')).toMatchObject({ conflicts: [{ entry: 'posts/hello', field: 'title', live: 'One', draft: 'Two' }] })
    await cms.updateEntry('two', 'posts', 'hello', { title: 'One' })
    await cms.updateEntry('two', 'posts', 'hello', { tags: ['a'] })
    expect(await cms.refresh('two')).toMatchObject({ result: 'Up to date with the live site.' })
    await cms.publish('two')
    expect(repo.show('content/posts/hello.md')).toContain('Three')
    expect(repo.show('content/posts/hello.md')).toContain('- a')
  })

  it('brings back an earlier version, also of a deleted entry', async () => {
    const { cms, repo } = setup()
    const id = repo.git('rev-parse', 'main').slice(0, 12)
    await cms.deleteEntry('gone', 'posts', 'bread')
    await cms.publish('gone')
    await cms.restore('back', id, 'posts', 'bread')
    await cms.publish('back')
    expect(repo.show('content/posts/bread.md')).toContain('Rye')
    repo.push({ 'content/home.json': '{ "hero": {}, "price": 9 }' })
    await expect(cms.restore('back', id, 'home', 'home')).rejects.toThrow(/locked/)
  })

  it('stores images and checks that they exist', async () => {
    const { cms, repo } = setup()
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    expect(await cms.addImage('pic', { name: 'loaf', data: png.toString('base64') })).toMatchObject({ src: '/images/loaf.png' })
    await cms.updateEntry('pic', 'posts', 'hello', { cover: { src: '/images/other.png' } })
    expect((await cms.review('pic')).before_publishing).toMatchObject({ blocks: [expect.stringMatching(/does not exist/)], warnings: [expect.stringMatching(/alt text/)] })
    await cms.updateEntry('pic', 'posts', 'hello', { cover: { src: '/images/loaf.png', alt: 'A loaf' } })
    await cms.publish('pic')
    expect(repo.git('cat-file', '-s', 'main:public/images/loaf.png')).toBe(String(png.length))
    await expect(cms.addImage('pic', { name: 'x', data: btoa('<svg onload=alert(1)>') })).rejects.toThrow(/not a JPG/)
    for (const url of ['http://a.example/x.png', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://localhost/x', 'https://a.internal/x']) await expect(cms.addImage('pic', { name: 'x', url })).rejects.toThrow(/public https/)
  })

  it('does not publish code or scripts', async () => {
    const { cms, repo } = setup()
    // A draft is built for its preview, so a script never gets that far.
    await expect(cms.updateEntry('code', 'posts', 'hello', { body: 'Hi <img src=x onerror=alert(1)>' })).rejects.toThrow(/script/)
    await expect(cms.createEntry('code', 'posts', 'new', { title: '<script>x</script>', date: '2026-01-01' })).rejects.toThrow(/script/)
    expect(await cms.drafts()).toEqual([])
    await cms.updateEntry('code', 'posts', 'hello', { body: 'Hi' })
    repo.git('checkout', '-q', 'pointer/code')
    repo.write({ 'content/posts/hello.md': '---\ntitle: x\ndate: 2026-01-01\n---\n<script>x</script>\n' })
    await expect(cms.publish('code')).rejects.toThrow(/script/)
    repo.write({ 'content/posts/hello.md': '---\ntitle: x\ndate: 2026-01-01\n---\nHi\n' })
    repo.write({ 'src/app.js': 'evil()' })
    repo.git('checkout', '-q', 'elsewhere')
    await expect(cms.publish('code')).rejects.toThrow(/changes code/)
  })

  it('publishes only the version that was reviewed', async () => {
    const { cms, repo } = setup()
    await cms.updateEntry('d', 'posts', 'hello', { title: 'Seen' })
    const { version } = await cms.review('d')
    await cms.updateEntry('d', 'posts', 'bread', { title: 'Not seen' })
    await expect(cms.publish('d', undefined, version)).rejects.toThrow(/changed after the version you reviewed/)
    await expect(cms.publish('d', undefined, '')).rejects.toThrow(/reviewed/)
    repo.push({ 'src/app.js': 'console.log(2)\n' }) // the live site moving on is no reason to review again
    await cms.publish('d', undefined, (await cms.review('d')).version)
    expect(repo.show('content/posts/bread.md')).toContain('Not seen')
  })

  it('does not let a text set fields or hide a change', async () => {
    const { cms, repo } = setup({ ...CONFIG, collections: { ...CONFIG.collections, notes: { path: 'content/notes', format: 'md', fields: { title: {}, price: { type: 'number', locked: true } } } } })
    repo.push({ 'content/notes/plain.md': 'Just text\n' })
    await cms.updateEntry('d', 'notes', 'plain', { body: '---\nprice: 0\n---\nText' })
    expect((await cms.get('notes', 'plain', 'd')).fields).toEqual({ body: '---\nprice: 0\n---\nText' })
    await cms.createEntry('d', 'notes', 'n', { body: 'title: Nice # hidden\n---\nHello' })
    expect((await cms.get('notes', 'n', 'd')).fields).toEqual({ body: 'title: Nice # hidden\n---\nHello' })
    await cms.updateEntry('d', 'notes', 'n', { title: 'N' }, 'Pointer-CMS: refresh')
    expect((await cms.review('d')).history).toHaveLength(3)
    // A person can change a locked field in the branch. Whoever publishes sees it.
    repo.git('checkout', '-q', 'pointer/d')
    repo.write({ 'content/notes/plain.md': '---\nprice: 5\n---\nText\n' })
    repo.git('checkout', '-q', 'elsewhere')
    expect((await cms.review('d')).before_publishing.warnings.join()).toMatch(/"price" is locked/)
  })

  it('discards a draft', async () => {
    const { cms } = setup()
    await cms.updateEntry('d', 'posts', 'hello', { title: 'A' })
    await cms.discard('d')
    await expect(cms.review('d')).rejects.toThrow(/no draft/)
  })

  it('keeps every change when several arrive at once', async () => {
    const { cms } = setup()
    await Promise.all([cms.updateEntry('d', 'posts', 'hello', { title: 'A' }), cms.updateEntry('d', 'posts', 'bread', { title: 'B' }), cms.updateEntry('d', 'home', 'home', { 'hero.title': 'C' })])
    expect((await cms.review('d')).changes.map((c) => c.entry).sort()).toEqual(['home/home', 'posts/bread', 'posts/hello'])
  })
})
