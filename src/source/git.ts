// The repository on this machine, through Git plumbing. Drafts never touch your working tree or the branch you have
// checked out.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CmsError, StaleError } from '../errors.js'
import type { Commit, CommitInput, FileChange, Source } from './types.js'

const STATUS: Record<string, FileChange['status']> = { A: 'added', D: 'removed' }

export class GitSource implements Source {
  readonly name: string
  private found?: string

  constructor(private dir: string) {
    this.name = dir
  }

  // Looked up on first use: some agents start every server in a folder of their own, and a server that stops there tells
  // the person nothing.
  private get root(): string {
    if (this.found) return this.found
    try {
      return (this.found = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: this.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim())
    } catch {
      throw new CmsError(`${this.dir} is not inside a Git repository. Start Pointer CMS in the folder of your site, or add "--dir /path/to/your-site" to its command.`)
    }
  }

  private raw(args: string[], opts: { input?: string | Uint8Array; env?: Record<string, string> } = {}): Buffer {
    return execFileSync('git', args, {
      cwd: this.root,
      input: opts.input ?? '',
      env: { ...process.env, LC_ALL: 'C', ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
    })
  }
  private git(args: string[], opts: { input?: string | Uint8Array; env?: Record<string, string> } = {}) {
    return this.raw(args, opts).toString('utf8').trim()
  }
  private attempt(args: string[]) {
    try {
      return this.git(args)
    } catch (e) {
      if (e instanceof CmsError) throw e
      return null
    }
  }

  async head(branch: string) {
    return this.attempt(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
  }

  async list(dir: string, ref: string) {
    return this.git(['ls-tree', '-r', '-z', '--name-only', ref, '--', `${dir}/`]).split('\0').filter(Boolean)
  }

  async read(paths: string[], ref: string) {
    const out = new Map<string, string | null>()
    if (!paths.length) return out
    const buf = this.raw(['cat-file', '--batch'], { input: paths.map((p) => `${ref}:${p}\n`).join('') })
    let at = 0
    for (const path of paths) {
      const eol = buf.indexOf(10, at)
      const header = buf.toString('utf8', at, eol)
      at = eol + 1
      const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header)
      if (!m) {
        out.set(path, null)
        continue
      }
      const size = Number(m[2])
      out.set(path, m[1] === 'blob' ? buf.toString('utf8', at, at + size) : null)
      at += size + 1
    }
    return out
  }

  async exists(path: string, ref: string) {
    return this.attempt(['cat-file', '-t', `${ref}:${path}`]) === 'blob'
  }

  async branches(prefix: string) {
    const out = this.git(['for-each-ref', '--format=%(refname) %(objectname)', `refs/heads/${prefix}`])
    return out
      .split('\n')
      .filter(Boolean)
      .map((l) => ({ name: l.split(' ')[0]!.slice('refs/heads/'.length), sha: l.split(' ')[1]! }))
  }

  async createBranch(name: string, sha: string) {
    try {
      this.git(['update-ref', `refs/heads/${name}`, sha, '0'.repeat(sha.length)])
    } catch (e) {
      if (await this.head(name)) throw new StaleError(`The branch "${name}" already exists.`)
      throw e
    }
  }

  async deleteBranch(name: string) {
    const at = await this.head(name)
    if (at) this.git(['update-ref', '-d', `refs/heads/${name}`, at])
  }

  async commit({ branch, message, files, base, parents }: CommitInput) {
    if ((await this.head(branch)) !== parents[0]) throw new StaleError(`"${branch}" changed in the meantime.`)
    const worktree = this.git(['worktree', 'list', '--porcelain']).split('\n\n').find((w) => w.split('\n').includes(`branch refs/heads/${branch}`))
    const here = !!worktree && this.attempt(['symbolic-ref', '--short', 'HEAD']) === branch
    if (worktree && !here) throw new CmsError(`"${branch}" is checked out in another worktree. Close that one first.`)

    const dir = mkdtempSync(join(tmpdir(), 'pointer-'))
    const env = { GIT_INDEX_FILE: join(dir, 'index') }
    try {
      this.git(['read-tree', base], { env })
      let index = ''
      for (const [path, content] of files) {
        if (content === null) index += `0 ${'0'.repeat(base.length)}\t${path}\0`
        else index += `100644 ${this.git(['hash-object', '-w', '--stdin'], { input: content })}\t${path}\0`
      }
      this.git(['update-index', '-z', '--index-info'], { env, input: index })
      const tree = this.git(['write-tree'], { env })
      const sha = this.git(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p])], { input: message })
      if (here) {
        // The branch is checked out: fast-forward, so the files on disk follow. Git refuses if that would overwrite work.
        try {
          this.git(['merge', '--ff-only', '--quiet', sha])
        } catch {
          throw new CmsError(`"${branch}" is checked out here with unsaved changes to the same files. Commit or stash them first.`)
        }
      } else {
        try {
          this.git(['update-ref', `refs/heads/${branch}`, sha, parents[0]!])
        } catch {
          throw new StaleError(`"${branch}" changed in the meantime.`)
        }
      }
      return sha
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  private parseLog(out: string): Commit[] {
    return out
      .split('\x1e')
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => {
        const [sha, parents, author, date, message] = r.split('\x1f')
        return { sha: sha!, parents: parents!.split(' ').filter(Boolean), author: author!, date: date!, message: message!.trim() }
      })
  }
  private static LOG = '--format=%H%x1f%P%x1f%an%x1f%aI%x1f%B%x1e'

  private parseFiles(out: string): FileChange[] {
    const parts = out.split('\0').filter(Boolean)
    const files: FileChange[] = []
    for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: STATUS[parts[i]!] ?? 'modified', path: parts[i + 1]! })
    return files
  }

  async compare(base: string, head: string) {
    const mergeBase = this.attempt(['merge-base', base, head])
    if (!mergeBase) throw new CmsError(`"${head}" and "${base}" have no history in common.`)
    return {
      mergeBase,
      commits: this.parseLog(this.git(['log', '--reverse', '--topo-order', GitSource.LOG, `${base}..${head}`])),
      files: this.parseFiles(this.git(['diff', '--name-status', '--no-renames', '-z', mergeBase, head])),
    }
  }

  async commitFiles(sha: string) {
    return this.parseFiles(this.git(['diff-tree', '-r', '--root', '--no-commit-id', '--name-status', '--no-renames', '-z', '-m', '--first-parent', sha]))
  }

  async log(branch: string, limit: number) {
    return this.parseLog(this.git(['log', '--first-parent', `-${limit}`, GitSource.LOG, `refs/heads/${branch}`]))
  }

  async access() {
    return { role: 'admin' as const, login: this.attempt(['config', 'user.name']) }
  }

  afterPublish(branch: string) {
    return `Committed to "${branch}" on this computer. It goes live after: git push origin ${branch}`
  }
}
