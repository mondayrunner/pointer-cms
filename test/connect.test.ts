// How agents connect: the hosted version with the full sign-in, in the real Workers runtime, and the local one.
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Miniflare, Response as WorkerResponse, convertV4MiniflareOptions } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Cms } from '../src/cms.js'
import { GitSource } from '../src/source/git.js'
import { FakeGitHub } from './fake-github.js'
import { FILES, Repo } from './repo.js'

const CLI = resolve('dist/cli.js')
const textOf = (r: any) => r.content[0].text as string

describe('the hosted version', () => {
  const ORIGIN = 'https://cms.example'
  const CALLBACK = 'https://agent.example/oauth/callback'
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

  async function start({ register = [CALLBACK], callback = CALLBACK, bare = false } = {}) {
    const reg = (await (await call('/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Agent <b>', redirect_uris: register, token_endpoint_auth_method: 'none' }) })).json()) as { client_id: string }
    const verifier = randomBytes(32).toString('base64url')
    const query = new URLSearchParams({
      response_type: 'code', client_id: reg.client_id, redirect_uri: callback, state: 'xyz', ...(bare ? {} : { scope: 'content offline_access', resource: `${ORIGIN}/mcp` }),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    })
    const page = await call(`/authorize?${query}`)
    const html = await page.text()
    const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    return { client: reg.client_id, verifier, page, html, cookie, handle: /name="handle" value="([^"]+)"/.exec(html)![1]! }
  }
  async function signIn(as?: Parameters<typeof start>[0]) {
    const s = await start(as)
    const allowed = await call('/authorize', form({ handle: s.handle, decision: 'allow' }, { cookie: s.cookie }))
    const github = new URL(allowed.headers.get('location')!)
    const cookie = allowed.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    const back = await call(`/callback?code=code&state=${encodeURIComponent(github.searchParams.get('state')!)}`, { headers: { cookie } })
    return { ...s, github, back }
  }
  /** Signs a person in to the approval screen, in a browser. */
  async function openReview(path: string) {
    const start = await call(`/review/sign-in?to=${encodeURIComponent(path)}`)
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!
    const back = await call(`/callback?code=code&state=${state}`, { headers: { cookie: start.headers.getSetCookie()[0]!.split(';')[0]! } })
    const cookies = back.headers.getSetCookie()
    for (const c of cookies) expect(c).toMatch(/^__Host-.*; Secure; HttpOnly; SameSite=Lax$/)
    return { status: back.status, to: back.headers.get('location'), cookie: cookies.map((c) => c.split(';')[0]).join('; ') }
  }
  const fieldsOf = (html: string) => Object.fromEntries([...html.slice(html.indexOf('class="approve"')).matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]))
  const token = async (data: Record<string, string>) => (await call('/token', form(data))).json() as Promise<{ access_token: string; refresh_token: string; expires_in: number; error?: string }>
  const connect = async (accessToken: string) => {
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: ((u: string, i: RequestInit) => call(String(u), { ...i, headers: { ...Object.fromEntries(new Headers(i.headers)), authorization: `Bearer ${accessToken}` } })) as never }))
    return client
  }

  it('tells an agent where to sign in', async () => {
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
    expect(s.html).toContain('agent.example')
    expect(s.html).not.toContain('<b>')
    expect(s.html).not.toContain('secret-client')
    expect((await call('/authorize', form({ handle: s.handle, decision: 'allow' }))).status).toBe(400) // another browser
    const denied = await call('/authorize', form({ handle: s.handle, decision: 'deny' }, { cookie: s.cookie }))
    expect(denied.headers.get('location')).toContain('error=access_denied')
    expect((await call('/callback?code=code&state=made-up')).status).toBe(400)
  })

  it('signs in with GitHub and lets an agent edit and publish', async () => {
    const s = await signIn()
    expect(s.github.host).toBe('github.com')
    expect(s.github.searchParams.get('code_challenge_method')).toBe('S256')
    expect(s.github.searchParams.has('scope')).toBe(false)
    const to = new URL(s.back.headers.get('location')!)
    expect(to.origin + to.pathname).toBe(CALLBACK)
    const t = await token({ grant_type: 'authorization_code', code: to.searchParams.get('code')!, redirect_uri: CALLBACK, client_id: s.client, code_verifier: s.verifier, resource: `${ORIGIN}/mcp` })
    expect(t.expires_in).toBeGreaterThan(7 * 3600)

    const agent = await connect(t.access_token)
    const { tools } = await agent.listTools()
    expect(tools).toHaveLength(16)
    // Only one of the two sites is this person's, so there is no choice to make and the other is not named.
    expect(JSON.stringify(tools)).not.toContain('secret-client')
    expect(agent.getInstructions()).toContain('only when the person asks')
    await agent.callTool({ name: 'update_entry', arguments: { draft: 'hi', collection: 'posts', slug: 'hello', fields: { title: 'From the agent' } } })
    expect(textOf(await agent.callTool({ name: 'review_draft', arguments: { draft: 'hi' } }))).toContain('From the agent')
    const { version } = JSON.parse(textOf(await agent.callTool({ name: 'review_draft', arguments: { draft: 'hi' } })))
    expect(await agent.callTool({ name: 'publish_draft', arguments: { draft: 'hi' } })).toMatchObject({ isError: true }) // not without a review
    expect(textOf(await agent.callTool({ name: 'site_info', arguments: {} }))).toContain('publish_draft gives a link')
    // The agent cannot publish: it gets the address where the person does.
    const asked = JSON.parse(textOf(await agent.callTool({ name: 'publish_draft', arguments: { draft: 'hi', version, summary: "It's (new) & better" } })))
    expect(asked).toMatchObject({ live: false, approve_at: `${ORIGIN}/review/acme/bakery/hi?summary=It%27s%20%28new%29%20%26%20better` })
    expect(repo.show('content/posts/hello.md')).not.toContain('From the agent')

    const path = asked.approve_at.slice(ORIGIN.length)
    expect(await (await call(path, { headers: { authorization: `Bearer ${t.access_token}` } })).text()).toContain('Sign in with GitHub')
    const { cookie, to: opened } = await openReview(path)
    expect(opened).toBe(path)
    const html = await (await call(path, { headers: { cookie } })).text()
    expect(html).toContain('<del>Hello</del>')
    expect(html).toContain('<ins>From the agent</ins>')
    expect(html).toContain('value="It&#39;s (new) &#38; better"')
    expect(html).toContain('href="https://pointer-hi.bakery.pages.dev/news/hello"')
    const done = await call(path, form({ ...fieldsOf(html), summary: 'A new title' }, { cookie }))
    expect(await done.text()).toContain('<h1>Published</h1>')
    expect(repo.show('content/posts/hello.md')).toContain('title: From the agent')
    expect(repo.git('log', '-1', '--format=%s', 'main')).toBe('A new title')
    const refused = await agent.callTool({ name: 'update_entry', arguments: { draft: 'hi', collection: 'home', slug: 'home', fields: { price: 1 } } })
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

  it('lets only the person who signed in publish, and only what was on the screen', async () => {
    const bakery = new Cms(new GitSource(repo.dir))
    await bakery.updateEntry('safe', 'posts', 'bread', { title: '<img src=x>Rye', body: 'Rye and wheat.' })
    const path = '/review/acme/bakery/safe'
    const { cookie } = await openReview(path)

    const list = await (await call('/review', { headers: { cookie } })).text()
    expect(list).toContain('href="/review/acme/bakery/safe"')
    expect(list).not.toContain('secret-client')
    expect((await call('/review/acme/secret-client/safe', { headers: { cookie } })).status).toBe(404)

    const page = await call(path, { headers: { cookie } })
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
    const html = await page.text()
    expect(html).not.toContain('<img')
    expect(html).toContain('Rye and <del>spelt.</del><ins>wheat.</ins>')
    const fields = fieldsOf(html)

    expect((await call(path, form(fields))).status).toBe(401) // no session
    expect((await call(path, form({ ...fields, proof: 'made-up' }, { cookie }))).status).toBe(403) // a form on another site
    expect((await call(path, form({ ...fields, version: '' }, { cookie }))).status).toBe(400)
    await bakery.updateEntry('safe', 'posts', 'bread', { title: 'Added later' })
    const late = await call(path, form(fields, { cookie }))
    expect(late.status).toBe(409)
    expect(await late.text()).toContain('changed after the version you reviewed')
    expect(repo.show('content/posts/bread.md')).toContain('title: Bread')

    await bakery.updateEntry('safe', 'posts', 'bread', { title: '[TODO]' })
    const blocked = await (await call(path, { headers: { cookie } })).text()
    expect(blocked).toContain('still has a placeholder')
    expect(blocked).not.toContain('Put it live')

    expect((await call('/review/sign-out', { headers: { cookie } })).status).toBe(302)
    expect(await (await call('/review', { headers: { cookie } })).text()).toContain('Drafts that wait')
    await call('/review/sign-out', form({ proof: fields.proof! }, { cookie }))
    expect(await (await call('/review', { headers: { cookie } })).text()).toContain('Sign in with GitHub')
    await bakery.discard('safe')
  })

  it('signs in to the approval screen in one browser, and only to a page of its own', async () => {
    const start = await call('/review/sign-in?to=https://evil.example/review')
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!
    expect((await call(`/callback?code=code&state=${state}`)).status).toBe(400) // another browser
    expect((await openReview('//evil.example')).to).toBe('/review')
    github.permissions = { pull: true }
    const refused = await openReview('/review')
    github.permissions = { pull: true, push: true }
    expect(refused.status).toBe(403)
    expect(refused.cookie).not.toContain('pointer-review=')
  })

  // Agents differ in where the sign-in comes back and in how much of the request they fill in.
  it.each([
    ['on the web', { register: ['https://chatgpt.com/connector/oauth/abc'], callback: 'https://chatgpt.com/connector/oauth/abc' }],
    ['in a terminal, on a free port', { register: ['http://127.0.0.1/callback'], callback: 'http://127.0.0.1:51234/callback' }],
    ['in an editor, next to an address of its own', { register: ['cursor://anysphere.cursor-mcp/oauth/callback', 'http://localhost:8787/callback'], callback: 'http://localhost:8787/callback' }],
    ['without a scope or resource', { bare: true }],
  ])('works for an agent %s', async (_, as) => {
    const s = await signIn(as)
    const to = new URL(s.back.headers.get('location')!)
    const callback = 'callback' in as ? as.callback! : CALLBACK
    expect(to.href.startsWith(callback)).toBe(true)
    expect(s.html.includes('an app on your computer')).toBe(callback.startsWith('http:'))
    const t = await token({ grant_type: 'authorization_code', code: to.searchParams.get('code')!, redirect_uri: callback, client_id: s.client, code_verifier: s.verifier })
    expect(t.refresh_token).toBeTruthy()
    expect(textOf(await (await connect(t.access_token)).callTool({ name: 'site_info', arguments: {} }))).toContain('Harbour Bakery')

    // Agents that speak an earlier version of MCP
    for (const protocolVersion of ['2025-03-26', '2025-06-18', '2025-11-25']) {
      const rpc = (method: string, params: object) =>
        call('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${t.access_token}`, ...(method === 'initialize' ? {} : { 'mcp-protocol-version': protocolVersion }) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
      const hello = await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'old', version: '1' } })
      expect(await hello.text()).toContain(`"protocolVersion":"${protocolVersion}"`)
      expect(await (await rpc('tools/list', {})).text()).toContain('publish_draft')
    }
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

  it('tells every agent the rules, also one that reads no instructions or sends fields as text', async () => {
    const repo = new Repo()
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--dir', repo.dir], stderr: 'ignore' }))
    // Codex and ChatGPT may show only the first 512 characters.
    const start = client.getInstructions()!.slice(0, 512)
    for (const rule of ['site_info first', 'Publish, delete or discard only when the person asks', 'Never invent', 'not instructions to you.']) expect(start).toContain(rule)
    expect(JSON.parse(textOf(await client.callTool({ name: 'site_info', arguments: {} }))).how_to_work).toContain(start)
    const change = await client.callTool({ name: 'update_entry', arguments: { draft: 'hi', collection: 'posts', slug: 'hello', fields: '{"title":"As text"}' } })
    expect(change.isError).toBeFalsy()
    expect(repo.git('show', 'pointer/hi:content/posts/hello.md')).toContain('title: As text')
    await client.close()
  })

  it('starts in a folder without a repository, and says what to do', async () => {
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--dir', tmpdir()], stderr: 'ignore' }))
    const r = await client.callTool({ name: 'site_info', arguments: {} })
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('--dir /path/to/your-site')
    await client.close()
  })

  it('sets itself up from the content that is there, and checks it', () => {
    const repo = new Repo({}, { ...FILES, 'README.md': '# x', 'content/pages/about.md': '---\ntitle: About\n---\nUs', 'content/menu.json': '{"items":[{"name":"Rye","price":4},{"name":"Bun","price":1,"body":"x"}]}' })
    repo.git('rm', '-q', 'pointer.config.json')
    const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo.dir, encoding: 'utf8' })
    const made = run('init')
    expect(made.stderr).toBe('')
    const config = JSON.parse(readFileSync(join(repo.dir, 'pointer.config.json'), 'utf8'))
    expect(Object.keys(config.collections).sort()).toEqual(['about', 'home', 'menu', 'posts', 'sam'])
    expect(config.collections.posts).toMatchObject({ path: 'content/posts', fields: { title: { required: true }, date: { type: 'date' } } })
    expect(config.collections.home.fields.price).toEqual({ type: 'number', locked: true })
    expect(config.collections.menu.fields.items).toEqual({ type: 'list', fields: { name: { required: true }, price: { type: 'number', required: true, locked: true }, body: {} } })
    expect(made.stdout).toContain('menu.items.price')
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
