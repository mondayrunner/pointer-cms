#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { Cms } from './cms.js'
import { CONFIG_FILE } from './config.js'
import { CmsError } from './errors.js'
import { init } from './init.js'
import { createServer } from './mcp.js'
import { GitSource } from './source/git.js'
import { GitHubSource } from './source/github.js'

const HELP = `cursor: pointer;

Pointer CMS lets your AI agent edit, check, preview and publish the content in your Git repository.

  pointer-cms init     Look at the content in this repository and write ${CONFIG_FILE}
  pointer-cms check    Check all content on the live branch (exit code 1 if something blocks)
  pointer-cms mcp      Start the MCP server for this repository, over stdio

Options for check and mcp:
  --dir <path>              Another folder than this one
  --github <owner/repo>     Work through the GitHub API, with the token in GITHUB_TOKEN

It works with every agent that speaks MCP. Start the server with this command:
  npx -y github:mondayrunner/pointer-cms mcp
Agents on the web connect to the hosted version. The README has the setting for each agent.`

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { dir: { type: 'string' }, github: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
  const dir = values.dir ?? process.cwd()
  const source = () => {
    if (!values.github) return new GitSource(dir)
    if (!process.env.GITHUB_TOKEN) throw new CmsError('Set GITHUB_TOKEN to a token that may read and write the contents of the repository.')
    return new GitHubSource(values.github, process.env.GITHUB_TOKEN)
  }
  const command = values.help ? 'help' : (positionals[0] ?? 'help')

  if (command === 'mcp') {
    const s = source()
    // A new Cms per connection; stdout belongs to the protocol.
    serveStdio(() => createServer({ sites: { [s.name]: new Cms(s) } }))
    console.error(`Pointer CMS is serving ${s.name}`)
  } else if (command === 'init') {
    const r = init(dir)
    console.log(`Wrote ${r.config}`)
    console.log(r.collections.length ? `Collections: ${r.collections.join(', ')}` : `I found no content folders. Add your collections to ${CONFIG_FILE} by hand.`)
    if (r.locked.length) console.log(`Locked, so only a person changes them: ${r.locked.join(', ')}`)
    if (r.skipped.length) console.log(`Skipped, could not be read: ${r.skipped.join(', ')}`)
    console.log(`Read it through, commit it to your live branch, and connect your agent.`)
  } else if (command === 'check') {
    const found = await new Cms(source()).checkAll()
    for (const f of found) console.log(`${f.level === 'block' ? 'BLOCK  ' : 'warning'}  ${f.entry}  "${f.field}" ${f.message}`)
    const blocks = found.filter((f) => f.level === 'block').length
    console.log(found.length ? `${blocks} blocking, ${found.length - blocks} warnings` : 'All content is in order.')
    if (blocks) process.exitCode = 1
  } else {
    console.log(HELP)
    if (command !== 'help') process.exitCode = 1
  }
}

main().catch((e) => {
  console.error(e instanceof CmsError || e?.code?.startsWith?.('ERR_PARSE_ARGS') ? e.message : e)
  process.exitCode = 1
})
