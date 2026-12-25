// What differs between two values, small enough to read: per field, and inside a text per word.
import { isObject, same } from '../src/content.js'

export interface Difference {
  field: string
  before: string | null
  after: string | null
}

const text = (v: unknown) => (v === undefined || v === null ? null : typeof v === 'string' ? v : JSON.stringify(v, null, 2))

/** Goes into groups and lists, so one changed price does not show the whole list. */
export function differences(field: string, before: unknown, after: unknown): Difference[] {
  if (same(before, after)) return []
  const inside = (isObject(before) && isObject(after)) || (Array.isArray(before) && Array.isArray(after))
  if (!inside) return [{ field, before: text(before), after: text(after) }]
  const [b, a] = [before, after] as [Record<string, unknown>, Record<string, unknown>]
  return [...new Set([...Object.keys(b), ...Object.keys(a)])].flatMap((k) => differences(`${field}.${k}`, b[k], a[k]))
}

export type Piece = { kind: 'same' | 'out' | 'in'; text: string }

/** The words that went out and came in. Very long texts show the changed part as a whole. */
export function words(before: string, after: string): Piece[] {
  const split = (s: string): string[] => s.match(/\s+|\S+/g) ?? []
  const [b, a] = [split(before), split(after)]
  let start = 0
  while (start < b.length && start < a.length && b[start] === a[start]) start++
  let end = 0
  while (end < Math.min(b.length, a.length) - start && b.at(-1 - end) === a.at(-1 - end)) end++
  const [bm, am] = [b.slice(start, b.length - end), a.slice(start, a.length - end)]

  const out: Piece[] = []
  const add = (kind: Piece['kind'], t: string) => {
    if (!t) return
    if (out.at(-1)?.kind === kind) out.at(-1)!.text += t
    else out.push({ kind, text: t })
  }
  add('same', b.slice(0, start).join(''))
  if (bm.length * am.length > 250_000) {
    add('out', bm.join(''))
    add('in', am.join(''))
  } else {
    // Longest common subsequence
    const width = am.length + 1
    const longest = new Uint16Array((bm.length + 1) * width)
    for (let i = bm.length - 1; i >= 0; i--)
      for (let j = am.length - 1; j >= 0; j--) longest[i * width + j] = bm[i] === am[j] ? longest[(i + 1) * width + j + 1]! + 1 : Math.max(longest[(i + 1) * width + j]!, longest[i * width + j + 1]!)
    let [i, j] = [0, 0]
    while (i < bm.length || j < am.length) {
      if (i < bm.length && j < am.length && bm[i] === am[j]) {
        add('same', bm[i]!)
        i++
        j++
      } else if (j === am.length || (i < bm.length && longest[(i + 1) * width + j]! >= longest[i * width + j + 1]!)) add('out', bm[i++]!)
      else add('in', am[j++]!)
    }
  }
  add('same', b.slice(b.length - end).join(''))
  return out
}
