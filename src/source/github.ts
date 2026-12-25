// The same steps through the GitHub API, for the Worker (no repository on disk) and for `--github`.
// It uses the token of the person who signed in, so GitHub decides what they can reach and commits carry their name.
import { CmsError, StaleError } from '../errors.js'
import type { Commit, CommitInput, FileChange, Role, Source } from './types.js'

const API = 'https://api.github.com'
const enc = (path: string) => path.split('/').map(encodeURIComponent).join('/')

class HttpError extends CmsError {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

interface ApiCommit {
  sha: string
  parents: { sha: string }[]
  author: { login: string } | null
  commit: { message: string; author: { name: string; date: string } }
}

const toCommit = (c: ApiCommit): Commit => ({
  sha: c.sha,
  parents: c.parents.map((p) => p.sha),
  message: c.commit.message.trim(),
  author: c.author?.login ?? c.commit.author.name,
  date: c.commit.author.date,
})
const toFiles = (files: { filename: string; previous_filename?: string; status: string }[] = []): FileChange[] =>
  files.flatMap((f): FileChange[] => {
    if (f.status === 'renamed' && f.previous_filename) return [{ path: f.previous_filename, status: 'removed' }, { path: f.filename, status: 'added' }]
    return [{ path: f.filename, status: f.status === 'added' || f.status === 'removed' ? f.status : 'modified' }]
  })

export class GitHubSource implements Source {
  readonly name: string
  private trees = new Map<string, Promise<string[]>>()

  constructor(repo: string, private token: string) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new CmsError(`"${repo}" is not a repository name like "owner/repo".`)
    this.name = repo
  }

  private async request(method: string, path: string, body?: unknown, accept = 'application/vnd.github+json'): Promise<Response> {
    const res = await fetch(API + path, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept,
        'user-agent': 'pointer-cms',
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (res.ok) return res
    const detail = ((await res.json().catch(() => ({}))) as { message?: string }).message ?? res.statusText
    if (res.status === 401) throw new HttpError(401, 'GitHub no longer accepts this sign-in. Disconnect and connect Pointer CMS again.')
    if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) throw new HttpError(429, 'GitHub is limiting requests right now. Try again in a few minutes.')
    if (res.status === 403) throw new HttpError(403, `GitHub refused this for ${this.name}: ${detail}. Check your access to the repository and that the GitHub App is installed on it.`)
    throw new HttpError(res.status, `GitHub answered ${res.status} for ${this.name}: ${detail}`)
  }
  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.request(method, `/repos/${this.name}${path}`, body)).json() as Promise<T>
  }
  private async orNull<T>(p: Promise<T>): Promise<T | null> {
    return p.catch((e) => {
      if (e instanceof HttpError && e.status === 404) return null
      throw e
    })
  }

  async head(branch: string) {
    return (await this.orNull(this.json<{ object: { sha: string } }>('GET', `/git/ref/heads/${enc(branch)}`)))?.object.sha ?? null
  }

  private tree(ref: string) {
    let tree = this.trees.get(ref)
    if (!tree) {
      tree = this.json<{ tree: { path: string; type: string }[]; truncated: boolean }>('GET', `/git/trees/${encodeURIComponent(ref)}?recursive=1`).then((t) => {
        if (t.truncated) throw new CmsError(`${this.name} has too many files for the GitHub API to list in one go.`)
        return t.tree.filter((e) => e.type === 'blob').map((e) => e.path)
      })
      this.trees.set(ref, tree)
      tree.catch(() => this.trees.delete(ref))
    }
    return tree
  }

  async list(dir: string, ref: string) {
    return (await this.tree(ref)).filter((p) => p.startsWith(`${dir}/`))
  }

  async exists(path: string, ref: string) {
    return (await this.tree(ref)).includes(path)
  }

  // One GraphQL request per 50 files: a Worker may only make so many requests per call.
  async read(paths: string[], ref: string) {
    const out = new Map<string, string | null>()
    if (paths.length === 1) return out.set(paths[0]!, await this.readOne(paths[0]!, ref))
    const [owner, repo] = this.name.split('/')
    for (let i = 0; i < paths.length; i += 50) {
      const part = paths.slice(i, i + 50)
      const query = `query($owner:String!,$repo:String!,${part.map((_, n) => `$p${n}:String!`).join(',')}){repository(owner:$owner,name:$repo){${part
        .map((_, n) => `f${n}:object(expression:$p${n}){...on Blob{text isTruncated}}`)
        .join(' ')}}}`
      const variables = { owner, repo, ...Object.fromEntries(part.map((p, n) => [`p${n}`, `${ref}:${p}`])) }
      const res = (await (await this.request('POST', '/graphql', { query, variables })).json()) as {
        data?: { repository: Record<string, { text?: string | null; isTruncated?: boolean } | null> | null }
        errors?: { message: string }[]
      }
      if (!res.data?.repository) throw new CmsError(`GitHub could not read ${this.name}: ${res.errors?.[0]?.message ?? 'no answer'}`)
      for (const [n, path] of part.entries()) {
        const blob = res.data.repository[`f${n}`]
        out.set(path, blob?.isTruncated ? await this.readOne(path, ref) : (blob?.text ?? null))
      }
    }
    return out
  }

  private async readOne(path: string, ref: string) {
    const res = await this.orNull(this.request('GET', `/repos/${this.name}/contents/${enc(path)}?ref=${encodeURIComponent(ref)}`, undefined, 'application/vnd.github.raw+json'))
    return res ? res.text() : null
  }

  async branches(prefix: string) {
    const refs = await this.json<{ ref: string; object: { sha: string } }[]>('GET', `/git/matching-refs/heads/${enc(prefix.replace(/\/$/, ''))}`)
    return refs.map((r) => ({ name: r.ref.slice('refs/heads/'.length), sha: r.object.sha })).filter((b) => b.name.startsWith(prefix))
  }

  async createBranch(name: string, sha: string) {
    try {
      await this.json('POST', '/git/refs', { ref: `refs/heads/${name}`, sha })
    } catch (e) {
      if (e instanceof HttpError && e.status === 422) throw new StaleError(`The branch "${name}" already exists.`)
      throw e
    }
  }

  async deleteBranch(name: string) {
    await this.orNull(this.request('DELETE', `/repos/${this.name}/git/refs/heads/${enc(name)}`))
  }

  async commit({ branch, message, files, base, parents }: CommitInput) {
    if ((await this.head(branch)) !== parents[0]) throw new StaleError(`"${branch}" changed in the meantime.`)
    const tree = []
    for (const [path, content] of files) {
      const entry = { path, mode: '100644', type: 'blob' }
      if (content === null) tree.push({ ...entry, sha: null })
      else if (typeof content === 'string') tree.push({ ...entry, content })
      else tree.push({ ...entry, sha: (await this.json<{ sha: string }>('POST', '/git/blobs', { content: toBase64(content), encoding: 'base64' })).sha })
    }
    const treeSha = tree.length ? (await this.json<{ sha: string }>('POST', '/git/trees', { base_tree: base, tree })).sha : (await this.json<{ tree: { sha: string } }>('GET', `/git/commits/${base}`)).tree.sha
    const { sha } = await this.json<{ sha: string }>('POST', '/git/commits', { message, tree: treeSha, parents })
    try {
      await this.json('PATCH', `/git/refs/heads/${enc(branch)}`, { sha, force: false })
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 422) throw e
      if (/fast.?forward/i.test(e.message)) throw new StaleError(`"${branch}" changed in the meantime.`)
      throw new CmsError(`GitHub does not allow a direct change to "${branch}" (${e.message}). If that branch is protected, set "publish": "pull-request" in pointer.config.json.`)
    }
    return sha
  }

  async compare(base: string, head: string) {
    type Compare = { merge_base_commit: { sha: string }; total_commits: number; commits: ApiCommit[]; files?: Parameters<typeof toFiles>[0] }
    const path = (page: number) => `/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=100&page=${page}`
    const first = await this.json<Compare>('GET', path(1))
    if ((first.files?.length ?? 0) >= 300) throw new CmsError('This draft changes 300 files or more, which is too many to review here. Use a pull request on GitHub.')
    const commits = [...first.commits]
    for (let page = 2; commits.length < first.total_commits; page++) {
      const next = (await this.json<Compare>('GET', path(page))).commits
      if (!next.length) break
      commits.push(...next)
    }
    return { mergeBase: first.merge_base_commit.sha, commits: commits.map(toCommit), files: toFiles(first.files) }
  }

  async commitFiles(sha: string) {
    return toFiles((await this.json<{ files?: Parameters<typeof toFiles>[0] }>('GET', `/commits/${encodeURIComponent(sha)}`)).files)
  }

  async log(branch: string, limit: number) {
    return (await this.json<ApiCommit[]>('GET', `/commits?sha=${encodeURIComponent(branch)}&per_page=${Math.min(limit, 100)}`)).map(toCommit)
  }

  async access() {
    const repo = await this.orNull(this.json<{ permissions?: Record<string, boolean> }>('GET', ''))
    const p = repo?.permissions
    const role: Role = !repo ? 'none' : p?.admin ? 'admin' : p?.maintain ? 'maintain' : p?.push ? 'write' : 'read'
    const user = (await (await this.request('GET', '/user')).json()) as { login: string }
    return { role, login: user.login }
  }

  async pullRequest({ branch, base, title, body }: { branch: string; base: string; title: string; body: string }) {
    const owner = this.name.split('/')[0]
    const open = await this.json<{ number: number; html_url: string }[]>('GET', `/pulls?state=open&base=${encodeURIComponent(base)}&head=${encodeURIComponent(`${owner}:${branch}`)}`)
    if (open[0]) return { number: open[0].number, url: open[0].html_url, created: false }
    const pr = await this.json<{ number: number; html_url: string }>('POST', '/pulls', { title, body, head: branch, base })
    return { number: pr.number, url: pr.html_url, created: true }
  }

  /** The address your host reported to GitHub for this commit. Not every host does. */
  async previewUrl(sha: string) {
    const quiet = <T>(p: Promise<T>) => p.catch(() => null)
    const deployments = await quiet(this.json<{ id: number }[]>('GET', `/deployments?sha=${sha}&per_page=5`))
    for (const d of deployments ?? []) {
      const statuses = await quiet(this.json<{ state: string; environment_url?: string }[]>('GET', `/deployments/${d.id}/statuses?per_page=5`))
      const url = statuses?.find((s) => s.state === 'success' && s.environment_url)?.environment_url
      if (url) return url
    }
    return null
  }
}

function toBase64(bytes: Uint8Array) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}
