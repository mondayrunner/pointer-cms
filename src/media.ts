import { CmsError } from './errors.js'

const MAX_BYTES = 10 * 1024 * 1024

/** The type is read from the bytes, never from the name. No SVG: it can carry scripts. */
export function imageType(b: Uint8Array): 'jpg' | 'png' | 'gif' | 'webp' | 'avif' | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to))
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png'
  if (ascii(0, 4) === 'GIF8') return 'gif'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp'
  if (ascii(4, 8) === 'ftyp' && /^avi[fs]/.test(ascii(8, 12))) return 'avif'
  return null
}

export function decodeImage(base64: string): Uint8Array {
  if (base64.length > MAX_BYTES * 1.4) throw tooBig()
  try {
    return Uint8Array.from(atob(base64.replace(/^data:[^,]*,/, '')), (c) => c.charCodeAt(0))
  } catch {
    throw new CmsError('The image data is not valid base64.')
  }
}

const tooBig = () => new CmsError('The image is larger than 10 MB. Make it smaller first.')

function assertPublic(url: URL) {
  const host = url.hostname
  if (url.protocol !== 'https:' || url.port || url.username || host.startsWith('[') || /^[\d.]+$/.test(host) || !host.includes('.') || /\.(local|localhost|internal|lan|home|arpa)$/.test(host))
    throw new CmsError('Images can only come from a public https address.')
}

export async function downloadImage(address: string): Promise<Uint8Array> {
  if (!URL.canParse(address)) throw new CmsError(`"${address}" is not a web address.`)
  let url = new URL(address)
  for (let hop = 0; hop < 4; hop++) {
    assertPublic(url)
    const res = await fetch(url, { redirect: 'manual', headers: { 'user-agent': 'pointer-cms' }, signal: AbortSignal.timeout(15_000) }).catch(() => {
      throw new CmsError(`I could not reach ${url.hostname}.`)
    })
    const next = res.status >= 300 && res.status < 400 && res.headers.get('location')
    if (next) {
      url = new URL(next, url)
      continue
    }
    if (!res.ok || !res.body) throw new CmsError(`${url.hostname} answered ${res.status} for that image.`)
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length
      if (size > MAX_BYTES) throw tooBig()
      chunks.push(chunk)
    }
    const out = new Uint8Array(size)
    let at = 0
    for (const c of chunks) {
      out.set(c, at)
      at += c.length
    }
    return out
  }
  throw new CmsError('That address redirects too many times.')
}
