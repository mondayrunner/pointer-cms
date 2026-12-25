// Finds code in content: scripts in HTML, and expressions in MDX, which run while the site is built. A draft is built
// for its preview, so this has to stop a change before it is written, not only before it is published.
import type { Format } from './config.js'
import { BODY, type Data } from './content.js'

const TAG = /<\/?(?:script|style)\b[\s\S]*?(?:<\/(?:script|style)\s*>|(?![\s\S]))|<\/?(?:iframe|object|embed|applet|frame|frameset|base|meta|link|svg|math|form|noscript|template|portal)\b(?:"[^"]*"|'[^']*'|[^>"'])*>?/gi
// Not only inside a tag: where a tag ends depends on who reads it.
const HANDLER = /(?<![a-z0-9])on[a-z]{3,}\s*=.*/gi
const URL_SCHEME = /(?:(?<![\s\S])|[="'<]|\]\(<?|\]:)\s*(?:javascript|vbscript|data:text\/html)\s*[:;,].*/gi
const ESM = /^(?:import|export)\b[\s\S]*?(?=\r?\n[ \t]*\r?\n|(?![\s\S]))/gm

const NAMED: Record<string, string> = { colon: ':', tab: '', newline: '', lpar: '(', quot: '"', apos: "'", lt: '<', gt: '>', amp: '&', equals: '=' }
const char = (n: number) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '')

/** An address as a browser reads it: entities and Markdown escapes resolved, invisible characters gone. */
const resolved = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);?|&#(\d+);?|&([a-z]+);/gi, (all, hex, dec, name) => (hex ? char(parseInt(hex, 16)) : dec ? char(Number(dec)) : (NAMED[name.toLowerCase()] ?? all)))
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/(?<=[a-z])[\t\r\n]+(?=[a-z:])|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gi, '')

/** Everything between { and }, and what comes before a } that closes nothing. "\{" is just a character. */
function expressions(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let from = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && !depth) i++
    else if (text[i] === '{' && !depth++) from = i
    else if (text[i] === '}') {
      if (depth) depth--
      if (!depth) {
        out.push(text.slice(from, i + 1))
        from = i + 1
      }
    }
  }
  if (depth) out.push(text.slice(from))
  return out
}

function codeIn(text: string, mdx: boolean): string[] {
  const all = (re: RegExp, s = text) => [...s.matchAll(re)].map((m) => m[0].trim())
  return [...all(TAG), ...(/<[a-z]/i.test(text) ? all(HANDLER) : []), ...all(URL_SCHEME, resolved(text)), ...(mdx ? [...all(ESM), ...expressions(text)] : [])]
}

/** Code in `after` that was not in `before`. What a developer put there may stay, as long as it does not change. */
export function newCode(format: Format, before: Data | null, after: Data): { field: string; code: string }[] {
  const out: { field: string; code: string }[] = []
  const compare = (a: string, b: unknown, field: string) => {
    if (a === b) return
    const mdx = format === 'mdx' && field === BODY
    const known = typeof b === 'string' ? codeIn(b, mdx) : []
    for (const code of codeIn(a, mdx)) {
      const at = known.indexOf(code)
      if (at < 0) out.push({ field, code: code.length > 80 ? `${code.slice(0, 80)}…` : code })
      else known.splice(at, 1)
    }
  }
  const walk = (a: unknown, b: unknown, path: string) => {
    if (typeof a === 'string') compare(a, b, path)
    else if (a && typeof a === 'object')
      for (const [k, v] of Object.entries(a)) {
        const had = b && typeof b === 'object' && Object.hasOwn(b, k)
        const field = path ? `${path}.${k}` : k
        if (!had) compare(k, undefined, field)
        walk(v, had ? (b as Data)[k] : undefined, field)
      }
  }
  walk(after, before, '')
  return out
}
