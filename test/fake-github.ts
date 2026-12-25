// The parts of the GitHub API that Pointer CMS uses, answered from a real Git repository, so what comes out is what
// Git makes of it.
import { execFileSync } from 'node:child_process'
import type { Repo } from './repo.js'

type Json = Record<string, any>

export class FakeGitHub {
  permissions: Record<string, boolean> = { pull: true, push: true, maintain: true, admin: true }
  pulls: Json[] = []
  protectedMain = false
  log: string[] = []
  tokens = new Set(['good'])
  refreshes = 0

  constructor(readonly repo: Repo, readonly name = 'acme/bakery') {}

  private git(args: string[], input?: string | Buffer) {
    return execFileSync('git', args, { cwd: this.repo.dir, input: input ?? '', stdio: ['pipe', 'pipe', 'pipe'] })
  }
  private text = (args: string[], input?: string | Buffer) => this.git(args, input).toString().trim()

  fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const json = (body: unknown, status = 200) => Response.json(body, { status })
    if (url.href === 'https://github.com/login/oauth/access_token') {
      const b = (await request.json()) as Json
      if (b.client_secret !== 'shh') return json({ error: 'incorrect_client_credentials' })
      if (b.grant_type === 'refresh_token') {
        if (b.refresh_token !== `r${this.refreshes}`) return json({ error: 'bad_refresh_token' })
        this.tokens = new Set([`good${++this.refreshes}`])
        return json({ access_token: `good${this.refreshes}`, refresh_token: `r${this.refreshes}`, expires_in: 28800 })
      }
      if (b.code !== 'code' || !b.code_verifier) return json({ error: 'bad_verification_code' })
      return json({ access_token: 'good', refresh_token: 'r0', expires_in: 28800 })
    }
    if (url.host !== 'api.github.com') return new Response('no', { status: 599 })
    if (!this.tokens.has(request.headers.get('authorization')?.replace('Bearer ', '') ?? '')) return json({ message: 'Bad credentials' }, 401)
    const path = decodeURIComponent(url.pathname)
    this.log.push(`${request.method} ${path}`)
    const body = request.method === 'GET' || request.method === 'DELETE' ? {} : ((await request.json()) as Json)
    if (path === '/user') return json({ login: 'sam' })
    if (path === '/graphql') {
      const repository: Json = {}
      for (const [k, v] of Object.entries(body.variables as Json)) if (/^p\d+$/.test(k)) repository[k.replace('p', 'f')] = this.blob(v)
      return json({ data: { repository } })
    }
    const base = `/repos/${this.name}`
    if (!path.startsWith(base)) return json({ message: 'Not Found' }, 404)
    try {
      return this.route(request.method, path.slice(base.length), url.searchParams, body, json)
    } catch (e) {
      return json({ message: `Not Found (${(e as Error).message.split('\n')[0]})` }, 404)
    }
  }

  private blob(expression: string) {
    try {
      return { text: this.git(['cat-file', 'blob', expression]).toString(), isTruncated: false }
    } catch {
      return null
    }
  }
  private commit(sha: string): Json {
    const [parents, name, date, message] = this.text(['log', '-1', '--format=%P%x1f%an%x1f%aI%x1f%B', sha]).split('\x1f')
    return { sha, parents: parents!.split(' ').filter(Boolean).map((sha) => ({ sha })), author: { login: name }, commit: { message, author: { name, date } } }
  }
  private files(out: string) {
    const names: Json = { A: 'added', D: 'removed', M: 'modified' }
    return out.split('\n').filter(Boolean).map((l) => ({ status: names[l[0]!], filename: l.split('\t')[1] }))
  }

  private route(method: string, path: string, q: URLSearchParams, body: Json, json: (b: unknown, s?: number) => Response): Response {
    let m: RegExpExecArray | null
    if (path === '') return json({ permissions: this.permissions })
    if (method !== 'GET' && !this.permissions.push) return json({ message: 'Resource not accessible' }, 403)
    if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(path))) return json({ object: { sha: this.text(['rev-parse', '--verify', `refs/heads/${m[1]}`]) } })
    if ((m = /^\/git\/matching-refs\/heads\/(.*)$/.exec(path)))
      return json(this.text(['for-each-ref', '--format=%(refname) %(objectname)', `refs/heads/${m[1]}`]).split('\n').filter(Boolean).map((l) => ({ ref: l.split(' ')[0], object: { sha: l.split(' ')[1] } })))
    if ((m = /^\/git\/trees\/(.+)$/.exec(path)) && method === 'GET') return json({ truncated: false, tree: this.text(['ls-tree', '-r', '--name-only', m[1]!]).split('\n').map((path) => ({ path, type: 'blob' })) })
    if ((m = /^\/contents\/(.+)$/.exec(path))) return new Response(new Uint8Array(this.git(['cat-file', 'blob', `${q.get('ref')}:${m[1]}`])))
    if (path === '/git/refs') {
      try {
        this.text(['update-ref', body.ref, body.sha, '0'.repeat(40)])
      } catch {
        return json({ message: 'Reference already exists' }, 422)
      }
      return json({}, 201)
    }
    if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(path))) {
      const ref = `refs/heads/${m[1]}`
      if (method === 'DELETE') this.text(['update-ref', '-d', ref])
      else {
        if (m[1] === 'main' && this.protectedMain) return json({ message: 'Changes must be made through a pull request.' }, 422)
        try {
          this.text(['merge-base', '--is-ancestor', ref, body.sha])
        } catch {
          return json({ message: 'Update is not a fast forward' }, 422)
        }
        this.text(['update-ref', ref, body.sha])
      }
      return method === 'DELETE' ? new Response(null, { status: 204 }) : json({})
    }
    if (path === '/git/blobs') return json({ sha: this.text(['hash-object', '-w', '--stdin'], Buffer.from(body.content, 'base64')) }, 201)
    if (path === '/git/trees') {
      const lines = new Map(this.text(['ls-tree', '-r', body.base_tree]).split('\n').map((l) => [l.split('\t')[1]!, l]))
      for (const e of body.tree) {
        if (e.sha === null) lines.delete(e.path)
        else lines.set(e.path, `100644 blob ${e.sha ?? this.text(['hash-object', '-w', '--stdin'], e.content)}\t${e.path}`)
      }
      const index = `${this.repo.dir}/.git/fake-index`
      execFileSync('rm', ['-f', index])
      const env = { ...process.env, GIT_INDEX_FILE: index }
      execFileSync('git', ['update-index', '--index-info'], { cwd: this.repo.dir, env, input: [...lines.values()].join('\n') + '\n' })
      return json({ sha: execFileSync('git', ['write-tree'], { cwd: this.repo.dir, env }).toString().trim() }, 201)
    }
    if (path === '/git/commits') return json({ sha: this.text(['commit-tree', body.tree, ...body.parents.flatMap((p: string) => ['-p', p])], body.message) }, 201)
    if ((m = /^\/git\/commits\/(.+)$/.exec(path))) return json({ tree: { sha: this.text(['rev-parse', `${m[1]}^{tree}`]) } })
    if ((m = /^\/compare\/(.+)\.\.\.(.+)$/.exec(path))) {
      const shas = this.text(['rev-list', '--reverse', '--topo-order', `${m[1]}..${m[2]}`]).split('\n').filter(Boolean)
      const mergeBase = this.text(['merge-base', m[1]!, m[2]!])
      return json({ merge_base_commit: { sha: mergeBase }, total_commits: shas.length, commits: shas.map((s) => this.commit(s)), files: this.files(this.text(['diff', '--name-status', '--no-renames', mergeBase, m[2]!])) })
    }
    if ((m = /^\/commits\/(.+)$/.exec(path))) return json({ ...this.commit(m[1]!), files: this.files(this.text(['diff-tree', '-r', '--root', '--no-commit-id', '--name-status', m[1]!])) })
    if (path === '/commits') return json(this.text(['rev-list', `-${q.get('per_page')}`, q.get('sha')!]).split('\n').map((s) => this.commit(s)))
    if (path === '/pulls' && method === 'GET') return json(this.pulls.filter((p) => `acme:${p.head}` === q.get('head')))
    if (path === '/pulls') {
      this.pulls.push({ ...body, number: this.pulls.length + 1, html_url: `https://github.com/${this.name}/pull/${this.pulls.length + 1}` })
      return json(this.pulls.at(-1), 201)
    }
    if (path === '/deployments') return json([])
    return json({ message: `Fake GitHub does not know ${method} ${path}` }, 501)
  }
}
