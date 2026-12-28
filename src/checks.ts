// What stands in the way of publishing. A blocker stops a publish; a warning is for the person to decide.
import { newCode } from './code.js'
import type { Collection, Config, Field, Fields, Format } from './config.js'
import { BODY, getPath, isObject, same, type Data } from './content.js'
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
export function fieldFor(col: Pick<Collection, 'fields'>, path: string): Field | undefined {
  for (let p = path; p; p = p.includes('.') ? p.slice(0, p.lastIndexOf('.')) : '') if (Object.hasOwn(col.fields, p)) return col.fields[p]
  return undefined
}

/** The list with described items that a path goes into: "prices.0.amount" is item "0" of "prices", field "amount". */
function intoList(fields: Fields, path: string) {
  for (const [key, f] of Object.entries(fields)) {
    if (!f.fields || !path.startsWith(`${key}.`)) continue
    const [index, ...rest] = path.slice(key.length + 1).split('.')
    return { fields: f.fields, item: `${key}.${index}`, field: rest.join('.') }
  }
  return null
}

/** Refuses a change the site's settings do not allow. */
export function assertEditable(col: Pick<Collection, 'fields'>, name: string, path: string, markdown: boolean, item = '') {
  if (path === BODY && markdown && !col.fields[BODY]) return
  const known = Object.keys(col.fields)
  if (!known.length) return
  const locked = known.find((k) => col.fields[k]!.locked && (k === path || path.startsWith(`${k}.`) || k.startsWith(`${path}.`)))
  if (locked) throw new CmsError(`"${item}${locked}" is locked: only a person changes it, in the repository. Tell them what you wanted to change.`)
  if (!fieldFor(col, path) && !known.some((k) => k.startsWith(`${path}.`))) throw new CmsError(`"${name}" has no field "${item}${path}". It has: ${[...known, ...(markdown ? [BODY] : [])].join(', ')}.`)
  const list = intoList(col.fields, path)
  if (list?.field) assertEditable({ fields: list.fields }, name, list.field, false, `${item}${list.item}.`)
}

/** What is wrong with a new value, also inside the items of a list. */
export function valueProblem(fields: Fields, path: string, value: unknown, item = ''): string | null {
  if (value === undefined || value === null) return null
  const at = `"${item}${path}"`
  if (Object.hasOwn(fields, path)) {
    const f = fields[path]!
    const problem = typeProblem(f, value)
    if (problem) return `${at} ${problem}`
    if (!f.fields) return null
    for (const [i, v] of (value as unknown[]).entries()) {
      const wrong = itemProblem(f.fields, v, `${item}${path}.${i}`)
      if (wrong) return wrong
    }
    return null
  }
  const list = intoList(fields, path)
  if (!list) return null
  return list.field ? valueProblem(list.fields, list.field, value, `${item}${list.item}.`) : itemProblem(list.fields, value, `${item}${list.item}`)
}

function itemProblem(fields: Fields, value: unknown, at: string): string | null {
  if (!isObject(value)) return `"${at}" must be a group of fields, not ${describe(value)}`
  for (const key of Object.keys(fields)) {
    const problem = valueProblem(fields, key, getPath(value, key), `${at}.`)
    if (problem) return problem
  }
  return null
}

const items = (data: unknown, path: string): unknown[] => {
  const value = getPath(data, path)
  return Array.isArray(value) ? value : []
}

/**
 * Locked fields that differ between two versions, also inside lists. Items are compared by their place:
 * moving or removing one would put a locked value next to another item, so that counts as a change too.
 */
export function lockedChanges(fields: Fields, before: unknown, after: unknown, item = ''): string[] {
  return Object.entries(fields).flatMap(([key, f]) => {
    if (f.locked) return same(getPath(before, key), getPath(after, key)) ? [] : [`${item}${key}`]
    if (!f.fields) return []
    const [b, a] = [items(before, key), items(after, key)]
    return Array.from({ length: Math.max(b.length, a.length) }, (_, i) => lockedChanges(f.fields!, b[i], a[i], `${item}${key}.${i}.`)).flat()
  })
}

/** Fields a change brings into list items that the settings do not name, and that no item had before. */
export function newItemFields(fields: Fields, before: unknown, after: unknown, item = ''): string[] {
  return Object.entries(fields).flatMap(([key, f]) => {
    if (!f.fields) return []
    const b = items(before, key)
    const known = new Set([...Object.keys(f.fields).map((k) => k.split('.')[0]!), ...b.filter(isObject).flatMap(Object.keys)])
    return items(after, key).flatMap((v, i) => [...(isObject(v) ? Object.keys(v) : []).filter((k) => !known.has(k)).map((k) => `${item}${key}.${i}.${k}`), ...newItemFields(f.fields!, b[i], v, `${item}${key}.${i}.`)])
  })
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

  const checkFields = async (fields: Fields, data: unknown, item: string) => {
    for (const [key, f] of Object.entries(fields)) {
      const path = item + key
      const value = getPath(data, key)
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
      for (const [i, v] of f.fields ? (value as unknown[]).entries() : []) {
        if (isObject(v)) await checkFields(f.fields!, v, `${path}.${i}.`)
        else add('block', `${path}.${i}`, `must be a group of fields, not ${describe(v)}`)
      }
    }
  }
  await checkFields(col.fields, data, '')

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
  for (const path of lockedChanges(col.fields, ctx.live, data)) add('warning', path, 'is locked, and changed outside Pointer CMS')
  return out
}
