import { describe, expect, it } from 'vitest'
import { CONFIG } from './repo.js'
import { setups, workflow } from './workflow.js'

workflow('github')

describe('on GitHub', () => {
  it('opens a pull request when the site works that way', async () => {
    const { cms, repo, github } = setups.github({ ...CONFIG, publish: 'pull-request' })
    const before = repo.count()
    await cms.updateEntry('pr', 'posts', 'hello', { title: 'A' })
    expect(await cms.publish('pr', 'New title')).toMatchObject({ live: false, pull_request: 'https://github.com/acme/bakery/pull/1' })
    expect(github!.pulls[0]).toMatchObject({ title: 'New title', head: 'pointer/pr', base: 'main' })
    expect(await cms.publish('pr')).toMatchObject({ next: expect.stringMatching(/already open/) })
    expect(github!.pulls).toHaveLength(1)
    expect(repo.count()).toBe(before)
  })

  it('follows the roles on GitHub', async () => {
    const { cms, github } = setups.github({ ...CONFIG, publishers: 'maintain' })
    github!.permissions = { pull: true, push: true }
    await cms.updateEntry('d', 'posts', 'hello', { title: 'A' })
    expect((await cms.info()).you).toMatchObject({ can_edit: true, can_publish: false })
    await expect(cms.publish('d')).rejects.toThrow(/"maintain" role/)
    github!.permissions = { pull: true }
    await expect(cms.updateEntry('d', 'posts', 'hello', { title: 'B' })).rejects.toThrow(/"write" role/)
  })

  it('explains a protected branch and an ended sign-in', async () => {
    const { cms, github } = setups.github()
    await cms.updateEntry('d', 'posts', 'hello', { title: 'A' })
    github!.protectedMain = true
    await expect(cms.publish('d')).rejects.toThrow(/"publish": "pull-request"/)
    github!.tokens.clear()
    await expect(cms.review('d')).rejects.toThrow(/connect Pointer CMS again/)
  })
})
