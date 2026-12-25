/** Something the person can act on. The message goes back to Claude as it is. */
export class CmsError extends Error {
  override name = 'CmsError'
}

/** The branch moved between reading and writing. Safe to read again and retry. */
export class StaleError extends CmsError {
  override name = 'StaleError'
}
