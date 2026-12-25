import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const CONFIG = {
  name: 'Harbour Bakery',
  url: 'https://bakery.example',
  preview: 'https://{branch}.bakery.pages.dev{path}',
  guidelines: 'Short sentences.',
  media: { path: 'public/images', url: '/images' },
  collections: {
    posts: {
      path: 'content/posts',
      format: 'md',
      url: '/news/{slug}',
      fields: {
        title: { required: true, max: 60 },
        date: { type: 'date', required: true },
        cover: { type: 'image' },
        author: { type: 'reference', collection: 'people' },
        tags: { type: 'list' },
      },
    },
    people: { path: 'content/people', format: 'yaml', create: false, fields: { name: { required: true } } },
    home: { file: 'content/home.json', url: '/', fields: { hero: { type: 'object' }, price: { type: 'number', locked: true } } },
  },
}

export const FILES: Record<string, string> = {
  'content/posts/hello.md': '---\n# keep this comment\ntitle: "Hello"\ndate: 2026-12-01\nauthor: sam\n---\n\nWe open at eight.\n\nBring a bag.\n',
  'content/posts/bread.md': '---\ntitle: Bread\ndate: 2026-12-02\n---\n\nRye and spelt.\n',
  'content/people/sam.yaml': 'name: Sam\n',
  'content/home.json': '{\n    "hero": {\n        "title": "Fresh bread",\n        "items": [{ "text": "one" }, { "text": "two" }]\n    },\n    "price": 4.5\n}\n',
  'src/app.js': 'console.log(1)\n',
}

export class Repo {
  readonly dir = mkdtempSync(join(tmpdir(), 'pointer-test-'))
  constructor(config: object = CONFIG, files = FILES) {
    this.git('init', '-q', '-b', 'main')
    this.git('config', 'user.name', 'sam')
    this.git('config', 'user.email', 'sam@example.com')
    this.git('config', 'commit.gpgsign', 'false')
    this.write({ ...files, 'pointer.config.json': JSON.stringify(config) })
    this.git('checkout', '-q', '-b', 'elsewhere') // main is free to move, as on a server
  }
  git(...args: string[]) {
    return execFileSync('git', args, { cwd: this.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd()
  }
  write(files: Record<string, string>, message = 'by hand') {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(this.dir, path)), { recursive: true })
      writeFileSync(join(this.dir, path), text)
    }
    this.git('add', '-A')
    this.git('commit', '-q', '-m', message)
  }
  /** Someone else pushes to the live branch. */
  push(files: Record<string, string>) {
    this.git('checkout', '-q', 'main')
    this.write(files)
    this.git('checkout', '-q', 'elsewhere')
  }
  show(path: string, ref = 'main') {
    return this.git('show', `${ref}:${path}`) + '\n'
  }
  count(ref = 'main') {
    return Number(this.git('rev-list', '--count', ref))
  }
}
