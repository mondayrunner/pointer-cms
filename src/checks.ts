// What stands in the way of publishing. A blocker stops a publish; a warning is for the person to decide.
import { newCode } from './code.js'
import type { Collection, Config, Field, Format } from './config.js'
import { BODY, getPath, same, type Data } from './content.js'
import { CmsError } from './errors.js'

export interface Finding {
  level: 'block' | 'warning'
  field: string
  message: string
}

const DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/
const PLACEHOLDER = /\[(?:placeholder|todo|tbd|tk|name|number|date|link|source)\b[^\]]*\](?!\()|\bTODO\b|\blorem ipsum\b/i

const describe = (v: unknown) => (Array.isArray(v) ? 'a list' : v === null ? 'empty' : typeof v === 'object' ? 'a group of fields' : `a ${typeof v}`)
const empty = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length)

/** The setting for a field path: "seo.title" itself, or the "seo" it is part of. */
export function fieldFor(col: Collection, path: string): Field | undefined {
  for (let p = path; p; p = p.includes('.') ? p.slice(0, p.lastIndexOf('.')) : '') if (Object.hasOwn(col.fields, p)) return col.fields[p]
  return undefined
}

/** Refuses a change the site's settings do not allow. */
export function assertEditable(col: Collection, name: string, path: string, markdown: boolean) {
  if (path === BODY && markdown && !col.fields[BODY]) return
  const known = Object.keys(col.fields)
  if (!known.length) return
  const locked = known.find((k) => col.fields[k]!.locked && (k === path || path.startsWith(`${k}.`) || k.startsWith(`${path}.`)))
  if (locked) throw new CmsError(`"${locked}" is locked: only a person changes it, in the repository. Tell them what you wanted to change.`)
  if (!fieldFor(col, path) && !known.some((k) => k.startsWith(`${path}.`))) throw new CmsError(`"${name}" has no field "${path}". It has: ${[...known, ...(markdown ? [BODY] : [])].join(', ')}.`)
}

export function typeProblem(f: Field, value: unknown): string | null {
  if (value === undefined || value === null) return null
  const wrong = (what: string) => `must be ${what}, not ${describe(value)}`
  switch (f.type) {
    case 'text':
    case 'markdown':
    case 'reference':
      return typeof value === 'string' ? null : wrong('text')
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : wrong('a number')
    case 'boolean':
      return typeof value === 'boolean' ? null : wrong('true or false')
    case 'date':
      return typeof value === 'string' && DATE.test(value) && !Number.isNaN(Date.parse(value)) ? null : 'must be a date like 2027-01-31'
    case 'select':
      return f.options!.includes(value as string) ? null : `must be one of: ${f.options!.join(', ')}`
    case 'image':
      return typeof value === 'string' || (typeof value === 'object' && typeof (value as Data).src === 'string') ? null : wrong('an image: a path, or { "src", "alt" }')
    case 'list':
      return Array.isArray(value) ? null : wrong('a list')
    case 'object':
      return typeof value === 'object' && !Array.isArray(value) ? null : wrong('a group of fields')
  }
}

export const codeMessage = (code: string) => `has a script or other code (${code}). A developer adds that in the repository. In MDX, write a brace as \\{ to show it`

export interface CheckContext {
  config: Config
  /** The entry as it is live now, so an old problem does not block a new edit. */
  live: Data | null
  /** The content is live already, so code in it is there because a developer put it there. */
  trusted?: boolean
  exists(repoPath: string): Promise<boolean>
  entryExists(collection: string, slug: string): Promise<boolean>
}

export async function checkEntry(col: Collection, format: Format, data: Data, ctx: CheckContext): Promise<Finding[]> {
  const out: Finding[] = []
  const add = (level: Finding['level'], field: string, message: string) => out.push({ level, field, message })

  for (const [path, f] of Object.entries(col.fields)) {
    const value = getPath(data, path)
    if (empty(value)) {
      if (f.required) add('block', path, 'is required and still empty')
      continue
    }
    const problem = typeProblem(f, value)
    if (problem) {
      add('block', path, problem)
      continue
    }
    if (f.max && (typeof value === 'string' || Array.isArray(value)) && value.length > f.max) add('warning', path, `has ${value.length} ${Array.isArray(value) ? 'items' : 'characters'}, the advice is at most ${f.max}`)
    if (f.type === 'reference' && !(await ctx.entryExists(f.collection!, value as string))) add('block', path, `points to "${value}", which does not exist in ${f.collection}`)
    if (f.type === 'image') {
      const src = typeof value === 'string' ? value : ((value as Data).src as string)
      if (typeof value === 'object' && empty((value as Data).alt)) add('warning', path, 'has no alt text')
      const media = ctx.config.media
      if (media && src.startsWith(`${media.url}/`) && !(await ctx.exists(media.path + src.slice(media.url.length)))) add('block', path, `points to an image that does not exist: ${src}`)
    }
  }

  const walk = (value: unknown, before: unknown, path: string) => {
    if (typeof value === 'string') {
      if (value === before) return
      const hit = PLACEHOLDER.exec(value)
      if (hit) add('block', path, `still has a placeholder: "${hit[0]}"`)
      if (/!\[\s*\]\(/.test(value)) add('warning', path, 'has an image without alt text')
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, (before as Data | null | undefined)?.[k], path ? `${path}.${k}` : k)
    }
  }
  walk(data, ctx.live, '')
  if (ctx.trusted) return out
  for (const { field, code } of newCode(format, ctx.live, data)) add('block', field, codeMessage(code))
  // Pointer CMS does not change a locked field, but a person can in the draft's branch. Whoever publishes should see it.
  for (const [path, f] of Object.entries(col.fields)) if (f.locked && !same(getPath(data, path), ctx.live ? getPath(ctx.live, path) : undefined)) add('warning', path, 'is locked, and changed outside Pointer CMS')
  return out
}
