import { copyFile, cp, lstat, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'

// Owner-provisioned named credential homes beside the agent default binding.
// Unset keeps control/cli/<cli>; a name selects control/cli/profiles/<name>/<cli>
// with its own credentials and configuration. Ez never stores, copies or prints
// credentials; the native CLI logs in inside the home.
export const AUTH_PROFILE_CLIS: readonly string[] = ['codex', 'claude']
export const isAuthProfile = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value)

export const cliHome = (controlDir: string, cli: string, authProfile?: string): string => {
  if (authProfile === undefined) return path.join(controlDir, 'cli', cli)
  if (!isAuthProfile(authProfile) || !AUTH_PROFILE_CLIS.includes(cli)) throw new Error('Invalid auth profile selection')
  return path.join(controlDir, 'cli', 'profiles', authProfile, cli)
}

const realDirectory = (directory: string) => lstat(directory).then(stat => stat.isDirectory(), () => false)

// A named home exists only once the owner provisioned it as a real directory.
// Execution never creates, links or falls back from it.
export const provisionedHome = async (controlDir: string, cli: string, authProfile?: string): Promise<string> => {
  const home = cliHome(controlDir, cli, authProfile)
  if (authProfile !== undefined && !await realDirectory(home)) throw new Error(`Auth profile ${authProfile} is not provisioned for ${cli}`)
  return home
}

export const listAuthProfiles = async (controlDir?: string): Promise<{ cli: string; authProfile: string }[]> => {
  if (!controlDir) return []
  const names = await readdir(path.join(controlDir, 'cli', 'profiles')).catch(() => [] as string[])
  const found: { cli: string; authProfile: string }[] = []
  for (const authProfile of names.filter(isAuthProfile).sort())
    for (const cli of AUTH_PROFILE_CLIS)
      if (await realDirectory(cliHome(controlDir, cli, authProfile))) found.push({ cli, authProfile })
  return found
}

// Claude credentials for one home. Host-capable default homes share the
// installer login in place; named homes and isolated agents use only their
// own store, plus an optional owner-provisioned long-lived `oauth-token`.
export const claudeAuthEnvironment = async (home: string, authProfile?: string, isolated = process.env.EZ_ISOLATION === 'isolated'): Promise<NodeJS.ProcessEnv> => {
  const environment: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: home }
  if (!isolated && authProfile === undefined) environment.CLAUDE_SECURESTORAGE_CONFIG_DIR = ''
  const token = await readFile(path.join(home, 'oauth-token'), 'utf8').then(value => value.trim(), (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (token !== undefined) {
    if (!/^[A-Za-z0-9._-]{20,512}$/.test(token)) throw new Error('Invalid Claude token binding')
    environment.CLAUDE_CODE_OAUTH_TOKEN = token
  }
  return environment
}

export const credentialFiles = async (home: string, cli: string): Promise<string[]> => {
  const names = cli === 'codex' ? ['auth.json'] : ['oauth-token', '.credentials.json']
  // The isolated relay may have a different real UID from its effective UID.
  const present = await Promise.all(names.map(name =>
    stat(path.join(home, name)).then(entry => entry.isFile() ? name : undefined, () => undefined)))
  return present.filter(name => name !== undefined)
}

export const hostLoginScopes = async (controlDir: string): Promise<string[]> => {
  if (process.env.EZ_EXECUTOR_TRANSPORT !== 'host') return []
  // The host can see native secure storage that is outside the relay's mount.
  const heartbeat = await readFile(path.join(controlDir, 'host-executor', 'heartbeat.json'), 'utf8')
    .then(text => JSON.parse(text)).catch(() => undefined)
  return Array.isArray(heartbeat?.nativeLogins)
    ? heartbeat.nativeLogins.filter((scope: unknown) => typeof scope === 'string') : []
}

export const accountHomes = async (controlDir: string): Promise<{ cli: string; authProfile?: string }[]> => {
  const homes: { cli: string; authProfile?: string }[] = [...AUTH_PROFILE_CLIS.map(cli => ({ cli })), ...await listAuthProfiles(controlDir)]
  const hostLogins = await hostLoginScopes(controlDir)
  const bound = await Promise.all(homes.map(async home => {
    const scope = home.authProfile ? `${home.cli}@${home.authProfile}` : home.cli
    const files = await credentialFiles(cliHome(controlDir, home.cli, home.authProfile), home.cli)
    return files.length || hostLogins.includes(scope) ? home : undefined
  }))
  return bound.filter(home => home !== undefined)
}

// One Claude conversation spans the agent's Claude logins (fallback accounts).
// Its native session is a local transcript under the home that last served it,
// and --resume reads it from the current CLAUDE_CONFIG_DIR, so before resuming
// core copies the newest transcript of that session from a sibling home. Only
// session transcripts move, never credentials or configuration.
export const carryClaudeSession = async (controlDir: string, home: string, sessionId: string): Promise<void> => {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(sessionId)) throw new Error('Invalid native session ID')
  const homes = [home, ...[cliHome(controlDir, 'claude'), ...(await listAuthProfiles(controlDir))
    .filter(found => found.cli === 'claude').map(found => cliHome(controlDir, 'claude', found.authProfile))]
    .filter(candidate => path.resolve(candidate) !== path.resolve(home))]
  let newest: { home: string; project: string; modified: number } | undefined
  for (const candidate of homes)
    for (const project of await readdir(path.join(candidate, 'projects')).catch(() => [] as string[])) {
      const modified = await stat(path.join(candidate, 'projects', project, `${sessionId}.jsonl`)).then(entry => entry.isFile() ? entry.mtimeMs : undefined, () => undefined)
      if (modified !== undefined && (!newest || modified > newest.modified)) newest = { home: candidate, project, modified }
    }
  if (!newest || newest.home === home) return
  const source = path.join(newest.home, 'projects', newest.project), target = path.join(home, 'projects', newest.project)
  await mkdir(target, { recursive: true, mode: 0o700 })
  const temporary = path.join(target, `${sessionId}.jsonl.${process.pid}.tmp`)
  try {
    await copyFile(path.join(source, `${sessionId}.jsonl`), temporary)
    await rename(temporary, path.join(target, `${sessionId}.jsonl`))
  } finally { await rm(temporary, { force: true }) }
  // Session-side files (subagent transcripts, persisted tool results) when present.
  await cp(path.join(source, sessionId), path.join(target, sessionId), { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
}
