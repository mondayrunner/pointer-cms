import { z } from 'zod'
import { CmsError } from './errors.js'

export const CONFIG_FILE = 'pointer.config.json'

const relativePath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((s) => s === '..' || s === '.' || s === '' || s === '.git'), {
    message: 'must be a path inside the repository, like "content/blog"',
  })

const field = z.strictObject({
  type: z.enum(['text', 'markdown', 'number', 'boolean', 'date', 'select', 'image', 'reference', 'list', 'object']).default('text'),
  label: z.string().optional(),
  help: z.string().optional().describe('What belongs in this field. The agent reads it.'),
  required: z.boolean().default(false),
  max: z.number().int().positive().optional().describe('Most characters (text) or items (list). Longer gives a warning.'),
  options: z.array(z.string()).optional().describe('Allowed values of a select'),
  collection: z.string().optional().describe('The collection a reference points to'),
  locked: z.boolean().default(false).describe('An agent can read it but never change it: prices, results, quotes, legal text'),
  get fields(): z.ZodOptional<z.ZodRecord<z.ZodString, typeof field>> {
    return z.record(z.string(), field).optional().describe('What every item of a list has')
  },
})

const collection = z
  .strictObject({
    label: z.string().optional(),
    help: z.string().optional(),
    path: relativePath.optional().describe('Folder with one file per entry'),
    file: relativePath.optional().describe('One file: a single page or a settings file'),
    format: z.enum(['md', 'mdx', 'json', 'yaml', 'yml']).optional(),
    url: z.string().startsWith('/').optional().describe('Address on the site, e.g. "/blog/{slug}"'),
    create: z.boolean().default(true),
    delete: z.boolean().default(true),
    fields: z.record(z.string(), field).default({}),
  })
  .refine((c) => !!c.path !== !!c.file, { message: 'needs either "path" (a folder) or "file" (one page)' })

const config = z
  .strictObject({
    $schema: z.string().optional(),
    name: z.string().optional(),
    url: z.url().optional(),
    branch: z.string().regex(/^[\w][\w./-]*$/).default('main').describe('The branch your live site is built from'),
    publish: z.enum(['merge', 'pull-request']).default('merge'),
    publishers: z.enum(['write', 'maintain', 'admin']).default('write').describe('GitHub role needed to publish'),
    preview: z.string().optional().describe('Preview address, e.g. "https://{branch}.my-site.pages.dev{path}"'),
    guidelines: z.string().optional().describe('Tone of voice and rules. The agent reads them before it writes.'),
    guidelinesFile: relativePath.optional().describe('The same, from a file in the repository'),
    media: z
      .strictObject({
        path: relativePath.describe('Folder for images, e.g. "public/images"'),
        url: z.string().startsWith('/').describe('How pages refer to that folder, e.g. "/images"'),
      })
      .optional(),
    collections: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'use lowercase letters, digits and hyphens'), collection),
  })
  .superRefine((c, ctx) => {
    const check = (fields: Record<string, z.infer<typeof field>>, at: string[]) => {
      for (const [key, f] of Object.entries(fields)) {
        const path = [...at, key]
        if (f.type === 'select' && !f.options?.length) ctx.addIssue({ code: 'custom', path, message: 'a select needs "options"' })
        if (f.type === 'reference' && !c.collections[f.collection ?? '']) ctx.addIssue({ code: 'custom', path, message: 'a reference needs "collection", the name of a collection in this file' })
        if (f.fields && f.type !== 'list') ctx.addIssue({ code: 'custom', path, message: 'only a list has "fields"; for a group, write the path, like "seo.title"' })
        else if (f.fields) check(f.fields, [...path, 'fields'])
      }
    }
    for (const [name, col] of Object.entries(c.collections)) check(col.fields, ['collections', name, 'fields'])
  })

export type Config = z.infer<typeof config>
export type Collection = Config['collections'][string]
export type Field = Collection['fields'][string]
export type Fields = Record<string, Field>
export type Format = NonNullable<Collection['format']>

export function parseConfig(text: string): Config {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (e) {
    throw new CmsError(`${CONFIG_FILE} is not valid JSON: ${(e as Error).message}`)
  }
  const result = config.safeParse(raw)
  if (!result.success) {
    const lines = result.error.issues.map((i) => `- ${i.path.join('.') || '(top level)'}: ${i.message}`)
    throw new CmsError(`${CONFIG_FILE} has mistakes:\n${lines.join('\n')}`)
  }
  return result.data
}
