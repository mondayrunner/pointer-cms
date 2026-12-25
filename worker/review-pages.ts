import type { Cms } from '../src/cms.js'
import { differences, words, type Difference } from './diff.js'
import { esc, page } from './pages.js'

type Drafts = Awaited<ReturnType<Cms['drafts']>>
type Review = Awaited<ReturnType<Cms['review']>>
type Publishing = Awaited<ReturnType<Cms['publishing']>>

const STYLE = `
main { max-width: 46rem; padding-top: 3rem; }
header { display: flex; flex-wrap: wrap; gap: .25rem 1.5rem; justify-content: space-between; align-items: baseline; margin-bottom: 3rem; }
header form { display: inline; } header button { padding: 0; border: 0; color: var(--accent); text-decoration: underline; }
h1 { overflow-wrap: anywhere; } h2 { font-size: 1.25rem; line-height: 1.3; margin: 3rem 0 .75rem; overflow-wrap: anywhere; }
ul { padding: 0; list-style: none; } li { padding: .75rem 0; border-top: 1px solid var(--line); }
li a { font-weight: 650; } li p { margin: .15rem 0 0; }
dt { padding-top: .75rem; border-top: 1px solid var(--line); font: .875rem ui-monospace, monospace; color: var(--soft); overflow-wrap: anywhere; }
dd { margin: .35rem 0 1rem; white-space: pre-wrap; overflow-wrap: anywhere; }
del { background: var(--out); text-decoration-thickness: 1px; } ins { background: var(--in); text-decoration: none; } del + ins { margin-left: .3em; }
.note { padding: 1rem 1.25rem; border-radius: .5rem; background: var(--out); } .note p, .note li { color: var(--ink); margin: 0; border: 0; padding: .15rem 0; overflow-wrap: anywhere; } .note ul { margin: .35rem 0 0; }
.approve { margin-top: 3rem; padding-top: 1.5rem; border-top: 2px solid var(--ink); }
.approve label { display: block; font-weight: 650; } .approve input[name=summary] { box-sizing: border-box; width: 100%; margin-top: .5rem; padding: .65rem .75rem; font: inherit; font-weight: 400; color: var(--ink); background: none; border: 1px solid var(--soft); border-radius: .5rem; }
.approve .actions { margin-top: 1rem; }
`

const top = (login: string, proof: string) =>
  `<header><a href="/review">All drafts</a><div>${esc(login)} · <form method="post" action="/review/sign-out"><input type="hidden" name="proof" value="${esc(proof)}"><button>Sign out</button></form></div></header>`

const day = (date?: string) => (date ? new Date(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }) : '')
const count = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`
const list = (items: string[]) => `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`
/** The preview address comes from the settings or from the host. Only a normal web address becomes a link. */
const isWeb = (u: string) => /^https?:\/\//i.test(u) && URL.canParse(u)

export function listPage(sites: { site: string; drafts: Drafts; problem?: string }[], login: string, proof: string) {
  const one = ({ site, drafts, problem }: (typeof sites)[number]) =>
    `<h2>${esc(site)}</h2>${
      problem
        ? `<p>${esc(problem)}</p>`
        : drafts.length
          ? `<ul>${drafts.map((d) => `<li><a href="/review/${esc(site)}/${esc(d.draft)}">${esc(d.draft)}</a><p>${count(d.changes, 'change', 'changes')} by ${esc(d.by.join(', '))}${d.at ? `, last on ${day(d.at)}` : ''}</p></li>`).join('')}</ul>`
          : '<p>No drafts. Ask your agent for a change and it shows up here.</p>'
    }`
  return page('Drafts', `${top(login, proof)}<h1>Drafts that wait for you</h1>${sites.map(one).join('')}`, STYLE)
}

function difference({ field, before, after }: Difference) {
  const pieces = before === null ? [{ kind: 'in' as const, text: after ?? '' }] : after === null ? [{ kind: 'out' as const, text: before }] : words(before, after)
  const tag = { same: '', out: 'del', in: 'ins' }
  return `<dt>${esc(field)}</dt><dd>${pieces.map((p) => (tag[p.kind] ? `<${tag[p.kind]}>${esc(p.text)}</${tag[p.kind]}>` : esc(p.text))).join('')}</dd>`
}

/** A single page is called "home/home": the collection and the entry have the same name. */
const entryName = (entry: string) => (entry.slice(0, entry.indexOf('/')) === entry.slice(entry.indexOf('/') + 1) ? entry.slice(0, entry.indexOf('/')) : entry)

export function draftPage({ site, login, proof, review: r, info, summary }: { site: string; login: string; proof: string; review: Review; info: Publishing; summary: string }) {
  const { blocks, warnings } = r.before_publishing
  const status = { new: 'New page', changed: '', deleted: 'This page is removed' }
  const changes = r.changes.map(
    (c) => `<h2>${esc(entryName(c.entry))}</h2>${status[c.status] ? `<p>${status[c.status]}</p>` : ''}${c.fields.length ? `<dl>${c.fields.flatMap((f) => differences(f.field, f.live, f.draft)).map(difference).join('')}</dl>` : ''}`,
  )
  const previews = [r.preview].flat().filter((p): p is string => !!p)
  const can = info.can_publish && !blocks.length && !(r.code_changes && !info.pull_request)
  return page(
    r.draft,
    `${top(login, proof)}
<h1>${esc(r.draft)}</h1>
<p>${esc(site)}. ${count(r.history.length, 'change', 'changes')}, not live yet.</p>
${previews.length ? '<h2>Preview</h2>' : ''}
${previews.map((p) => (isWeb(p) ? `<p><a href="${esc(p)}" target="_blank" rel="noopener noreferrer">${esc(p)}</a></p>` : `<p>${esc(p)}</p>`)).join('')}
${blocks.length ? `<div class="note"><p><strong>First fix this. Your agent can do it.</strong></p>${list(blocks)}</div>` : ''}
${warnings.length ? `<h2>Worth a look</h2>${list(warnings)}` : ''}
${changes.join('')}
${r.new_images ? `<h2>Images</h2>${list(r.new_images)}` : ''}
${r.code_changes ? `<h2>Code</h2><p>This draft also changes code. A developer looks at that on GitHub.</p>${list(r.code_changes)}` : ''}
${r.behind_live ? '<p>The live site changed after this draft was made. Publishing keeps those changes, and stops if both changed the same text.</p>' : ''}
${
  can
    ? `<form class="approve" method="post"><input type="hidden" name="proof" value="${esc(proof)}"><input type="hidden" name="version" value="${esc(r.version)}">
<label>What changes for a visitor? One line for the history.<input name="summary" maxlength="200" value="${esc(summary.slice(0, 200))}"></label>
<div class="actions"><button value="allow">${info.pull_request ? 'Open a pull request' : 'Put it live'}</button></div></form>`
    : info.can_publish
      ? ''
      : '<div class="approve"><p>Your GitHub account may change this site, but not publish it. Send this page to someone who may.</p></div>'
}
<p>Not right yet? Tell your agent what should be different, and open this page again.</p>`,
    STYLE,
  )
}

export function publishedPage({ login, proof, draft, done }: { login: string; proof: string; draft: string; done: Record<string, unknown> }) {
  const pages = (Array.isArray(done.pages) ? done.pages : []).filter((p): p is string => typeof p === 'string' && isWeb(p))
  const pr = typeof done.pull_request === 'string' && isWeb(done.pull_request) ? done.pull_request : null
  return page(
    'Published',
    `${top(login, proof)}<h1>${pr ? 'The pull request is open' : 'Published'}</h1><p>${esc(draft)}. ${esc(String(done.next ?? ''))}</p>
${pr ? `<p><a href="${esc(pr)}">${esc(pr)}</a></p>` : pages.map((p) => `<p><a href="${esc(p)}">${esc(p)}</a></p>`).join('')}`,
    STYLE,
  )
}
