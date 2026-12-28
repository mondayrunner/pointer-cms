// The hosted version: one address (/mcp) for every agent that speaks MCP over HTTP, also agents that run in the
// cloud or on a phone.
//
// People sign in with GitHub. The Worker keeps no GitHub key of its own: every request uses the token of the person who
// asked, so GitHub decides which repositories they reach, and every change carries their name.
import { AuthorizationError, OAuthError, OAuthProvider, authorizationErrorRedirect, type ConsentDescription, type OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { Cms } from '../src/cms.js'
import { createServer } from '../src/mcp.js'
import { GitHubSource } from '../src/source/github.js'
import { consentPage, homePage, messagePage } from './pages.js'
import { base64url, beginSignIn, endSignIn, isReviewState, random, reviewAddress, reviewScreen, startSession } from './review.js'

interface Env {
  OAUTH_KV: KVNamespace
  OAUTH_PROVIDER: OAuthHelpers
  GITHUB_REPOS: string
  GITHUB_CLIENT_ID: string
  GITHUB_CLIENT_SECRET: string
}

interface Props extends Record<string, unknown> {
  login: string
  /** The sites this person could write to when they signed in. Others are not named to them. */
  sites: string[]
  githubToken: string
  githubRefreshToken?: string
}

const SCOPE = 'content'
const EIGHT_HOURS = 8 * 3600
const repos = (env: Env) => (env.GITHUB_REPOS ?? '').split(',').map((r) => r.trim()).filter(Boolean)

// ------------------------------------------------------------------ MCP

const mcp = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const { githubToken, sites: allowed } = (ctx as ExecutionContext & { props: Props }).props
    const sites = Object.fromEntries(repos(env).filter((r) => allowed.includes(r)).map((r) => [r, new Cms(new GitHubSource(r, githubToken))]))
    return createMcpHandler(() => createServer({ sites, approveAt: (site, draft, summary) => reviewAddress(new URL(request.url).origin, site, draft, summary) }), { responseMode: 'json' }).fetch(request)
  },
}

// ------------------------------------------------------------------ GitHub sign-in

interface GitHubToken {
  access_token: string
  refresh_token?: string
  expires_in?: number
}

async function githubToken(env: Env, params: Record<string, string>): Promise<GitHubToken> {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'pointer-cms' },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, ...params }),
  }).catch(() => null)
  const body = (await res?.json().catch(() => null)) as (Partial<GitHubToken> & { error?: string }) | null
  if (body?.access_token) return body as GitHubToken
  // The person took the access away, or the refresh token is too old: signing in again is the only way.
  if (body?.error === 'bad_refresh_token' || body?.error === 'bad_verification_code') throw new OAuthError('invalid_grant', { description: 'GitHub access ended. Connect again.' })
  console.error('[pointer-cms] GitHub token endpoint', res?.status, body?.error)
  throw new OAuthError('temporarily_unavailable', { description: 'GitHub is not answering right now', statusCode: 503 })
}

// Ask for a new token well before GitHub's own ends.
const lifetime = (t: GitHubToken) => Math.max(60, (t.expires_in ?? EIGHT_HOURS) - 600)

const html = (body: string, status = 200, headers = new Headers()) => {
  headers.set('content-type', 'text/html; charset=utf-8')
  headers.set('x-content-type-options', 'nosniff')
  headers.set('referrer-policy', 'no-referrer')
  if (!headers.has('content-security-policy')) headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
  return new Response(body, { status, headers })
}
const redirect = (to: string, headers: Headers) => {
  headers.set('location', to)
  return new Response(null, { status: 302, headers })
}

async function showConsent(request: Request, env: Env) {
  const auth = await env.OAUTH_PROVIDER.parseAuthRequest(request)
  const details: ConsentDescription = await env.OAUTH_PROVIDER.describeConsent(auth)
  const consent = await env.OAUTH_PROVIDER.beginConsent(auth)
  return html(consentPage(details, consent.handle), 200, consent.headers)
}

async function answerConsent(request: Request, env: Env) {
  const form = await request.formData()
  const handle = String(form.get('handle') ?? '')
  if (form.get('decision') !== 'allow') {
    const denied = await env.OAUTH_PROVIDER.denyConsent(request, handle)
    return new Response(null, { status: 302, headers: denied.headers })
  }
  const approved = await env.OAUTH_PROVIDER.approveConsent(request, handle, { scope: [SCOPE] })
  const verifier = random()
  const { state, headers } = await env.OAUTH_PROVIDER.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers })
  return redirect(await gitHubAddress(request, env, state, verifier), headers)
}

async function gitHubAddress(request: Request, env: Env, state: string, verifier: string) {
  const to = new URL('https://github.com/login/oauth/authorize')
  to.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: new URL('/callback', request.url).href,
    state,
    code_challenge: base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
    code_challenge_method: 'S256',
  }).toString()
  return to.href
}

/** The person behind a GitHub token, and the sites here that they may change. */
async function whoIs(env: Env, token: string) {
  const access = await Promise.all(repos(env).map(async (repo) => ({ repo, ...(await new GitHubSource(repo, token).access()) })))
  return { login: access[0]?.login, sites: access.filter((a) => a.role !== 'none' && a.role !== 'read').map((a) => a.repo) }
}

const noAccess = (login: string | null | undefined, headers: Headers) =>
  html(messagePage('No access', `The GitHub account ${login ?? ''} may not change any of the sites here. Ask the owner of the repository to give you write access, and to install the GitHub App on it.`), 403, headers)

async function finish(request: Request, env: Env) {
  const { request: auth, data, headers } = await env.OAUTH_PROVIDER.finishUpstream<{ verifier: string }>(request)
  const code = new URL(request.url).searchParams.get('code')
  if (!code) return redirect(authorizationErrorRedirect(auth, 'access_denied'), headers)

  const token = await githubToken(env, { code, code_verifier: data.verifier, redirect_uri: new URL('/callback', request.url).href })
  const { login, sites } = await whoIs(env, token.access_token)
  if (!login || !sites.length) return noAccess(login, headers)

  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: auth,
    userId: login,
    metadata: {},
    scope: auth.scope,
    // Encrypted by the library with a key that only the holder of the Pointer CMS token has.
    props: { login, sites, githubToken: token.access_token, githubRefreshToken: token.refresh_token, githubLifetime: lifetime(token) },
  })
  return redirect(redirectTo, headers)
}

// ------------------------------------------------------------------ approval screen

async function finishReviewSignIn(request: Request, env: Env) {
  const started = endSignIn(request)
  if (!started) return html(messagePage('That did not work', 'This sign-in expired or was opened in another browser.', '/review'), 400)
  const headers = new Headers({ 'set-cookie': started.cookie })
  const code = new URL(request.url).searchParams.get('code')
  if (!code) return redirect('/review', headers)
  const token = await githubToken(env, { code, code_verifier: started.verifier, redirect_uri: new URL('/callback', request.url).href })
  const { login, sites } = await whoIs(env, token.access_token)
  if (!login || !sites.length) return noAccess(login, headers)
  headers.append('set-cookie', await startSession(env.OAUTH_KV, { login, sites, githubToken: token.access_token }, lifetime(token)))
  return redirect(started.to, headers)
}

async function review(request: Request, env: Env) {
  if (new URL(request.url).pathname === '/review/sign-in') {
    const { state, verifier, cookie } = beginSignIn(request)
    return redirect(await gitHubAddress(request, env, state, verifier), new Headers({ 'set-cookie': cookie }))
  }
  const { body, status, cookie, to } = await reviewScreen(request, env.OAUTH_KV, (site, token) => new Cms(new GitHubSource(site, token)))
  const headers = new Headers({ 'cache-control': 'no-store', ...(cookie ? { 'set-cookie': cookie } : {}) })
  return to ? redirect(to, headers) : html(body, status, headers)
}

const site = {
  async fetch(request: Request, env: Env) {
    const { pathname, origin, searchParams } = new URL(request.url)
    try {
      if (pathname === '/' && request.method === 'GET') return html(homePage(`${origin}/mcp`, !!env.GITHUB_CLIENT_ID && !!env.GITHUB_CLIENT_SECRET && repos(env).length > 0))
      if (pathname === '/authorize' && request.method === 'GET') return await showConsent(request, env)
      if (pathname === '/authorize' && request.method === 'POST') return await answerConsent(request, env)
      if (pathname === '/callback' && request.method === 'GET') return await (isReviewState(searchParams.get('state')) ? finishReviewSignIn : finish)(request, env)
      if ((pathname === '/review' || pathname.startsWith('/review/')) && (request.method === 'GET' || request.method === 'POST')) return await review(request, env)
    } catch (e) {
      if (e instanceof AuthorizationError || e instanceof OAuthError) return html(messagePage('That did not work', 'This sign-in expired or was opened in another browser. Go back to your agent and connect again.'), 400)
      console.error('[pointer-cms]', e)
      return html(messagePage('That did not work', 'Something went wrong in Pointer CMS itself. Try again, or connect again from your agent.'), 500)
    }
    return html(messagePage('Not found', 'There is no page here.'), 404)
  },
}

// ------------------------------------------------------------------ OAuth for the agents

function provider(origin: string) {
  return new OAuthProvider<Env>({
    apiRoute: '/mcp',
    apiHandler: mcp as never,
    defaultHandler: site as never,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/token',
    clientRegistrationEndpoint: '/register',
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE, 'offline_access'],
    requiredScopes: [SCOPE],
    resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: 'Pointer CMS' },
    refreshTokenIdleTTL: 30 * 24 * 3600,
    async tokenExchangeCallback({ grantType, props, env }) {
      const { githubLifetime, ...p } = props as Props & { githubLifetime?: number }
      if (grantType === 'authorization_code') return { newProps: p, accessTokenTTL: githubLifetime }
      // Tokens of a GitHub App that never expire come without a refresh token.
      if (grantType !== 'refresh_token' || !p.githubRefreshToken) return
      const t = await githubToken(env as Env, { grant_type: 'refresh_token', refresh_token: p.githubRefreshToken })
      return { newProps: { ...p, githubToken: t.access_token, githubRefreshToken: t.refresh_token ?? p.githubRefreshToken }, accessTokenTTL: lifetime(t) }
    },
  })
}

const providers = new Map<string, OAuthProvider<Env>>()

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const { origin } = new URL(request.url)
    let p = providers.get(origin)
    if (!p) providers.set(origin, (p = provider(origin)))
    return p.fetch(request, env, ctx)
  },
}
