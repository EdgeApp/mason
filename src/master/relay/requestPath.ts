/**
 * The path of a request's target, or '' when it is no address at all (`//`,
 * say), which no route matches. An upgrade listener that throws ends the
 * process, so none may parse the target by itself.
 */
export function requestPath(req: { url?: string }): string {
  try {
    return new URL(req.url ?? '/', 'http://node').pathname
  } catch {
    return ''
  }
}
