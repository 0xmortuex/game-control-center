// Simple exclude globs. A pattern without a slash ("*.tmp", "node_modules") matches any single
// file or folder name; a pattern with a slash matches the path inside the source folder.
// "*" and "?" stay within one name, "**" spans folders. Matching ignores case, like Windows does.

function toRegex(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === '*' && glob[i + 1] === '*') {
      i++
      // "**/" means "any folders, or none", so "**/x" matches "x" and "a/b/x" but not "ax".
      if (glob[i + 1] === '/') {
        re += '(?:.*/)?'
        i++
      } else re += '.*'
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, 'i')
}

export interface ExcludeMatcher {
  /** relPath uses forward slashes and is relative to the source folder. */
  (relPath: string, name: string): boolean
}

export function compileExcludes(patterns: string[]): ExcludeMatcher {
  const byName: RegExp[] = []
  const byPath: RegExp[] = []
  for (const raw of patterns) {
    const p = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!p) continue
    if (p.includes('/')) byPath.push(toRegex(p))
    else byName.push(toRegex(p))
  }
  return (relPath, name) => byName.some((r) => r.test(name)) || byPath.some((r) => r.test(relPath))
}
