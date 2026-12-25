// How Claude connects: the hosted version with the full sign-in, in the real Workers runtime, and the local one.
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Miniflare, Response as WorkerResponse, convertV4MiniflareOptions } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeGitHub } from './fake-github.js'
import { FILES, Repo } from './repo.js'

const CLI = resolve('dist/cli.js')
const textOf = (r: any) => r.content[0].text as string

describe('the hosted version', () => {
  const ORIGIN = 'https://cms.example'
  const CALLBACK = 'https://claude.ai/api/mcp/auth_callback'
  const repo = new Repo()
  const github = new FakeGitHub(repo)
  let mf: Miniflare
  const call = (path: string, init: RequestInit = {}) => mf.dispatchFetch(new URL(path, ORIGIN).href, { redirect: 'manual', ...init } as never) as unknown as Promise<Response>
  const form = (data: Record<string, string>, headers = {}) => ({ method: 'POST', body: new URLSearchParams(data).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } })

  beforeAll(async () => {
    mf = new Miniflare(convertV4MiniflareOptions({
      modules: [{ type: 'ESModule', path: 'index.js', contents: readFileSync('.worker/index.js', 'utf8') }],
      compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      kvNamespaces: ['OAUTH_KV'],
      bindings: { GITHUB_REPOS: 'acme/bakery, acme/secret-client', GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'shh' },
      // Everything the Worker sends out arrives here.
      outboundService: async (r) => {
        const res = await github.fetch(new Request(r.url, { method: r.method, headers: [...r.headers] as [string, string][], body: r.body ? await r.text() : undefined }))
        return new WorkerResponse(res.status === 204 ? null : await res.arrayBuffer(), { status: res.status, headers: [...res.headers] as [string, string][] })
      },
    }))
    await mf.ready
  })
  afterAll(() => mf?.dispose())

  async function start() {
    const reg = (await (await call('/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude <b>', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' }) })).json()) as { client_id: string }
    const verifier = randomBytes(32).toString('base64url')
    const query = new URLSearchParams({
      response_type: 'code', client_id: reg.client_id, redirect_uri: CALLBACK, state: 'xyz', scope: 'content offline_access', resource: `${ORIGIN}/mcp`,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    })
    const page = await call(`/authorize?${query}`)
    const html = await page.text()
    const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    return { client: reg.client_id, verifier, page, html, cookie, handle: /name="handle" value="([^"]+)"/.exec(html)![1]! }
  }
  async function signIn() {
    const s = await start()
    const allowed = await call('/authorize', form({ handle: s.handle, decision: 'allow' }, { cookie: s.cookie }))
    const github = new URL(allowed.headers.get('location')!)
    const cookie = allowed.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    const back = await call(`/callback?code=code&state=${encodeURIComponent(github.searchParams.get('state')!)}`, { headers: { cookie } })
    return { ...s, github, back }
  }
  const token = async (data: Record<string, string>) => (await call('/token', form(data))).json() as Promise<{ access_token: string; refresh_token: string; expires_in: number; error?: string }>
  const connect = async (accessToken: string) => {
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: ((u: string, i: RequestInit) => call(String(u), { ...i, headers: { ...Object.fromEntries(new Headers(i.headers)), authorization: `Bearer ${accessToken}` } })) as never }))
    return client
  }

  it('tells Claude where to sign in', async () => {
    const res = await call('/mcp', { method: 'POST', body: '{}' })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`)
    expect(await (await call('/.well-known/oauth-protected-resource/mcp')).json()).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] })
    expect(await (await call('/.well-known/oauth-authorization-server')).json()).toMatchObject({ code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: expect.arrayContaining(['none']) })
    expect(await (await call('/')).text()).toContain(`${ORIGIN}/mcp`)
  })

  it('asks first, safely', async () => {
    const s = await start()
    expect(s.page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(s.html).toContain('claude.ai')
    expect(s.html).not.toContain('<b>')
    expect(s.html).not.toContain('secret-client')
    expect((await call('/authorize', form({ handle: s.handle, decision: 'allow' }))).status).toBe(400) // another browser
    const denied = await call('/authorize', form({ handle: s.handle, decision: 'deny' }, { cookie: s.cookie }))
    expect(denied.headers.get('location')).toContain('error=access_denied')
    expect((await call('/callback?code=code&state=made-up')).status).toBe(400)
  })

  it('signs in with GitHub and lets Claude edit and publish', async () => {
    const s = await signIn()
    expect(s.github.host).toBe('github.com')
    expect(s.github.searchParams.get('code_challenge_method')).toBe('S256')
    expect(s.github.searchParams.has('scope')).toBe(false)
    const to = new URL(s.back.headers.get('location')!)
    expect(to.origin + to.pathname).toBe(CALLBACK)
    const t = await token({ grant_type: 'authorization_code', code: to.searchParams.get('code')!, redirect_uri: CALLBACK, client_id: s.client, code_verifier: s.verifier, resource: `${ORIGIN}/mcp` })
    expect(t.expires_in).toBeGreaterThan(7 * 3600)

    const claude = await connect(t.access_token)
    const { tools } = await claude.listTools()
    expect(tools).toHaveLength(16)
    // Only one of the two sites is this person's, so there is no choice to make and the other is not named.
    expect(JSON.stringify(tools)).not.toContain('secret-client')
    expect(claude.getInstructions()).toContain('Publish only when the person asks')
    await claude.callTool({ name: 'update_entry', arguments: { draft: 'hi', collection: 'posts', slug: 'hello', fields: { title: 'From Claude' } } })
    expect(textOf(await claude.callTool({ name: 'review_draft', arguments: { draft: 'hi' } }))).toContain('From Claude')
    await claude.callTool({ name: 'publish_draft', arguments: { draft: 'hi' } })
    expect(repo.show('content/posts/hello.md')).toContain('title: From Claude')
    const refused = await claude.callTool({ name: 'update_entry', arguments: { draft: 'hi', collection: 'home', slug: 'home', fields: { price: 1 } } })
    expect(refused).toMatchObject({ isError: true })
    expect(textOf(refused)).toContain('locked')

    const r = await token({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: s.client })
    expect(github.refreshes).toBe(1)
    expect(textOf(await (await connect(r.access_token)).callTool({ name: 'site_info', arguments: {} }))).toContain('Harbour Bakery')

    github.refreshes = 99 // GitHub took the access away
    expect((await token({ grant_type: 'refresh_token', refresh_token: r.refresh_token, client_id: s.client })).error).toBe('invalid_grant')
    github.refreshes = 0
    github.tokens = new Set(['good'])
  })

  it('refuses someone without write access', async () => {
    github.permissions = { pull: true }
    const { back } = await signIn()
    github.permissions = { pull: true, push: true }
    expect(back.status).toBe(403)
    expect(await back.text()).toContain('may not change any of the sites')
  })
})

describe('the local version', () => {
  it('works over stdio', async () => {
    const repo = new Repo()
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--dir', repo.dir], stderr: 'ignore' }))
    expect(textOf(await client.callTool({ name: 'list_entries', arguments: { collection: 'posts' } }))).toContain('"hello"')
    expect((await client.listPrompts()).prompts[0]!.name).toBe('interview')
    await client.close()
  })

  it('sets itself up from the content that is there, and checks it', () => {
    const repo = new Repo({}, { ...FILES, 'README.md': '# x', 'content/pages/about.md': '---\ntitle: About\n---\nUs' })
    repo.git('rm', '-q', 'pointer.config.json')
    const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo.dir, encoding: 'utf8' })
    const made = run('init')
    expect(made.stderr).toBe('')
    const config = JSON.parse(readFileSync(join(repo.dir, 'pointer.config.json'), 'utf8'))
    expect(Object.keys(config.collections).sort()).toEqual(['about', 'home', 'posts', 'sam'])
    expect(config.collections.posts).toMatchObject({ path: 'content/posts', fields: { title: { required: true }, date: { type: 'date' } } })
    expect(config.collections.home.fields.price).toEqual({ type: 'number', locked: true })
    expect(run('init').stderr).toContain('already exists')

    config.branch = 'main'
    writeFileSync(join(repo.dir, 'pointer.config.json'), JSON.stringify(config))
    repo.git('add', '-A')
    repo.git('commit', '-q', '-m', 'settings')
    repo.git('branch', '-f', 'main')
    expect(run('check')).toMatchObject({ status: 0, stdout: expect.stringContaining('in order') })
    repo.push({ 'content/posts/hello.md': '---\ntitle: ""\ndate: nope\n---\n' })
    expect(run('check')).toMatchObject({ status: 1, stdout: expect.stringContaining('2 blocking') })
    expect(execFileSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' })).toContain('pointer-cms init')
  })
})
