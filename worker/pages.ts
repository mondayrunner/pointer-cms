import type { ConsentDescription } from '@cloudflare/workers-oauth-provider'

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const page = (title: string, body: string) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · Pointer CMS</title>
<style>
  :root { color-scheme: light dark; --bg: #fff; --ink: #14140f; --soft: #62625a; --line: #dcdcd4; --accent: #1d3fe0; }
  @media (prefers-color-scheme: dark) { :root { --bg: #14140f; --ink: #f4f4ee; --soft: #a5a59b; --line: #35352e; --accent: #9db0ff; } }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 1.0625rem/1.55 system-ui, sans-serif; }
  main { max-width: 34rem; margin: 0 auto; padding: 12vh 1.5rem 4rem; }
  h1 { font-size: 1.75rem; line-height: 1.2; letter-spacing: -.02em; margin: 0 0 1rem; text-wrap: balance; }
  p, li { color: var(--soft); } strong, code { color: var(--ink); }
  code { font: .95em ui-monospace, monospace; overflow-wrap: anywhere; }
  a { color: var(--accent); }
  .actions { display: flex; gap: .75rem; margin-top: 2rem; }
  button { font: inherit; padding: .65rem 1.25rem; border-radius: .5rem; border: 1px solid var(--line); background: none; color: var(--ink); cursor: pointer; }
  button[value=allow] { background: var(--ink); color: var(--bg); border-color: var(--ink); }
  button:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
<main>${body}</main>
</html>`

export function consentPage(d: ConsentDescription, handle: string) {
  const name = esc(d.clientName)
  return page(
    'Connect',
    `<h1>Let ${name} work on your content?</h1>
<p>${d.clientDomain ? `This app is published by <strong>${esc(d.clientDomain)}</strong>.` : 'This app registered itself, so its name is not verified.'} Access goes to <strong>${esc(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p><strong>This gives access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>' : ''}
<p>It can read, change and publish the content of the sites on this server, in your name and only where your GitHub account has write access.</p>
<p>Next, you sign in with GitHub.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${esc(handle)}">
<div class="actions"><button name="decision" value="allow">Allow and sign in</button><button name="decision" value="deny">Cancel</button></div>
</form>`,
  )
}

export const messagePage = (title: string, text: string) => page(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`)

export const homePage = (address: string, ready: boolean) =>
  page(
    'Connect your agent',
    ready
      ? `<h1>Connect your agent to your site</h1>
<p>Add this address to your agent as an MCP server. Some agents call it a connector or a plugin.</p>
<p><code>${esc(address)}</code></p>
<p>Then sign in with GitHub. The <a href="https://github.com/mondayrunner/pointer-cms#connect-your-agent">README</a> has the steps for each agent.</p>`
      : `<h1>Almost there</h1><p>This server still needs its settings: <code>GITHUB_REPOS</code>, <code>GITHUB_CLIENT_ID</code> and <code>GITHUB_CLIENT_SECRET</code>. The README explains each one.</p>`,
  )
