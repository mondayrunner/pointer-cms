// Reading and writing content files. A write changes only the field that was asked for: comments, key order and
// everything else in the file stay as they were, so the Git diff shows exactly the edit.
import { parseDocument } from 'yaml'
import type { Format } from './config.js'
import { CmsError } from './errors.js'

/** The text under the frontmatter of a Markdown file is the field "body". */
export const BODY = 'body'

export type Data = Record<string, unknown>

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])
// It ends at the first line with ---, also when that is the very next one: that is how a site reads it too.
const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:(?!---[ \t]*(?:\r?\n|$))([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/

export function formatOf(path: string): Format | null {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  return ['md', 'mdx', 'json', 'yaml', 'yml'].includes(ext) ? (ext as Format) : null
}

const isMarkdown = (f: Format) => f === 'md' || f === 'mdx'
export const isObject = (v: unknown): v is Data => typeof v === 'object' && v !== null && !Array.isArray(v)

export function splitPath(path: string): (string | number)[] {
  const parts = path.split('.')
  if (parts.some((p) => !p || FORBIDDEN.has(p))) throw new CmsError(`"${path}" is not a valid field path.`)
  return parts.map((p) => (/^\d+$/.test(p) ? Number(p) : p))
}

export function getPath(data: unknown, path: string): unknown {
  let at: any = data
  for (const part of splitPath(path)) {
    if (at === null || typeof at !== 'object' || !Object.hasOwn(at, part)) return undefined
    at = at[part]
  }
  return at
}

function setPath(data: Data, path: string, value: unknown) {
  const parts = splitPath(path)
  let at: any = data
  parts.forEach((part, i) => {
    if (Array.isArray(at) && (typeof part !== 'number' || part > at.length)) throw new CmsError(`"${path}" does not exist: that list has ${at.length} items.`)
    if (i === parts.length - 1) {
      if (value !== undefined) at[part] = value
      else if (Array.isArray(at)) at.splice(part as number, 1)
      else delete at[part]
      return
    }
    if (at[part] === undefined || at[part] === null) at[part] = typeof parts[i + 1] === 'number' ? [] : {}
    if (typeof at[part] !== 'object') throw new CmsError(`"${path}" does not exist: "${parts.slice(0, i + 1).join('.')}" is a single value.`)
    at = at[part]
  })
}

function split(text: string) {
  if (/^\+\+\+\s*\r?\n/.test(text)) throw new CmsError('This file has TOML frontmatter (+++), which Pointer CMS does not support. Convert it to YAML (---) first.')
  const m = FRONTMATTER.exec(text)
  return m ? { head: m[1] ?? '', body: text.slice(m[0].length) } : { head: null, body: text }
}

function yamlDoc(text: string) {
  const doc = parseDocument(text)
  if (doc.errors.length) throw new CmsError(`The YAML is not valid: ${doc.errors[0]!.message}`)
  return doc
}

export function parse(text: string, format: Format): Data {
  let data: unknown
  if (format === 'json') {
    try {
      data = JSON.parse(text)
    } catch (e) {
      throw new CmsError(`The JSON is not valid: ${(e as Error).message}`)
    }
  } else if (isMarkdown(format)) {
    const { head, body } = split(text)
    const front = head?.trim() ? yamlDoc(head).toJS() : {}
    if (!isObject(front)) throw new CmsError('The frontmatter is not a list of fields.')
    return { ...front, [BODY]: body.replace(/^(\r?\n)+/, '').trimEnd() }
  } else {
    data = yamlDoc(text).toJS() ?? {}
  }
  if (!isObject(data)) throw new CmsError('This file is not a list of fields (an object at the top).')
  return data
}

/** The file with these fields changed. `undefined` removes a field. */
export function edit(text: string, format: Format, changes: Record<string, unknown>): string {
  if (format === 'json') {
    const data = parse(text, 'json')
    for (const [path, value] of Object.entries(changes)) setPath(data, path, value)
    const inPlace = editJsonInPlace(text, changes)
    if (inPlace !== null && same(parse(inPlace, 'json'), data)) return inPlace
    const indent = /^[{[]\r?\n([ \t]+)/.exec(text)?.[1] ?? 2
    return JSON.stringify(data, null, indent) + '\n'
  }

  const editYaml = (source: string, fields: [string, unknown][]) => {
    const doc = yamlDoc(source)
    for (const [path, value] of fields) {
      // The same path rules as JSON, checked on a copy, so both formats give the same errors.
      setPath((doc.toJS() ?? {}) as Data, path, value)
      if (value === undefined) doc.deleteIn(splitPath(path))
      else if (doc.contents === null) doc.contents = doc.createNode({ [path]: value }) as never
      else doc.setIn(splitPath(path), doc.createNode(value))
    }
    return doc.toString({ lineWidth: 0 })
  }

  if (!isMarkdown(format)) return editYaml(text, Object.entries(changes))

  const { [BODY]: body, ...fields } = changes
  const parts = split(text)
  const entries = Object.entries(fields)
  // At the top of a file these would start frontmatter: a text could then set fields. An empty block prevents that.
  const looksLikeHead = BODY in changes && /^\s*(?:---|\+\+\+|;;;|\{)/.test(String(body ?? ''))
  const head = entries.length ? editYaml(parts.head ?? '', entries) : parts.head === null ? (looksLikeHead ? '' : null) : parts.head + '\n'
  const newBody = BODY in changes ? `\n${String(body ?? '').trim()}\n` : parts.body
  return head === null ? newBody.replace(/^\n/, '') : `---\n${head.trim() ? head.replace(/\n*$/, '\n') : ''}---\n${newBody}`
}

/** Swaps only the values in the text. null when a field is new or removed: then the file is written again. */
function editJsonInPlace(text: string, changes: Record<string, unknown>): string | null {
  for (const [path, value] of Object.entries(changes)) {
    // JSON is YAML too, and the YAML parser knows where every value stands.
    const doc = parseDocument(text)
    const node = doc.errors.length || value === undefined ? null : (doc.getIn(splitPath(path), true) as { range?: [number, number, number] } | null | undefined)
    if (!node?.range) return null
    const margin = /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', node.range[0]) + 1))![0]
    const unit = /^[{[]\r?\n([ \t]+)/.exec(text)?.[1] ?? 2
    text = text.slice(0, node.range[0]) + JSON.stringify(value, null, unit).replaceAll('\n', `\n${margin}`) + text.slice(node.range[1])
  }
  return text
}

export function create(format: Format, data: Data): string {
  if (format === 'json') return edit('{}', 'json', data)
  if (isMarkdown(format)) return edit('---\n---\n', format, { [BODY]: '', ...data })
  return edit('', format, data)
}

export const same = (a: unknown, b: unknown) => stable(a) === stable(b)
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (isObject(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x)) ?? 'undefined'
}

/** Top-level fields that differ between two versions of an entry. */
export function changedFields(before: Data | null, after: Data | null): string[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
  return [...keys].filter((k) => !same(before?.[k], after?.[k]))
}
