// The approval screen: the drafts, what each one changes, a preview, and the button that puts it live.
//
// An agent has a token for /mcp and cannot open this screen with it. A person signs in here with GitHub in the browser.
// So on the hosted version it is a person who publishes, and not an agent that says a person agreed.
import { CmsError } from '../src/errors.js'
import type { Cms } from '../src/cms.js'
import { draftPage, listPage, publishedPage } from './review-pages.js'
import { messagePage, signInPage } from './pages.js'

export interface Session {
  login: string
  sites: string[]
  githubToken: string
}

interface Stored {
  iv: string
  data: string
}

const COOKIE = '__Host-pointer-review'
const LOGIN_COOKIE = '__Host-pointer-review-login'
const STATE = 'review.'
const encoder = new TextEncoder()

export const base64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fromBase64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
export const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)))
const digest = (purpose: string, id: string) => crypto.subtle.digest('SHA-256', encoder.encode(`${purpose}:${id}`))

const setCookie = (name: string, value: string, seconds: number) => `${name}=${value}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Lax`
function cookie(request: Request, name: string) {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return v.join('=')
  }
  return ''
}

// ------------------------------------------------------------------ session

// The cookie holds a random id. Storage has only its hash, and the session encrypted with a key made from that id.
const key = async (id: string) => crypto.subtle.importKey('raw', await digest('key', id), 'AES-GCM', false, ['encrypt', 'decrypt'])
const place = async (id: string) => `review-session:${base64url(await digest('place', id))}`

export async function startSession(kv: KVNamespace, session: Session, seconds: number) {
  const id = random()
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(id), encoder.encode(JSON.stringify(session)))
  await kv.put(await place(id), JSON.stringify({ iv: base64url(iv), data: base64url(data) } satisfies Stored), { expirationTtl: seconds })
  return setCookie(COOKIE, id, seconds)
}

async function readSession(kv: KVNamespace, request: Request): Promise<{ id: string; session: Session } | null> {
  const id = cookie(request, COOKIE)
  if (!id) return null
  const stored = await kv.get<Stored>(await place(id), 'json')
  if (!stored) return null
  const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64url(stored.iv) }, await key(id), fromBase64url(stored.data))
  return { id, session: JSON.parse(new TextDecoder().decode(data)) as Session }
}

// ------------------------------------------------------------------ sign-in

/** Only a page of this screen, never another address. */
const safePath = (to: string | null) => (to && /^\/review(\/[\w.-]+){0,3}(\?summary=[\w.%~+-]*)?$/.test(to) ? to : '/review')

export const isReviewState = (state: string | null) => !!state?.startsWith(STATE)

export function beginSignIn(request: Request) {
  const [state, verifier] = [STATE + random(), random()]
  const to = safePath(new URL(request.url).searchParams.get('to'))
  return { state, verifier, cookie: setCookie(LOGIN_COOKIE, [state, verifier, base64url(encoder.encode(to))].join('~'), 600) }
}

/** The sign-in must end in the browser where it started. */
export function endSignIn(request: Request) {
  const [state, verifier, to] = cookie(request, LOGIN_COOKIE).split('~')
  if (!state || !verifier || !to || state !== new URL(request.url).searchParams.get('state')) return null
  return { verifier, to: safePath(new TextDecoder().decode(fromBase64url(to))), cookie: setCookie(LOGIN_COOKIE, '', 0) }
}

// ------------------------------------------------------------------ pages

export const reviewAddress = (origin: string, site: string, draft: string, summary?: string) => `${origin}/review/${site}/${draft}${summary ? `?summary=${encodeURIComponent(summary.slice(0, 200)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}` : ''}`

type Page = { body: string; status?: number; cookie?: string; to?: string }

export async function reviewScreen(request: Request, kv: KVNamespace, cmsFor: (site: string, token: string) => Cms): Promise<Page> {
  const url = new URL(request.url)
  const found = await readSession(kv, request)
  if (!found) return { body: signInPage(`/review/sign-in?to=${encodeURIComponent(safePath(url.pathname + url.search))}`), status: request.method === 'GET' ? 200 : 401 }
  const { id, session } = found
  // Goes along in every form. Another site can send a form here, but cannot know this value.
  const proof = base64url(await digest('form', id))

  let form: FormData | null = null
  if (request.method === 'POST') {
    form = await request.formData()
    if (form.get('proof') !== proof) return { body: messagePage('That did not work', 'This form is from an earlier sign-in. Open the draft again.'), status: 403 }
  }

  if (url.pathname === '/review/sign-out') {
    if (!form) return { body: '', to: '/review' }
    await kv.delete(await place(id))
    return { body: '', to: '/review', cookie: setCookie(COOKIE, '', 0) }
  }

  if (url.pathname === '/review') {
    const sites = await Promise.all(
      session.sites.map(async (site) => {
        try {
          return { site, drafts: await cmsFor(site, session.githubToken).drafts() }
        } catch (e) {
          if (!(e instanceof CmsError)) throw e
          return { site, drafts: [], problem: e.message }
        }
      }),
    )
    return { body: listPage(sites, session.login, proof) }
  }

  const [, owner, repo, draft] = /^\/review\/([\w.-]+)\/([\w.-]+)\/([a-z0-9-]+)$/.exec(url.pathname) ?? []
  const site = `${owner}/${repo}`
  if (!draft || !session.sites.includes(site)) return { body: messagePage('Not found', 'There is no draft here that you can see.'), status: 404 }

  const cms = cmsFor(site, session.githubToken)
  const who = { site, login: session.login, proof }
  try {
    if (!form) return { body: draftPage({ ...who, review: await cms.review(draft), info: await cms.publishing(), summary: url.searchParams.get('summary') ?? '' }) }
    // The version makes sure that what goes live is what was on the screen.
    const version = String(form.get('version') ?? '')
    if (!version) return { body: messagePage('That did not work', 'Open the draft again.'), status: 400 }
    const done = await cms.publish(draft, String(form.get('summary') ?? '').slice(0, 200) || undefined, version)
    return { body: publishedPage({ ...who, draft, done }) }
  } catch (e) {
    if (!(e instanceof CmsError)) throw e
    return { body: messagePage(form ? 'Not published' : 'This draft cannot be shown', e.message, '/review'), status: 409 }
  }
}
