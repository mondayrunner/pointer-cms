// `pointer-cms init`: looks at the content that is there and writes a first pointer.config.json.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { CONFIG_FILE, parseConfig } from './config.js'
import { BODY, formatOf, isObject, parse, type Data } from './content.js'
import { CmsError } from './errors.js'

const ROOTS = /^(?:(?:src|app|site)\/)?(?:content|_?posts|_data|data|blog|articles|pages)(?:\/|$)/
const IGNORE = /(^|\/)(node_modules|\.[^/]+|dist|build|_?drafts|i18n|locales)(\/|$)|(^|\/)(readme|changelog|license|package(-lock)?|tsconfig)[^/]*$/i
const LOCK = /(^|_|-)(price|prices|amount|vat|rate|quote|rating)s?$/i

type RawField = { type?: string; required?: boolean; locked?: boolean; fields?: Record<string, RawField> }

function guessType(key: string, values: unknown[]): string {
  const all = (t: (v: unknown) => boolean) => values.every(t)
  if (all((v) => typeof v === 'boolean')) return 'boolean'
  if (all((v) => typeof v === 'number')) return 'number'
  if (all(Array.isArray)) return 'list'
  if (all((v) => typeof v === 'string')) {
    if (all((v) => /^\d{4}-\d{2}-\d{2}/.test(v as string))) return 'date'
    if (/image|cover|photo|thumbnail|hero|avatar/i.test(key) && all((v) => /\.(jpe?g|png|webp|gif|avif)$/i.test(v as string))) return 'image'
    return 'text'
  }
  if (all((v) => typeof v === 'object' && !Array.isArray(v))) return all((v) => typeof (v as Data).src === 'string') ? 'image' : 'object'
  return 'text'
}

function guessFields(entries: Data[], inList = false): Record<string, RawField> {
  const fields: Record<string, RawField> = {}
  for (const key of new Set(entries.flatMap(Object.keys))) {
    if (key === BODY && !inList) continue
    const values = entries.map((e) => e[key]).filter((v) => v !== undefined && v !== null)
    if (!values.length) continue
    const mixed = new Set(values.map((v) => (Array.isArray(v) ? 'list' : typeof v))).size > 1
    if (mixed) continue
    const f: RawField = {}
    const type = guessType(key, values)
    if (type !== 'text') f.type = type
    if (values.length === entries.length && entries.length > 1) f.required = true
    if (LOCK.test(key)) f.locked = true
    else if (type === 'list') {
      const items = values.flat()
      if (items.length && items.every(isObject)) f.fields = guessFields(items, true)
    }
    fields[key] = f
  }
  return fields
}

const lockedIn = (fields: Record<string, RawField>, at: string): string[] => Object.entries(fields).flatMap(([k, f]) => (f.locked ? [`${at}.${k}`] : lockedIn(f.fields ?? {}, `${at}.${k}`)))

export function init(dir: string): { config: string; collections: string[]; locked: string[]; skipped: string[] } {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).trim()
  let root: string
  try {
    root = git('rev-parse', '--show-toplevel')
  } catch {
    throw new CmsError('Run this inside the Git repository of your site.')
  }
  const target = join(root, CONFIG_FILE)
  if (existsSync(target)) throw new CmsError(`${CONFIG_FILE} already exists.`)

  const files = execFileSync('git', ['ls-files', '-z', '--full-name', ':/'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter((f) => ROOTS.test(f) && !IGNORE.test(f) && formatOf(f))
  const folders = Map.groupBy(files, (f) => `${f.slice(0, f.lastIndexOf('/'))}|${formatOf(f)}`)
  const collections: Record<string, object> = {}
  const locked: string[] = []
  const skipped: string[] = []
  const nameFor = (path: string) => {
    const parts = path.replace(/\.[^./]+$/, '').toLowerCase().replace(/[^a-z0-9/]+/g, '-').split('/').map((p) => p.replace(/^-+|-+$/g, '')).filter(Boolean)
    for (let n = 1; n <= parts.length; n++) {
      const name = parts.slice(-n).join('-')
      if (!(name in collections)) return name
    }
    return `${parts.join('-')}-${Object.keys(collections).length}`
  }
  const read = (path: string): Data | null => {
    try {
      return parse(readFileSync(join(root, path), 'utf8'), formatOf(path)!)
    } catch {
      skipped.push(path)
      return null
    }
  }
  const add = (path: string, where: object, entries: Data[]) => {
    const name = nameFor(path)
    const fields = guessFields(entries)
    locked.push(...lockedIn(fields, name))
    collections[name] = { ...where, fields }
  }

  for (const [key, paths] of folders) {
    const [folder, format] = key.split('|') as [string, string]
    const parsed = paths.map((p) => ({ path: p, data: read(p) })).filter((e): e is { path: string; data: Data } => !!e.data)
    // Files that share most of their fields are entries of one collection; loose pages and data files each stand alone.
    const common = parsed.length > 1 && Object.keys(parsed[0]!.data).filter((k) => k !== BODY && parsed.every((e) => k in e.data)).length > 0
    // A collection takes in its subfolders, so a parent folder with folders below it is split into single pages.
    const nested = [...folders.keys()].some((k) => k.startsWith(`${folder}/`))
    if (common && !nested) add(folder, { path: folder, format }, parsed.map((e) => e.data))
    else for (const e of parsed.slice(0, 40)) add(e.path, { file: e.path }, [e.data])
  }

  const branch = (() => {
    try {
      return git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD').replace(/^origin\//, '')
    } catch {
      return git('symbolic-ref', '--short', 'HEAD')
    }
  })()
  const media = ['public/images', 'static/images', 'public/img', 'public/media', 'static/img'].find((p) => existsSync(join(root, p)))
  const text = JSON.stringify(
    { name: basename(root), branch, publish: 'merge', guidelines: 'Write short and plain. Never invent facts, numbers or quotes.', ...(media ? { media: { path: media, url: `/${media.split('/').slice(1).join('/')}` } } : {}), collections },
    null,
    2,
  )
  parseConfig(text)
  writeFileSync(target, text + '\n')
  return { config: target, collections: Object.keys(collections), locked, skipped }
}
