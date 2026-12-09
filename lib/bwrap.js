/**
 * Bubblewrap profile construction and execution for the `bwrap` DSH plugin.
 *
 * The profile is deliberately narrow: the host toolchain is read-only, the
 * workspace is the only persistent write, `$HOME` is a synthetic tmpfs, and
 * the network namespace is empty unless the caller opts in. It is a
 * same-kernel jail for fallible agents, not a VM.
 *
 * @module @codebam/dsh-bwrap/bwrap
 */
import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path'
import process from 'node:process'

const GIB = 1024 ** 3
const MAX_TMP_BYTES = 4 * GIB
const MAX_HOME_BYTES = 2 * GIB

/** Directories that must never be handed to an agent as a writable workspace. */
const PROTECTED_WORKSPACES = new Set([
  '/', '/nix', '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64',
  '/proc', '/sys', '/dev', '/tmp', '/run', '/var', '/boot', '/home',
])

/** Sandbox-owned state directories mapped into the synthetic home. */
const STATE_BINDS = [
  ['cache', '.cache'],
  ['npm', '.npm'],
  ['cargo', '.cargo'],
  ['go', 'go'],
  ['config', '.config'],
  ['data', '.local/share'],
]

/** Resolved plugin configuration. */
export const DEFAULT_CONFIG = Object.freeze({
  bwrapPath: 'bwrap',
  stateDir: join(homedir(), '.local/state/agent-sandbox'),
  wrapBash: true,
  defaultNetwork: false,
  allowUserNamespaces: false,
  gpu: false,
  maxOutputChars: 60000,
  timeoutMs: 120000,
})

/**
 * Merge and validate plugin configuration.
 * @param {object} [raw] - the loader-supplied row config.
 * @returns {typeof DEFAULT_CONFIG} the resolved config.
 */
export function normalizeConfig(raw = {}) {
  const config = { ...DEFAULT_CONFIG, ...raw }
  for (const key of ['bwrapPath', 'stateDir']) {
    if (typeof config[key] !== 'string' || config[key].trim().length === 0) {
      throw new Error(`bwrap: config.${key} must be a non-empty string`)
    }
  }
  for (const key of ['wrapBash', 'defaultNetwork', 'allowUserNamespaces', 'gpu']) {
    if (typeof config[key] !== 'boolean') throw new Error(`bwrap: config.${key} must be a boolean`)
  }
  for (const key of ['maxOutputChars', 'timeoutMs']) {
    if (!Number.isFinite(config[key]) || config[key] <= 0) {
      throw new Error(`bwrap: config.${key} must be a positive number`)
    }
  }
  config.stateDir = resolve(config.stateDir)
  return config
}

/** Canonicalize an existing directory, rejecting a non-directory or relative path. */
function canonicalDir(value, label) {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) {
    throw new Error(`bwrap: ${label} must be an absolute path`)
  }
  let resolved
  try {
    resolved = realpathSync(value)
  } catch (error) {
    throw new Error(`bwrap: ${label} does not exist: ${value}`, { cause: error })
  }
  if (!statSync(resolved).isDirectory()) throw new Error(`bwrap: ${label} is not a directory: ${value}`)
  return resolved
}

/** Find the first executable named `name` on PATH. */
function findOnPath(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir.length === 0) continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // keep looking
    }
  }
  return undefined
}

/** Resolve a bash binary that exists inside the read-only host mounts. */
function findBash() {
  for (const candidate of ['/run/current-system/sw/bin/bash', '/bin/bash', '/usr/bin/bash']) {
    if (existsSync(candidate)) return candidate
  }
  const found = findOnPath('bash')
  if (found !== undefined) return found
  throw new Error('bwrap: no bash executable found for the jail')
}

/** Resolve the bubblewrap binary and its version. */
export function resolveBwrap(config = DEFAULT_CONFIG) {
  const candidates = [config.bwrapPath, '/run/current-system/sw/bin/bwrap', '/usr/bin/bwrap', '/usr/local/bin/bwrap']
  const seen = new Set()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (isAbsolute(candidate) && !existsSync(candidate)) continue
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 3000 })
    if (probe.status === 0) {
      const version = (probe.stdout ?? '').trim().split('\n')[0] || 'unknown'
      const resolved = isAbsolute(candidate) ? candidate : (findOnPath(candidate) ?? candidate)
      return { path: resolved, version }
    }
  }
  throw new Error(
    'bwrap: bubblewrap not found. Install it (on NixOS: nix shell nixpkgs#bubblewrap) '
    + 'or set config.bwrapPath to the bwrap executable.',
  )
}

/** Create the sandbox-owned state directories. */
export function ensureStateDirs(stateDir) {
  if (!isAbsolute(stateDir)) throw new Error('bwrap: stateDir must be absolute')
  for (const sub of ['cache', 'npm', 'cargo', 'go', 'config', 'data']) {
    mkdirSync(join(stateDir, sub), { recursive: true, mode: 0o700 })
  }
  accessSync(stateDir, constants.W_OK)
  return stateDir
}

/** Add an optional read-only host mount. */
function addOptionalBind(args, source, target) {
  if (existsSync(source)) args.push('--ro-bind', source, target)
}

/**
 * Build the complete bwrap argument vector, including the command.
 *
 * Mount order matters: the synthetic home is mounted first, then the
 * workspace is bound over it. A workspace inside the home directory therefore
 * remains visible instead of being shadowed by the tmpfs.
 *
 * @param {object} options - profile inputs.
 * @param {string} options.workspace - absolute workspace directory.
 * @param {string} [options.home] - host home path to mask.
 * @param {string} options.stateDir - sandbox-owned cache root.
 * @param {boolean} [options.network] - share the host network namespace.
 * @param {boolean} [options.readOnly] - mount the workspace read-only.
 * @param {boolean} [options.allowUserNamespaces] - allow nested user namespaces.
 * @param {boolean} [options.gpu] - expose /dev/dri and /dev/kfd.
 * @param {string} options.command - shell command passed to bash -c.
 * @returns {string[]} the argument vector (without the bwrap binary).
 */
export function buildBwrapArgs(options) {
  const {
    workspace, home = homedir(), stateDir, network = false, readOnly = false,
    allowUserNamespaces = false, gpu = false, command,
  } = options
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new Error('bwrap: command must be a non-empty string')
  }
  const ws = canonicalDir(workspace, 'workspace')
  const homePath = canonicalDir(home, 'home')
  if (PROTECTED_WORKSPACES.has(ws)) throw new Error(`bwrap: refusing to use ${ws} as a writable workspace`)
  if (ws === homePath || homePath.startsWith(ws + sep)) {
    throw new Error('bwrap: workspace must not be the home directory or an ancestor of it')
  }
  ensureStateDirs(stateDir)
  const bash = findBash()

  const args = [
    '--unshare-all', '--unshare-user', '--cap-drop', 'ALL',
    '--die-with-parent', '--new-session', '--hostname', 'agent-sandbox',
    '--ro-bind', '/nix', '/nix',
  ]
  addOptionalBind(args, '/run/current-system', '/run/current-system')
  addOptionalBind(args, '/usr', '/usr')
  args.push('--ro-bind', '/etc', '/etc')
  if (existsSync('/etc/ssh')) args.push('--tmpfs', '/etc/ssh')
  args.push('--tmpfs', '/bin', '--symlink', bash, '/bin/bash', '--symlink', bash, '/bin/sh')
  args.push('--proc', '/proc', '--dev', '/dev')
  args.push('--size', String(MAX_TMP_BYTES), '--tmpfs', '/tmp')
  args.push('--dir', '/run')
  if (network) addOptionalBind(args, '/run/systemd/resolve', '/run/systemd/resolve')
  args.push('--size', String(MAX_HOME_BYTES), '--tmpfs', homePath)
  for (const [sub, target] of STATE_BINDS) {
    args.push('--bind', join(stateDir, sub), join(homePath, target))
  }
  args.push(readOnly ? '--ro-bind' : '--bind', ws, ws)
  if (gpu) {
    if (existsSync('/dev/dri')) args.push('--dev-bind', '/dev/dri', '/dev/dri')
    if (existsSync('/dev/kfd')) args.push('--dev-bind', '/dev/kfd', '/dev/kfd')
    addOptionalBind(args, '/run/opengl-driver', '/run/opengl-driver')
  }
  if (!allowUserNamespaces) args.push('--disable-userns')
  if (network) args.push('--share-net')

  const path = [
    '/run/current-system/sw/bin',
    `/etc/profiles/per-user/${process.env.USER ?? ''}/bin`,
    '/usr/bin', '/bin', process.env.PATH ?? '',
  ].filter(part => part.length > 0).join(delimiter)
  const cert = ['/etc/ssl/certs/ca-bundle.crt', '/etc/ssl/certs/ca-certificates.crt'].find(p => existsSync(p))

  args.push(
    '--clearenv',
    '--setenv', 'HOME', homePath,
    '--setenv', 'USER', process.env.USER ?? 'agent',
    '--setenv', 'LOGNAME', process.env.USER ?? 'agent',
    '--setenv', 'SHELL', '/bin/bash',
    '--setenv', 'TERM', process.env.TERM ?? 'xterm-256color',
    '--setenv', 'LANG', process.env.LANG ?? 'C.UTF-8',
    '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'PAGER', 'cat',
    '--setenv', 'GIT_PAGER', 'cat',
    '--setenv', 'PATH', path,
    '--setenv', 'XDG_RUNTIME_DIR', '/tmp/runtime',
    '--setenv', 'XDG_CACHE_HOME', join(homePath, '.cache'),
    '--setenv', 'XDG_CONFIG_HOME', join(homePath, '.config'),
    '--setenv', 'XDG_DATA_HOME', join(homePath, '.local/share'),
  )
  if (cert !== undefined) args.push('--setenv', 'SSL_CERT_FILE', cert)
  args.push('--chdir', ws, '--', 'bash', '-c', command)
  return args
}

/** Build an abort-shaped error for the shared tool pipeline. */
function abortError() {
  const error = new Error('bwrap command aborted')
  error.name = 'AbortError'
  error.code = 'ABORTED'
  return error
}

/**
 * Run one bwrap command, capturing bounded output.
 *
 * @param {object} options - execution inputs.
 * @param {string} options.bwrapPath - bubblewrap binary.
 * @param {string[]} options.args - argument vector from {@link buildBwrapArgs}.
 * @param {AbortSignal} [options.signal] - caller cancellation.
 * @param {number} options.timeoutMs - wall-clock limit; the process group is killed.
 * @param {number} options.maxOutputChars - retained characters per stream.
 * @returns {Promise<{stdout: string, stderr: string, exitCode: number|null, signal: string|null, timedOut: boolean, truncated: boolean, timeoutMs: number}>}
 */
export function runBwrap({ bwrapPath, args, signal, timeoutMs, maxOutputChars }) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('bwrap: timeoutMs must be positive')
  if (!Number.isFinite(maxOutputChars) || maxOutputChars <= 0) throw new Error('bwrap: maxOutputChars must be positive')
  if (signal?.aborted) return Promise.reject(abortError())

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bwrapPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let truncated = false
    let settled = false
    const capAt = Math.max(maxOutputChars * 2, 4096)

    const append = (current, chunk) => {
      const next = current + chunk
      if (next.length <= capAt) return next
      truncated = true
      return next.slice(-maxOutputChars)
    }
    child.stdout?.on('data', (chunk) => { stdout = append(stdout, chunk.toString()) })
    child.stderr?.on('data', (chunk) => { stderr = append(stderr, chunk.toString()) })

    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    const onAbort = () => {
      aborted = true
      child.kill('SIGKILL')
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (error) => settle(rejectPromise, error))
    child.on('close', (code, closeSignal) => {
      if (aborted) {
        settle(rejectPromise, abortError())
        return
      }
      if (stdout.length > maxOutputChars) {
        stdout = stdout.slice(-maxOutputChars)
        truncated = true
      }
      if (stderr.length > maxOutputChars) {
        stderr = stderr.slice(-maxOutputChars)
        truncated = true
      }
      settle(resolvePromise, {
        stdout, stderr, exitCode: code, signal: closeSignal, timedOut, truncated, timeoutMs,
      })
    })
  })
}

/** Render a finished run into the model-facing text. */
export function formatRun(result) {
  let body = result.stdout
  if (result.stderr.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${result.stderr}`
  }
  if (body.trim().length === 0) body = '(no output)'
  if (result.truncated) body += '\n[output truncated]'
  if (result.timedOut) body += `\n[timed out after ${result.timeoutMs}ms]`
  else if (result.signal !== null && result.signal !== undefined) body += `\n[killed by ${result.signal}]`
  else if (result.exitCode !== 0 && result.exitCode !== null) body += `\n[exit code: ${result.exitCode}]`
  return body
}

/** Read a small host fact, returning undefined when it is unavailable. */
function readFact(path) {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return undefined
  }
}

/**
 * Environment checks for `/bwrap doctor`.
 * @param {typeof DEFAULT_CONFIG} config - resolved config.
 * @returns {{ ok: boolean, label: string, detail: string }[]} one row per check.
 */
export function doctorChecks(config) {
  const checks = []
  let info
  try {
    info = resolveBwrap(config)
    checks.push({ ok: true, label: 'bwrap', detail: `${info.version} (${info.path})` })
  } catch (error) {
    checks.push({ ok: false, label: 'bwrap', detail: error.message })
    return checks
  }

  const usernsClone = readFact('/proc/sys/kernel/unprivileged_userns_clone')
  const maxUserns = readFact('/proc/sys/user/max_user_namespaces')
  checks.push({
    ok: usernsClone === undefined ? Number(maxUserns ?? 0) > 0 : usernsClone === '1',
    label: 'user namespaces',
    detail: usernsClone === undefined ? `max_user_namespaces=${maxUserns ?? '?'}` : `unprivileged_userns_clone=${usernsClone}`,
  })

  const filesystems = readFact('/proc/filesystems') ?? ''
  checks.push({ ok: filesystems.split('\n').some(line => line.trim().endsWith('overlay')), label: 'kernel overlayfs', detail: 'host supports overlay mounts' })
  checks.push({ ok: existsSync('/nix/store'), label: 'nix store', detail: '/nix ro mount source' })
  checks.push({ ok: existsSync('/run/systemd/resolve'), label: 'dns files', detail: '/run/systemd/resolve for networked runs' })

  const help = spawnSync(info.path, ['--help'], { encoding: 'utf8', timeout: 3000 })
  const helpText = `${help.stdout ?? ''}${help.stderr ?? ''}`
  checks.push({ ok: helpText.includes('--disable-userns'), label: '--disable-userns', detail: 'bwrap 0.8+' })

  const probe = spawnSync(info.path, [
    '--unshare-all', '--unshare-user',
    '--ro-bind', '/nix', '/nix',
    '--ro-bind', '/bin', '/bin',
    '--proc', '/proc', '--dev', '/dev',
    '--', '/bin/sh', '-c', 'true',
  ], { encoding: 'utf8', timeout: 5000 })
  checks.push({
    ok: probe.status === 0,
    label: 'functional probe',
    detail: probe.status === 0 ? 'bwrap can build a namespace' : `${(probe.stderr ?? '').trim() || `exit ${probe.status}`}`,
  })

  try {
    ensureStateDirs(config.stateDir)
    checks.push({ ok: true, label: 'state dir', detail: config.stateDir })
  } catch (error) {
    checks.push({ ok: false, label: 'state dir', detail: error.message })
  }
  return checks
}
