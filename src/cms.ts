// The core. Everything an agent can do goes through here, whichever way it is connected.
//
// Git is the database:
// - a draft is a branch ("pointer/<name>"), so every conversation can have its own;
// - a change is one commit on that branch, so it can be undone on its own;
// - a publish is one commit on the live branch, so every earlier version can come back.
import { assertEditable, checkEntry, codeMessage, lockedChanges, newItemFields, valueProblem, type Finding } from './checks.js'
import { newCode } from './code.js'
import { CONFIG_FILE, parseConfig, type Collection, type Config, type Fields, type Format } from './config.js'
import { BODY, changedFields, create, edit, formatOf, getPath, parse, same, type Data } from './content.js'
import { CmsError, StaleError } from './errors.js'
import { decodeImage, downloadImage, imageType } from './media.js'
import type { Commit, FileChange, Files, Role, Source } from './source/types.js'

const PREFIX = 'pointer/'
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
// Only the last line counts: the lines above it hold text from the agent.
const TRAILER = /(?:^|\n)Pointer-CMS: (change|refresh|publish)\s*$/
const RANK: Record<Role, number> = { none: 0, read: 1, write: 2, maintain: 3, admin: 4 }

interface EntryRef {
  collection: string
  slug: string
  path: string
  format: Format
}
interface Draft {
  name: string
  branch: string
  live: string
  head: string
  mergeBase: string
  commits: Commit[]
  files: FileChange[]
}
export interface EntryChange {
  entry: string
  status: 'new' | 'changed' | 'deleted'
  fields: { field: string; live: unknown; draft: unknown }[]
}

const message = (title: string, kind: 'change' | 'refresh' | 'publish', body?: string) => [oneLine(title), body, `Pointer-CMS: ${kind}`].filter(Boolean).join('\n\n')
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
/** Two long texts, cut down to the part that differs. */
function excerpt(live: unknown, draft: unknown) {
  if (typeof live !== 'string' || typeof draft !== 'string' || live.length + draft.length < 1200) return { live, draft }
  let start = 0
  while (start < live.length && live[start] === draft[start]) start++
  let end = 0
  while (end < Math.min(live.length, draft.length) - start && live.at(-1 - end) === draft.at(-1 - end)) end++
  const cut = (s: string) => (start > 80 ? '… ' : '') + s.slice(Math.max(0, start - 80), Math.min(s.length, s.length - end + 80)) + (end > 80 ? ' …' : '')
  return { live: cut(live), draft: cut(draft) }
}
/** The fields as an agent sees them: without the settings that are off. */
const describeFields = (fields: Fields): object => Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, { ...f, required: f.required || undefined, locked: f.locked || undefined, fields: f.fields && describeFields(f.fields) }]))
const title = (c: Commit) => c.message.split('\n')[0]!

export class Cms {
  private configs = new Map<string, Promise<Config>>()

  constructor(readonly source: Source) {}

  // ---------------------------------------------------------------- settings

  /** Always the settings on the live branch: a draft cannot loosen its own rules. */
  private async live(): Promise<{ sha: string; config: Config }> {
    // The settings say which branch is live. They are read from "main" (or "master") first and from that branch after.
    for (const guess of ['main', 'master']) {
      const sha = await this.source.head(guess)
      if (!sha) continue
      const config = await this.configAt(sha)
      if (config.branch === guess) return { sha, config }
      const other = await this.source.head(config.branch)
      if (!other) throw new CmsError(`The live branch "${config.branch}" from ${CONFIG_FILE} does not exist in ${this.source.name}.`)
      return { sha: other, config: { ...(await this.configAt(other)), branch: config.branch } }
    }
    throw new CmsError(`I found no branch "main" or "master" in ${this.source.name}, or you have no access to it.`)
  }
  private configAt(sha: string) {
    let config = this.configs.get(sha)
    if (!config) {
      config = this.source.read([CONFIG_FILE], sha).then((r) => {
        const text = r.get(CONFIG_FILE)
        if (text == null) throw new CmsError(`${this.source.name} has no ${CONFIG_FILE} yet. Someone with the code runs "pointer-cms init" in the repository and commits the file.`)
        return parseConfig(text)
      })
      this.configs.set(sha, config)
      config.catch(() => this.configs.delete(sha))
    }
    return config
  }

  private async requireRole(role: 'write' | 'maintain' | 'admin', what: string) {
    const access = await this.source.access()
    if (RANK[access.role] < RANK[role]) throw new CmsError(`You need the "${role}" role on ${this.source.name} to ${what}. ${access.login ?? 'This account'} has "${access.role}".`)
    return access
  }

  async info() {
    const { sha, config } = await this.live()
    const access = await this.source.access()
    const guidelines = [config.guidelines, config.guidelinesFile && (await this.source.read([config.guidelinesFile], sha)).get(config.guidelinesFile)].filter(Boolean).join('\n\n')
    return {
      site: config.name ?? this.source.name,
      url: config.url,
      you: { name: access.login, can_edit: RANK[access.role] >= RANK.write, can_publish: RANK[access.role] >= RANK[config.publishers] },
      publishing: config.publish === 'merge' ? 'publish_draft puts the draft on the live site.' : 'publish_draft opens a pull request. A person approves it on GitHub, then it goes live.',
      guidelines: guidelines || undefined,
      images: config.media ? `add_image stores images under ${config.media.url}` : 'Not set up ("media" in the settings).',
      collections: Object.entries(config.collections).map(([name, c]) => ({
        name,
        label: c.label,
        help: c.help,
        kind: c.file ? 'one page' : 'many entries',
        address: c.url,
        can_create: !c.file && c.create,
        can_delete: !c.file && c.delete,
        fields: describeFields(c.fields),
      })),
      drafts: await this.drafts(),
    }
  }

  // ---------------------------------------------------------------- entries

  private collection(config: Config, name: string): Collection {
    if (!Object.hasOwn(config.collections, name)) throw new CmsError(`There is no collection "${name}". There are: ${Object.keys(config.collections).join(', ')}.`)
    return config.collections[name]!
  }

  private refOf(config: Config, path: string): EntryRef | null {
    const format = formatOf(path)
    if (!format) return null
    for (const [collection, c] of Object.entries(config.collections)) {
      if (c.file === path) return { collection, slug: collection, path, format }
      if (c.path && path.startsWith(`${c.path}/`) && (!c.format || c.format === format)) return { collection, slug: path.slice(c.path.length + 1, path.lastIndexOf('.')), path, format }
    }
    return null
  }

  private async entries(config: Config, name: string, ref: string): Promise<EntryRef[]> {
    const c = this.collection(config, name)
    if (c.file) return (await this.source.exists(c.file, ref)) ? [this.refOf(config, c.file)!] : []
    return (await this.source.list(c.path!, ref)).map((p) => this.refOf(config, p)).filter((e): e is EntryRef => e?.collection === name)
  }

  private async find(config: Config, name: string, slug: string, ref: string): Promise<EntryRef> {
    const entries = await this.entries(config, name, ref)
    const entry = entries.find((e) => e.slug === slug)
    if (!entry) throw new CmsError(`"${slug}" does not exist in ${name}. Use list_entries to see what does.`)
    return entry
  }

  private address(config: Config, e: { collection: string; slug: string }) {
    return config.collections[e.collection]?.url?.replace('{slug}', e.slug)
  }

  async list(name: string, opts: { draft?: string; search?: string } = {}) {
    const { config, ref } = await this.at(opts.draft)
    const entries = await this.entries(config, name, ref)
    const texts = await this.source.read(entries.map((e) => e.path), ref)
    const needle = opts.search?.toLowerCase()
    return entries
      .filter((e) => !needle || e.slug.toLowerCase().includes(needle) || texts.get(e.path)?.toLowerCase().includes(needle))
      .map((e) => {
        try {
          const d = parse(texts.get(e.path) ?? '', e.format)
          return { slug: e.slug, title: d.title ?? d.name, date: d.date, draft: d.draft, address: this.address(config, e) }
        } catch (err) {
          return { slug: e.slug, problem: (err as Error).message }
        }
      })
  }

  async get(name: string, slug: string, draft?: string) {
    const { config, ref } = await this.at(draft)
    const entry = await this.find(config, name, slug, ref)
    const text = (await this.source.read([entry.path], ref)).get(entry.path) ?? ''
    return { collection: name, slug, version: draft ? `draft "${draft}"` : 'live', file: entry.path, address: this.address(config, entry), fields: parse(text, entry.format) }
  }

  // ---------------------------------------------------------------- drafts

  private branch(name: string) {
    // 20 characters: hosts shorten long branch names in a preview address (Cloudflare Pages at 28).
    if (!SLUG.test(name) || name.length > 20) throw new CmsError(`"${name}" does not work as a draft name. Use at most 20 lowercase letters, digits and hyphens, like "spring-offer".`)
    return PREFIX + name
  }

  private async at(draft?: string): Promise<{ config: Config; ref: string }> {
    const { config, sha } = await this.live()
    if (!draft) return { config, ref: sha }
    const head = await this.source.head(this.branch(draft))
    if (!head) throw new CmsError(`There is no draft "${draft}". list_drafts shows the open ones; the first change makes a new one.`)
    return { config, ref: head }
  }

  private async open(name: string): Promise<{ config: Config; draft: Draft }> {
    const { config, sha } = await this.live()
    const branch = this.branch(name)
    const head = await this.source.head(branch)
    if (!head) throw new CmsError(`There is no draft "${name}". list_drafts shows the open ones.`)
    return { config, draft: { name, branch, live: sha, head, ...(await this.source.compare(sha, head)) } }
  }

  async drafts() {
    const { sha } = await this.live()
    const branches = await this.source.branches(PREFIX)
    return Promise.all(
      branches.map(async (b) => {
        const { commits, mergeBase } = await this.source.compare(sha, b.sha)
        const own = commits.filter((c) => TRAILER.exec(c.message)?.[1] !== 'refresh')
        const last = own.at(-1)
        return { draft: b.name.slice(PREFIX.length), changes: own.length, last_change: last && title(last), by: [...new Set(own.map((c) => c.author))], at: last?.date, behind_live: mergeBase !== sha }
      }),
    )
  }

  /** Reads, computes and commits. If someone else wrote in between, it does so again on the new state. */
  private async change<T>(name: string, fn: (ctx: { config: Config; ref: string }) => Promise<{ files: Files; title: string; note?: string; result: T }>): Promise<T> {
    await this.requireRole('write', 'change content')
    const branch = this.branch(name)
    for (let attempt = 0; ; attempt++) {
      try {
        const { config, sha } = await this.live()
        const existing = await this.source.head(branch)
        const ref = existing ?? sha
        const { files, title, note, result } = await fn({ config, ref })
        if (!existing) await this.source.createBranch(branch, sha)
        await this.source.commit({ branch, files, base: ref, parents: [ref], message: message(title, 'change', note && oneLine(note)) })
        return result
      } catch (e) {
        if (!(e instanceof StaleError) || attempt === 3) throw e
      }
    }
  }

  async createEntry(draft: string, name: string, slug: string, fields: Data, note?: string) {
    return this.change(draft, async ({ config, ref }) => {
      const c = this.collection(config, name)
      if (c.file || !c.create) throw new CmsError(`New entries in ${name} are switched off for this site.`)
      if (!SLUG.test(slug)) throw new CmsError(`"${slug}" does not work as an address. Use lowercase letters, digits and hyphens, like "opening-hours".`)
      const entries = await this.entries(config, name, ref)
      if (entries.some((e) => e.slug === slug)) throw new CmsError(`"${slug}" already exists in ${name}. Change it with update_entry, or pick another address.`)
      const format = c.format ?? entries[0]?.format ?? 'md'
      this.validate(c, name, format, fields)
      const path = `${c.path}/${slug}.${format}`
      const text = create(format, fields)
      this.assertOnlyAsked(c, format, null, parse(text, format), fields)
      if (await this.source.exists(path, ref)) throw new CmsError(`${path} already exists.`)
      return { files: new Map([[path, text]]), title: `New ${name}/${slug}`, note, result: { draft, created: `${name}/${slug}`, address: this.address(config, { collection: name, slug }) } }
    })
  }

  private validate(c: Collection, name: string, format: Format, fields: Data) {
    if (!Object.keys(fields).length) throw new CmsError('There is nothing to change.')
    for (const [path, value] of Object.entries(fields)) {
      assertEditable(c, name, path, format === 'md' || format === 'mdx')
      const problem = valueProblem(c.fields, path, value)
      if (problem) throw new CmsError(`${problem}.`)
      if (path === BODY && (format === 'md' || format === 'mdx') && value !== null && typeof value !== 'string') throw new CmsError('"body" must be text.')
    }
  }

  /** What the file says now, against what was asked: no other field moved along, no locked value inside a list, and no code came in. */
  private assertOnlyAsked(c: Collection, format: Format, before: Data | null, after: Data, fields: Data) {
    const asked = new Set(Object.keys(fields).map((p) => p.split('.')[0]))
    const other = changedFields(before, after).filter((f) => !asked.has(f) && !(f === BODY && !before))
    if (other.length) throw new CmsError(`Not changed: this would also change ${other.map((f) => `"${f}"`).join(' and ')}.`)
    const locked = lockedChanges(c.fields, before, after)
    if (locked.length)
      throw new CmsError(`Not changed: ${locked.map((l) => `"${l}"`).join(' and ')} is locked: only a person changes it, in the repository. Items with a locked field keep their place. You can change their other fields, or add an item at the end without the locked field.`)
    const unknown = newItemFields(c.fields, before, after)
    if (unknown.length) throw new CmsError(`Not changed: ${unknown.map((u) => `"${u}"`).join(' and ')} is not a field of that list. site_info shows which fields an item has.`)
    const code = newCode(format, before, after)[0]
    if (code) throw new CmsError(`Not changed: "${code.field}" ${codeMessage(code.code)}.`)
  }

  async updateEntry(draft: string, name: string, slug: string, fields: Data, note?: string) {
    return this.change(draft, async ({ config, ref }) => {
      const c = this.collection(config, name)
      const entry = await this.find(config, name, slug, ref)
      this.validate(c, name, entry.format, fields)
      const text = (await this.source.read([entry.path], ref)).get(entry.path)!
      // null clears a field
      const next = edit(text, entry.format, Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v === null ? undefined : v])))
      const before = parse(text, entry.format)
      const after = parse(next, entry.format)
      const changed = changedFields(before, after)
      if (!changed.length) throw new CmsError('That is already what it says. Nothing changed.')
      this.assertOnlyAsked(c, entry.format, before, after, fields)
      return { files: new Map([[entry.path, next]]), title: `Change ${name}/${slug}: ${Object.keys(fields).join(', ')}`, note, result: { draft, changed: `${name}/${slug}`, fields: changed } }
    })
  }

  /** Changes one passage in a long text, so the rest cannot shift by accident. */
  async editText(draft: string, name: string, slug: string, field: string, from: string, to: string, note?: string) {
    if (!from) throw new CmsError('Say which passage to replace.')
    const { config, sha } = await this.live()
    const ref = (await this.source.head(this.branch(draft))) ?? sha
    const entry = await this.find(config, name, slug, ref)
    const value = getPath(parse((await this.source.read([entry.path], ref)).get(entry.path)!, entry.format), field)
    if (typeof value !== 'string') throw new CmsError(`"${field}" of ${name}/${slug} is not a text.`)
    const count = value.split(from).length - 1
    if (count !== 1) throw new CmsError(count ? `That passage occurs ${count} times in "${field}". Include more of the text around it.` : `That passage is not in "${field}". Read it again with get_entry and copy it exactly.`)
    return this.updateEntry(draft, name, slug, { [field]: value.split(from).join(to) }, note)
  }

  async deleteEntry(draft: string, name: string, slug: string, note?: string) {
    return this.change(draft, async ({ config, ref }) => {
      const c = this.collection(config, name)
      if (c.file || !c.delete) throw new CmsError(`Deleting from ${name} is switched off for this site.`)
      const entry = await this.find(config, name, slug, ref)
      return { files: new Map([[entry.path, null]]), title: `Delete ${name}/${slug}`, note, result: { draft, deleted: `${name}/${slug}`, live_until: 'you publish this draft' } }
    })
  }

  async addImage(draft: string, input: { name: string; url?: string; data?: string }) {
    if (!SLUG.test(input.name)) throw new CmsError(`"${input.name}" does not work as a file name. Use lowercase letters, digits and hyphens, without the extension.`)
    if (!input.url === !input.data) throw new CmsError('Give either "url" or "data".')
    await this.requireRole('write', 'add images')
    const { config } = await this.live()
    if (!config.media) throw new CmsError(`Images are not set up for this site. Someone with the code adds "media" to ${CONFIG_FILE}.`)
    const bytes = input.url ? await downloadImage(input.url) : decodeImage(input.data!)
    const type = imageType(bytes)
    if (!type) throw new CmsError('That is not a JPG, PNG, WebP, GIF or AVIF image.')
    return this.change(draft, async ({ config, ref }) => {
      const file = `${input.name}.${type}`
      const path = `${config.media!.path}/${file}`
      if (await this.source.exists(path, ref)) throw new CmsError(`There already is an image "${file}". Pick another name.`)
      return { files: new Map([[path, bytes]]), title: `Add image ${file}`, result: { draft, src: `${config.media!.url}/${file}`, next: 'Put this src in an image field or in the text, with alt text.' } }
    })
  }

  // ---------------------------------------------------------------- review

  private isMedia = (config: Config, path: string) => !!config.media && path.startsWith(`${config.media.path}/`)

  private async diff(config: Config, d: Draft) {
    const refs = d.files.map((f) => ({ ...f, ref: this.refOf(config, f.path) }))
    const paths = refs.filter((f) => f.ref).map((f) => f.path)
    const [before, after] = await Promise.all([this.source.read(paths, d.mergeBase), this.source.read(paths, d.head)])
    const entries: { ref: EntryRef; before: Data | null; after: Data | null }[] = []
    for (const { path, ref } of refs) {
      if (!ref) continue
      const [b, a] = [before.get(path), after.get(path)]
      entries.push({ ref, before: b == null ? null : parse(b, ref.format), after: a == null ? null : parse(a, ref.format) })
    }
    return {
      entries,
      images: refs.filter((f) => !f.ref && this.isMedia(config, f.path)).map((f) => f.path),
      code: refs.filter((f) => !f.ref && !this.isMedia(config, f.path)).map((f) => f.path),
    }
  }

  private changesOf(entries: { ref: EntryRef; before: Data | null; after: Data | null }[]): EntryChange[] {
    return entries.map(({ ref, before, after }) => ({
      entry: `${ref.collection}/${ref.slug}`,
      status: !before ? 'new' : !after ? 'deleted' : 'changed',
      fields: after ? changedFields(before, after).map((field) => ({ field, ...excerpt(before?.[field], after[field]) })) : [],
    }))
  }

  private async check(config: Config, entry: EntryRef, data: Data, live: Data | null, ref: string, trusted = false): Promise<Finding[]> {
    return checkEntry(config.collections[entry.collection]!, entry.format, data, {
      config,
      live,
      trusted,
      exists: (p) => this.source.exists(p, ref),
      entryExists: async (c, slug) => (await this.entries(config, c, ref)).some((e) => e.slug === slug),
    })
  }

  private async checks(config: Config, d: Draft, entries: { ref: EntryRef; before: Data | null; after: Data | null }[]) {
    const found = await Promise.all(entries.filter((e) => e.after).map(async (e) => (await this.check(config, e.ref, e.after!, e.before, d.head)).map((f) => ({ entry: `${e.ref.collection}/${e.ref.slug}`, ...f }))))
    const line = (f: { entry: string } & Finding) => `${f.entry}: "${f.field}" ${f.message}`
    return { blocks: found.flat().filter((f) => f.level === 'block').map(line), warnings: found.flat().filter((f) => f.level === 'warning').map(line) }
  }

  /** Whether this person may publish, and what publishing does here. */
  async publishing() {
    const { config } = await this.live()
    return { can_publish: RANK[(await this.source.access()).role] >= RANK[config.publishers], pull_request: config.publish === 'pull-request' }
  }

  async review(name: string) {
    const { config, draft: d } = await this.open(name)
    const { entries, images, code } = await this.diff(config, d)
    const { blocks, warnings } = await this.checks(config, d, entries)
    const pages = entries.filter((e) => e.after).map((e) => this.address(config, e.ref)).filter((a): a is string => !!a)
    return {
      draft: name,
      version: d.head.slice(0, 12),
      preview: await this.preview(config, d, pages),
      changes: this.changesOf(entries),
      new_images: images.length ? images : undefined,
      code_changes: code.length ? code : undefined,
      before_publishing: { blocks, warnings },
      history: d.commits.filter((c) => TRAILER.exec(c.message)?.[1] !== 'refresh').map((c) => ({ id: c.sha.slice(0, 12), change: title(c), by: c.author, at: c.date })),
      behind_live: d.mergeBase !== d.live ? 'The live site changed after this draft was made. update_draft brings those changes in.' : undefined,
    }
  }

  private async preview(config: Config, d: Draft, pages: string[]) {
    if (config.preview) {
      const at = (path: string) => config.preview!.replaceAll('{branch}', d.branch.replaceAll('/', '-')).replaceAll('{path}', path)
      return (pages.length ? pages : ['/']).slice(0, 10).map(at)
    }
    const url = await this.source.previewUrl?.(d.head)
    return url ? (pages.length ? pages : ['/']).slice(0, 10).map((p) => new URL(p, url).href) : 'No preview address known. Set "preview" in the settings, or look at the branch on your host.'
  }

  /** Takes back one change. Only the fields it touched, and only if nobody changed those again since. */
  async undo(name: string, id: string) {
    return this.change(name, async ({ config, ref }) => {
      const { draft: d } = await this.open(name)
      const commit = d.commits.find((c) => id.length >= 7 && c.sha.startsWith(id))
      if (!commit || TRAILER.exec(commit.message)?.[1] === 'refresh') throw new CmsError(`"${id}" is not a change in draft "${name}". review_draft lists them under history.`)
      const files: Files = new Map()
      for (const { path } of await this.source.commitFiles(commit.sha)) {
        const [before, after, now] = await Promise.all([commit.parents[0]!, commit.sha, ref].map(async (r) => (await this.source.read([path], r)).get(path) ?? null))
        if (now === after) {
          files.set(path, before ?? null)
          continue
        }
        const entry = this.refOf(config, path)
        if (!entry || before == null || after == null || now == null) throw new CmsError(`${path} changed again after this. Undo the later change first.`)
        const [b, a, n] = [before, after, now].map((t) => parse(t, entry.format)) as [Data, Data, Data]
        const fields = changedFields(b, a)
        const again = fields.filter((f) => !same(a[f], n[f]))
        if (again.length) throw new CmsError(`${again.map((f) => `"${f}"`).join(' and ')} of ${entry.collection}/${entry.slug} changed again after this. Undo the later change first.`)
        files.set(path, edit(now, entry.format, Object.fromEntries(fields.map((f) => [f, b[f]]))))
      }
      return { files, title: `Undo: ${title(commit)}`, result: { draft: name, undone: title(commit) } }
    })
  }

  /** Brings what is live now into the draft. Different fields of one page merge; the same field is for a person. */
  async refresh(name: string) {
    await this.requireRole('write', 'change content')
    const { config, draft: d } = await this.open(name)
    if (d.mergeBase === d.live) return { draft: name, result: 'Already up to date with the live site.' }
    const { files, conflicts } = await this.merge(config, d)
    if (conflicts.length)
      return { draft: name, result: 'Not updated: the same fields changed on both sides. Ask the person which one it should be, put the live text in the draft with update_entry, and try again.', conflicts }
    const sha = await this.source.commit({ branch: d.branch, files, base: d.live, parents: [d.head, d.live], message: message(`Bring draft ${name} up to date with the live site`, 'refresh') })
    return { draft: name, version: sha.slice(0, 12), result: 'Up to date with the live site.' }
  }

  /** The files of the draft as they should be on top of the live site. */
  private async merge(config: Config, d: Draft) {
    const files: Files = new Map()
    const conflicts: { entry: string; field: string; live: unknown; draft: unknown }[] = []
    const code = d.files.filter((f) => !this.refOf(config, f.path) && !this.isMedia(config, f.path))
    if (code.length) throw new CmsError(`This draft also changes code (${code.map((f) => f.path).join(', ')}). A developer brings it up to date and merges it, with a pull request.`)

    const text = d.files.filter((f) => this.refOf(config, f.path)).map((f) => f.path)
    const [base, live, draft] = await Promise.all([d.mergeBase, d.live, d.head].map((r) => this.source.read(text, r)))
    for (const path of text) {
      const [b, l, m] = [base!.get(path) ?? null, live!.get(path) ?? null, draft!.get(path) ?? null]
      if (b === l) files.set(path, m)
      else if (l !== m) {
        const ref = this.refOf(config, path)!
        const entry = `${ref.collection}/${ref.slug}`
        if (b === null || l === null || m === null) {
          conflicts.push({ entry, field: '(the whole page)', live: l === null ? 'deleted' : 'exists', draft: m === null ? 'deleted' : 'exists' })
          continue
        }
        const [bd, ld, md] = [b, l, m].map((t) => parse(t, ref.format)) as [Data, Data, Data]
        const mine = changedFields(bd, md)
        for (const field of mine) if (!same(bd[field], ld[field]) && !same(ld[field], md[field])) conflicts.push({ entry, field, live: ld[field], draft: md[field] })
        files.set(path, edit(l, ref.format, Object.fromEntries(mine.map((f) => [f, md[f]]))))
      }
    }
    return { files, conflicts, media: d.files.filter((f) => this.isMedia(config, f.path) && !this.refOf(config, f.path)) }
  }

  // ---------------------------------------------------------------- publish

  /** `version` is what review showed. Someone else may work in the same draft, and nobody has seen what they added. */
  private async ready(name: string, version?: string) {
    const { config, draft: d } = await this.open(name)
    if (version !== undefined && !(version.length >= 7 && d.head.startsWith(version))) throw new CmsError(`Not published: draft "${name}" changed after the version you reviewed. Look at the draft again: run review_draft and show the person what is in it now.`)
    if (!d.files.length) throw new CmsError(`Draft "${name}" has no changes.`)
    const { entries, code } = await this.diff(config, d)
    if (code.length && config.publish === 'merge') throw new CmsError(`Not published: this draft also changes code (${code.join(', ')}). A developer merges it, with a pull request.`)
    const { blocks, warnings } = await this.checks(config, d, entries)
    if (blocks.length) throw new CmsError(`Not published. First fix:\n${blocks.map((b) => `- ${b}`).join('\n')}`)
    return { config, d, entries, warnings }
  }

  /** Stops where publish would stop, and publishes nothing. */
  async assertReady(name: string, version?: string) {
    await this.ready(name, version)
  }

  async publish(name: string, summary?: string, version?: string): Promise<Record<string, unknown>> {
    await this.requireRole((await this.live()).config.publishers, 'publish')
    const { config, d, entries, warnings } = await this.ready(name, version)

    const heading = summary ? oneLine(summary) : `Publish ${name}`
    const lines = d.commits.filter((c) => TRAILER.exec(c.message)?.[1] !== 'refresh').map((c) => `- ${title(c)}`).join('\n')

    if (config.publish === 'pull-request') {
      if (!this.source.pullRequest) throw new CmsError(`This site publishes through a pull request, which needs GitHub. Push the branch ${d.branch} and open it there.`)
      const pr = await this.source.pullRequest({ branch: d.branch, base: config.branch, title: heading, body: `${lines}\n\nMade with Pointer CMS.` })
      return { draft: name, live: false, pull_request: pr.url, next: `${pr.created ? 'The pull request is open.' : 'The pull request was already open and has the latest changes.'} It goes live when someone merges it.`, warnings }
    }

    if (d.mergeBase !== d.live) {
      const updated = await this.refresh(name)
      if ('conflicts' in updated) throw new CmsError(`Not published: the live site changed in the same places.\n${updated.conflicts!.map((c) => `- ${c.entry}: "${c.field}"`).join('\n')}\nRun update_draft to see both versions.`)
      // The checks above were on the old state. Check the merged draft, not the one before it.
      return this.publish(name, summary, updated.version)
    }

    // Up to date, so the draft is the live site plus its changes: the same tree, as one commit.
    const files: Files = new Map()
    const sha = await this.source.commit({ branch: config.branch, files, base: d.head, parents: [d.live], message: message(heading, 'publish', lines) })
    await this.source.deleteBranch(d.branch)
    return {
      published: this.changesOf(entries).map((c) => `${c.entry} (${c.status})`),
      version: sha.slice(0, 12),
      pages: entries.map((e) => this.address(config, e.ref)).filter(Boolean).map((a) => (config.url ? new URL(a!, config.url).href : a)),
      next: this.source.afterPublish?.(config.branch) ?? 'Your host builds the site now. It is usually live within a few minutes.',
      warnings,
    }
  }

  async discard(name: string) {
    await this.requireRole('write', 'discard a draft')
    const { draft: d } = await this.open(name)
    await this.source.deleteBranch(d.branch)
    return { discarded: name, was: d.head.slice(0, 12) }
  }

  async versions(limit = 20) {
    const { config } = await this.live()
    return (await this.source.log(config.branch, limit)).map((c, i) => ({ id: c.sha.slice(0, 12), what: title(c), by: c.author, at: c.date, live: i === 0 || undefined }))
  }

  /** Puts an earlier version in a draft. Nothing is live until that draft is published. */
  async restore(draft: string, id: string, name: string, slug: string) {
    return this.change(draft, async ({ config, ref }) => {
      if (!/^[0-9a-f]{7,64}$/.test(id)) throw new CmsError(`"${id}" is not a version. list_versions shows them.`)
      const c = this.collection(config, name)
      const known = (await this.source.log(config.branch, 100)).find((v) => v.sha.startsWith(id))
      if (!known) throw new CmsError(`"${id}" is not one of the last 100 versions of the live site.`)
      const old = await this.find(config, name, slug, known.sha)
      const text = (await this.source.read([old.path], known.sha)).get(old.path)!
      const now = (await this.source.read([old.path], ref)).get(old.path) ?? null
      if (text === now) throw new CmsError(`${name}/${slug} is already the same as in that version.`)
      const before = now === null ? {} : parse(now, old.format)
      const locked = lockedChanges(c.fields, before, parse(text, old.format))
      if (locked.length) throw new CmsError(`That version has another ${locked.map((l) => `"${l}"`).join(' and ')}, which is locked. A person restores it in the repository.`)
      return { files: new Map([[old.path, text]]), title: `Restore ${name}/${slug} from ${id.slice(0, 7)}`, result: { draft, restored: `${name}/${slug}`, from: title(known), next: 'Review the draft, then publish it.' } }
    })
  }

  /** Checks every entry of the live branch, for `pointer-cms check`. */
  async checkAll() {
    const { config, sha } = await this.live()
    const out: ({ entry: string } & Finding)[] = []
    for (const name of Object.keys(config.collections)) {
      const entries = await this.entries(config, name, sha)
      const texts = await this.source.read(entries.map((e) => e.path), sha)
      for (const e of entries) {
        const entry = `${name}/${e.slug}`
        try {
          for (const f of await this.check(config, e, parse(texts.get(e.path)!, e.format), null, sha, true)) out.push({ entry, ...f })
        } catch (err) {
          out.push({ entry, level: 'block', field: '(file)', message: (err as Error).message })
        }
      }
    }
    return out
  }
}
