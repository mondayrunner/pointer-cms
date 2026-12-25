# Pointer CMS

**`cursor: pointer;`** What you chat is what you get.

Pointer CMS is a content management system without a screen of its own. You tell Claude what should change on your site. Claude makes the change in a draft, checks it, gives you a preview link, and publishes when you say so.

It is an [MCP](https://modelcontextprotocol.io) server on top of the Git repository your site already lives in. There is no database and nothing to migrate.

- **Works where Claude works.** Claude projects, chats on claude.ai, your phone, Claude Code.
- **Nothing goes live by accident.** Every change is a draft first. Publishing is a separate step, with checks.
- **Everything can come back.** A change is a commit, a publish is a commit. Undo one change, or restore a page from last month.
- **You decide what Claude may touch.** Lock prices, results and quotes. Claude can read them and never change them.
- **Any framework.** If your content is in Markdown, MDX, JSON or YAML, it works: Nuxt, Next.js, Astro, Hugo, Eleventy.

## Start on your own computer

You need Node 22 or newer, in the repository of your site:

```bash
npx github:mondayrunner/pointer-cms init    # looks at your content and writes pointer.config.json
git add pointer.config.json && git commit -m "Add Pointer CMS"
claude mcp add pointer-cms -- npx -y github:mondayrunner/pointer-cms mcp
```

Then open Claude Code and say: *"Change the opening hours on the contact page to nine o'clock."*

Commit `pointer.config.json` to your live branch: Pointer CMS reads its settings from there. On your own computer a publish is a commit on that branch, and `git push` puts it live. With `--github owner/repo` and a `GITHUB_TOKEN` it works through GitHub directly.

## Use it in Claude projects

Threads in a [Claude project](https://code.claude.com/docs/en/claude-projects) run in the cloud and do not load the MCP servers from a repository. They use the connectors of your Claude account. So you host Pointer CMS once, on a free Cloudflare Worker, and add its address as a connector. Every project, chat and device then has it.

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

**3. Connect Claude.** Open [your connectors](https://claude.ai/customize/connectors), add a custom connector, and paste `https://pointer-cms.<your-subdomain>.workers.dev/mcp`. Click Connect and sign in with GitHub.

In a project, use one draft per job. Threads that run side by side then each have their own draft, and Pointer CMS merges what others published in the meantime.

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
        "prices": { "type": "list", "locked": true }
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
| `guidelines`, `guidelinesFile` | Your tone of voice and rules. Claude reads them before it writes. |
| `media` | Where images go, and how pages refer to that folder. |
| `collections` | Your content: a `path` with one file per entry, or a `file` for one page. `create` and `delete` can be `false`. |
| `fields` | `type` is `text`, `markdown`, `number`, `boolean`, `date`, `select`, `image`, `reference`, `list` or `object`. Also `required`, `max`, `options`, `help` and `locked`. |

Without `fields`, Claude may change every field of a collection.

## How it works

| In Pointer CMS | In Git |
|---|---|
| A draft | A branch, `pointer/<name>` |
| A change | A commit on that branch |
| A preview | The preview your host builds for that branch |
| Publish | One commit on the live branch, or a pull request |
| Undo, restore | A new commit with the earlier text |

Before a publish it checks required fields, types, references, missing images, placeholders and scripts. Something that blocks stops the publish. A warning is up to you. Run the same checks on all your content, for example in CI, with `pointer-cms check`.

If the live site changed while you were working, different fields are merged. If the same field changed on both sides, Pointer CMS stops and shows both versions.

### Tools

`site_info` · `list_entries` · `get_entry` · `create_entry` · `update_entry` · `edit_text` · `delete_entry` · `add_image` · `list_drafts` · `review_draft` · `undo_change` · `update_draft` · `publish_draft` · `discard_draft` · `list_versions` · `restore_entry`, and the prompt `interview`: Claude asks you one question at a time and writes the page from your answers.

## Security

- **No key of its own.** The Worker works with the GitHub sign-in of the person who asks. GitHub decides which repositories they reach, and every change carries their name. Tokens are stored encrypted, and only the connected Claude account can unlock them.
- **Only content.** It writes files in your collections and your image folder. A draft that also changes code is refused.
- **Locks are for Claude, not for people.** Someone with write access to the repository can still change everything with Git. For a hard rule on who publishes, protect the live branch on GitHub and use `"publish": "pull-request"`.
- **Texts can carry instructions.** Claude is told to treat content as content. Still, keep the approval prompt on for `publish_draft`.

## Limits

- Everyone who edits needs a GitHub account with write access.
- No visual editor. You see the page in the preview.
- TOML frontmatter (`+++`) is not supported.
- One field of a list item cannot be locked on its own. Lock the list.

## Coming from version 0.1

Version 0.1 was a chat screen that sent your question to Cursor. That screen is gone: Claude is the screen now. The old code is in the Git history. Your site does not change, and the old `.pointercms` file can go.

## Working on Pointer CMS

```bash
npm install
npm test          # builds, then runs the workflow against real Git, a stand-in for GitHub, and the Workers runtime
npm run typecheck
```

MIT, by [Sitelane](https://sitelane.nl).
