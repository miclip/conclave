/**
 * Give a test's Claude a HOME of its own, in an environment or in this process (#617).
 *
 * `CLAUDE_CONFIG_DIR` outranks `HOME`, and it reaches children. Redirecting `HOME` alone therefore
 * sandboxes nothing for an operator who sets it: trust and transcripts land in THEIR directory. It is
 * removed rather than pointed at the sandbox, because a directory of its own has a login of its own
 * and these tests need the operator's.
 *
 * One place, so that it can be tested without a live Claude, which is the only thing that uses it.
 */
const REPLACED = ['HOME', 'CLAUDE_CONFIG_DIR'] as const

/** Redirect `env`, and return what puts it back exactly: a name that was absent is absent again. */
export function redirectClaudeHome(env: Record<string, string | undefined>, home: string): () => void {
  const before = REPLACED.map((name) => [name, env[name]] as const)
  env['HOME'] = home
  delete env['CLAUDE_CONFIG_DIR']
  return () => {
    for (const [name, value] of before) {
      // Assigning undefined to `process.env` stores the word "undefined".
      if (value === undefined) delete env[name]
      else env[name] = value
    }
  }
}

/** Run `body` with `env` redirected, and put it back however `body` ends. */
export async function withClaudeHome<T>(
  env: Record<string, string | undefined>,
  home: string,
  body: () => Promise<T>,
): Promise<T> {
  const restore = redirectClaudeHome(env, home)
  try {
    return await body()
  } finally {
    restore()
  }
}
