# Pointer CMS

**`cursor: pointer;`** What you chat is what you get.

Pointer CMS is a content management system without an editor to learn. You tell your AI agent what should change on your site. The agent makes the change in a draft, checks it, gives you a preview link, and publishes when you say so.

It is an [MCP](https://modelcontextprotocol.io) server on top of the Git repository your site already lives in. There is no database and nothing to migrate.

- **Works with the agent you have.** Claude, ChatGPT, Codex, Cursor, VS Code, Gemini CLI: anything that speaks MCP. You can switch, or use two at once. Your content does not notice.
- **Nothing goes live by accident.** Every change is a draft first. Publishing is a separate step, with checks.
- **Everything can come back.** A change is a commit, a publish is a commit. Undo one change, or restore a page from last month.
- **You decide what an agent may touch.** Lock prices, results and quotes. An agent can read them, and Pointer CMS refuses to change them.
- **Any framework.** If your content is in Markdown, MDX, JSON or YAML, it works: Nuxt, Next.js, Astro, Hugo, Eleventy.

## Start on your own computer

You need Node 22 or newer. In the repository of your site:

```bash
npx github:mondayrunner/pointer-cms init    # looks at your content and writes pointer.config.json
git add pointer.config.json && git commit -m "Add Pointer CMS"
```

Then [connect your agent](#connect-your-agent) and say: *"Change the opening hours on the contact page to nine o'clock."*

Commit `pointer.config.json` to your live branch: Pointer CMS reads its settings from there. On your own computer a publish is a commit on that branch, and `git push` puts it live. With `--github owner/repo` and a `GITHUB_TOKEN` it works through GitHub directly.

## Connect your agent

There are two ways in, with the same tools behind both:

- **A command**, for an agent on your computer: `npx -y github:mondayrunner/pointer-cms mcp`
- **An address**, for an agent on the web, in the cloud or on your phone: `https://pointer-cms.<your-subdomain>.workers.dev/mcp`. You [host it once](#host-it-for-agents-on-the-web) yourself.

| Agent | On your computer | With the address |
|---|---|---|
| Claude Code | `claude mcp add pointer-cms -- npx -y github:mondayrunner/pointer-cms mcp` | `claude mcp add --transport http pointer-cms <address>` |
| Claude on the web, phone and in projects | | [Connectors](https://claude.ai/customize/connectors), add a custom connector |
| Codex | `codex mcp add pointer-cms -- npx -y github:mondayrunner/pointer-cms mcp` | `codex mcp add pointer-cms --url <address>` |
| ChatGPT on the web | | [Plugins](https://chatgpt.com/plugins), the plus button, Add custom MCP server ([more](https://developers.openai.com/api/docs/guides/developer-mode)) |
| Gemini CLI | `gemini mcp add pointer-cms npx -- -y github:mondayrunner/pointer-cms mcp` | `gemini mcp add --transport http pointer-cms <address>` |
| Cursor | `.cursor/mcp.json`, see below | the same file, with `"url": "<address>"` |
| VS Code | Command palette: MCP: Add Server, Command | MCP: Add Server, HTTP |

Most other agents read a file like this:

```json
{
  "mcpServers": {
    "pointer-cms": {
      "command": "npx",
      "args": ["-y", "github:mondayrunner/pointer-cms", "mcp"]
    }
  }
}
```

The command works on the repository in the folder it is started from. If your agent starts it somewhere else, add `"--dir", "/path/to/your-site"`. Agents change their settings often; when a line above no longer fits, look for "MCP server" in the documentation of your agent.

## Host it for agents on the web

An agent on the web cannot start a command on your computer. So you host Pointer CMS once, on a free Cloudflare Worker, and give your agents its address.

**1. Make a GitHub App** at [github.com/settings/apps/new](https://github.com/settings/apps/new)

| Setting | Value |
|---|---|
| Homepage URL | `https://pointer-cms.<your-subdomain>.workers.dev` |
| Callback URL | the same address with `/callback` |
| Expire user authorization tokens | on |
| Webhook, Active | off |
| Repository permissions | Contents: read and write. Pull requests: read and write. Deployments: read |

Generate a client secret, and install the app on the repositories of your sites only.

**2. Deploy the Worker**

```bash
git clone https://github.com/mondayrunner/pointer-cms && cd pointer-cms && npm install
# in wrangler.jsonc: "GITHUB_REPOS": "you/your-site"   (comma-separated for more sites)
npx wrangler deploy
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```

**3. Connect.** Give your agent the address `https://pointer-cms.<your-subdomain>.workers.dev/mcp` ([where to put it](#connect-your-agent)) and sign in with GitHub.

**4. Approve in your browser.** An agent that is connected this way cannot put anything live. It gives you a link to a page on your own server: `/review`. You sign in with GitHub, read what goes out and what comes in, open the preview, and publish. The page has no editor; for a change, ask your agent. With `"publish": "pull-request"` the agent opens the pull request, and you approve it on GitHub.

Use one draft per job. Agents and conversations that run side by side then each have their own draft, and Pointer CMS merges what others published in the meantime.

A good fit is a [Claude project](https://code.claude.com/docs/en/claude-projects): its threads run in the cloud and use the connectors of your account, so every thread can edit the site.

## Settings

`pointer.config.json`, in the root of your site's repository:

```json
{
  "name": "Harbour Bakery",
  "url": "https://bakery.example",
  "branch": "main",
  "publish": "merge",
  "preview": "https://{branch}.bakery.pages.dev{path}",
  "guidelines": "Short sentences. We, not I. Never call bread artisanal.",
  "media": { "path": "public/images", "url": "/images" },
  "collections": {
    "news": {
      "path": "content/news",
      "format": "md",
      "url": "/news/{slug}",
      "fields": {
        "title": { "required": true, "max": 60 },
        "date": { "type": "date", "required": true },
        "cover": { "type": "image" }
      }
    },
    "home": {
      "file": "content/home.json",
      "url": "/",
      "fields": {
        "hero": { "type": "object" },
        "prices": {
          "type": "list",
          "fields": {
            "name": { "required": true },
            "amount": { "type": "number", "required": true, "locked": true }
          }
        }
      }
    }
  }
}
```

| Setting | What it does |
|---|---|
| `branch` | The branch your live site is built from. Default `main`. Pointer CMS finds this file on `main` or `master`. |
| `publish` | `merge` puts a draft on the live branch. `pull-request` opens a pull request for a person to approve. |
| `publishers` | The GitHub role needed to publish: `write` (default), `maintain` or `admin`. |
| `preview` | Address of a preview. `{branch}` becomes `pointer-<draft>`, `{path}` the address of the page. Without it, Pointer CMS uses the address your host reports to GitHub. |
| `guidelines`, `guidelinesFile` | Your tone of voice and rules. The agent reads them before it writes. |
| `media` | Where images go, and how pages refer to that folder. |
| `collections` | Your content: a `path` with one file per entry, or a `file` for one page. `create` and `delete` can be `false`. |
| `fields` | `type` is `text`, `markdown`, `number`, `boolean`, `date`, `select`, `image`, `reference`, `list` or `object`. Also `required`, `max`, `options`, `help` and `locked`. A `list` can have `fields` of its own: what every item has. |

Without `fields`, an agent may change every field of a collection.

In the example an agent can rename a product, but not change an amount. It can add a product at the end; publishing then waits until a person fills in the amount, because that field is required and locked.

## How it works

| In Pointer CMS | In Git |
|---|---|
| A draft | A branch, `pointer/<name>` |
| A change | A commit on that branch |
| A preview | The preview your host builds for that branch |
| Publish | One commit on the live branch, or a pull request |
| Undo, restore | A new commit with the earlier text |

Before a publish it checks required fields, types, references, missing images, placeholders and scripts. Something that blocks stops the publish. Code is refused earlier, when the agent writes it, because your host already builds a draft for its preview. A warning is up to you. Run the same checks on all your content, for example in CI, with `pointer-cms check`.

If the live site changed while you were working, different fields are merged. If the same field changed on both sides, Pointer CMS stops and shows both versions.

### Tools

`site_info` · `list_entries` · `get_entry` · `create_entry` · `update_entry` · `edit_text` · `delete_entry` · `add_image` · `list_drafts` · `review_draft` · `undo_change` · `update_draft` · `publish_draft` · `discard_draft` · `list_versions` · `restore_entry`, and the prompt `interview`: the agent asks you one question at a time and writes the page from your answers. No prompts in your agent? Say "interview me for a new page".

## Security

- **No key of its own.** The Worker works with the GitHub sign-in of the person who asks. GitHub decides which repositories they reach, and every change carries their name. Tokens are stored encrypted, and only the agent you connected, or the browser you signed in with, can unlock them.
- **Only content.** It writes files in your collections and your image folder. A draft that also changes code is refused.
- **What you approve is what goes live.** Publishing needs the version from the review. If anything was added to the draft since, it is refused. On the hosted version a person publishes, on the approval page: the sign-in of an agent does not work there. An agent on your own computer publishes itself, and Pointer CMS cannot see whether you said yes. If it has to be a person there too, use `"publish": "pull-request"` and protect the live branch.
- **No scripts.** New scripts, event handlers, embeds and, in MDX, expressions and imports are refused. What a developer put there stays. Files with the extension `.md` are treated as Markdown; if your site runs those as MDX, rename them to `.mdx`.
- **Locks hold inside Pointer CMS.** A person, or a coding agent that also has your files open, can still change everything with Git.
- **Texts can carry instructions.** Agents are told to treat content as content, and not every agent listens equally well. Keep the approval prompt on for `publish_draft`.

## Limits

- Everyone who edits needs a GitHub account with write access.
- No visual editor. You see the page in the preview, and the changes on the approval page.
- TOML frontmatter (`+++`) is not supported.
- In a list with a locked field, an agent cannot move or remove items that have a value there. A person does that.

## Coming from version 0.1

Version 0.1 was a chat screen that sent your question to Cursor. That screen is gone: your own agent is the screen now. The old code is in the Git history. Your site does not change, and the old `.pointercms` file can go.

## Working on Pointer CMS

```bash
npm install
npm test          # builds, then runs the workflow against real Git, a stand-in for GitHub, and the Workers runtime
npm run typecheck
```

MIT, by [Sitelane](https://sitelane.nl).
