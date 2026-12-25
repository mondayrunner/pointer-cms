import { describe, expect, it } from 'vitest'
import { setups, workflow } from './workflow.js'

workflow('git')

describe('on this computer', () => {
  it('moves the files along when the live branch is checked out, and never over unsaved work', async () => {
    const { cms, repo } = setups.git()
    repo.git('checkout', '-q', 'main')
    await cms.updateEntry('d', 'posts', 'hello', { title: 'A' })
    expect(await cms.publish('d')).toMatchObject({ next: expect.stringMatching(/git push origin main/) })
    expect(repo.git('status', '--porcelain')).toBe('')
    await cms.updateEntry('d', 'posts', 'hello', { title: 'B' })
    const { writeFileSync } = await import('node:fs')
    writeFileSync(`${repo.dir}/content/posts/hello.md`, 'mine')
    await expect(cms.publish('d')).rejects.toThrow(/unsaved changes/)
    expect(await cms.drafts()).toHaveLength(1)
  })
})
