export interface FileChange {
  path: string
  status: 'added' | 'modified' | 'removed'
}

export interface Commit {
  sha: string
  parents: string[]
  message: string
  author: string
  date: string
}

/** null removes the file */
export type Files = Map<string, string | Uint8Array | null>

export interface CommitInput {
  branch: string
  message: string
  files: Files
  /** The files go on top of this commit's tree. */
  base: string
  /** The branch must still be at the first parent, otherwise StaleError. */
  parents: string[]
}

/** Where the content lives. Git is the only database: a draft is a branch, a change is a commit. */
export interface Source {
  /** "owner/repo" or the folder, for messages */
  name: string
  head(branch: string): Promise<string | null>
  /** Paths of all files under a folder. */
  list(dir: string, ref: string): Promise<string[]>
  read(paths: string[], ref: string): Promise<Map<string, string | null>>
  exists(path: string, ref: string): Promise<boolean>
  branches(prefix: string): Promise<{ name: string; sha: string }[]>
  createBranch(name: string, sha: string): Promise<void>
  deleteBranch(name: string): Promise<void>
  commit(input: CommitInput): Promise<string>
  /** What `head` has that `base` does not, oldest commit first. */
  compare(base: string, head: string): Promise<{ mergeBase: string; commits: Commit[]; files: FileChange[] }>
  commitFiles(sha: string): Promise<FileChange[]>
  log(branch: string, limit: number): Promise<Commit[]>
  /** The person this source works for, and what they may do. */
  access(): Promise<{ role: Role; login: string | null }>
  /** What is still needed before a publish is live, if anything. */
  afterPublish?(branch: string): string
  pullRequest?(input: { branch: string; base: string; title: string; body: string }): Promise<{ number: number; url: string; created: boolean }>
  previewUrl?(sha: string): Promise<string | null>
}

export type Role = 'none' | 'read' | 'write' | 'maintain' | 'admin'
