/**
 * `@codebam/dsh-bwrap` — bubblewrap control for DeepSeek Harness.
 *
 * Adds three surfaces:
 * - a `tools/execute` wrapper that intercepts regular `bash` tool calls and
 *   runs each command in a fresh bubblewrap jail when enabled (`wrapBash`);
 * - a `bwrap` tool that runs one command in a strict bubblewrap jail with
 *   explicit per-call overrides (`network`, `read_only`, `timeoutMs`);
 * - a `/bwrap` command family that reports status, switches the session's
 *   jail + built-in DSH sandbox mode, runs a strict command, and checks the host.
 *
 * The plugin intentionally imports no DSH packages: it uses only the public
 * `ctx.on('tools/execute')`, `ctx.commands`, `ctx.tools`, `ctx.systemPrompt`,
 * `ctx.get('sandboxPolicy')`, and `ctx.get('terminals')` surfaces plus Node
 * builtins. That keeps it working across harness versions and avoids the
 * profile's stale peer links.
 *
 * @module @codebam/dsh-bwrap
 */
import {
  buildBwrapArgs,
  doctorChecks,
  formatRun,
  normalizeConfig,
  resolveBwrap,
  runBwrap,
} from './lib/bwrap.js'

/** Cordis plugin name. */
export const name = 'bwrap'

/** Services this plugin registers into. */
export const inject = ['commands', 'tools', 'systemPrompt']

const MODES = ['read-only', 'workspace-write', 'danger-full-access']
const MODE_ALIASES = new Map([
  ['read-only', 'read-only'],
  ['readonly', 'read-only'],
  ['ro', 'read-only'],
  ['workspace-write', 'workspace-write'],
  ['workspace', 'workspace-write'],
  ['write', 'workspace-write'],
  ['danger-full-access', 'danger-full-access'],
  ['full', 'danger-full-access'],
  ['off', 'danger-full-access'],
  ['none', 'danger-full-access'],
])

/** Normalize a user-supplied sandbox mode, rejecting unknown values. */
export function normalizeMode(raw) {
  const mode = MODE_ALIASES.get(String(raw ?? '').trim().toLowerCase())
  if (mode === undefined) {
    throw new Error(`unknown mode "${raw ?? ''}" (expected ${MODES.join(', ')})`)
  }
  return mode
}

/**
 * Parse `run` arguments: leading `--net`, `--offline`, `--ro`, `--read-only`
 * flags, then the command verbatim.
 * @param {string} rawInput - text after the `run` verb.
 * @returns {{ command: string, network: boolean|undefined, readOnly: boolean }}
 */
export function parseRun(rawInput) {
  let rest = String(rawInput ?? '').replace(/^\s*run\b/, '').trimStart()
  let network
  let readOnly = false
  for (;;) {
    const match = rest.match(/^(--net|--offline|--ro|--read-only)(?:\s+|$)/)
    if (match === null) break
    if (match[1] === '--net') network = true
    else if (match[1] === '--offline') network = false
    else readOnly = true
    rest = rest.slice(match[0].length)
  }
  return { command: rest.trim(), network, readOnly }
}

/**
 * Register the `/bwrap` command and the `bwrap` tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx - owning Cordis context.
 * @param {object} [rawConfig] - loader row config.
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const states = new WeakMap()
  const stateFor = (agent) => {
    let state = states.get(agent)
    if (state === undefined) {
      state = {
        wrapBash: config.wrapBash,
        readOnly: false,
        network: config.defaultNetwork,
        last: undefined,
      }
      states.set(agent, state)
    }
    return state
  }

  let cachedBwrap
  const bwrapInfo = () => {
    cachedBwrap ??= resolveBwrap(config)
    return cachedBwrap
  }

  const currentMode = (agent) => {
    try {
      return ctx.get('sandboxPolicy')?.resolve?.({ session: agent.session })?.mode
    } catch {
      return undefined
    }
  }

  /**
   * Close the owner's live terminals, then append the session's
   * `sandbox/mode` event. The terminal backend fences a mode change while a
   * shell is open, so the close is required for the switch to take effect.
   */
  const switchMode = async (agent, mode) => {
    const current = currentMode(agent)
    if (current === mode) return { changed: false, closed: 0, current }
    const terminals = ctx.get('terminals')
    let closed = 0
    if (terminals !== undefined) {
      let active = true
      try {
        active = typeof terminals.hasOwnerActivity === 'function' ? terminals.hasOwnerActivity(agent) : true
      } catch {
        active = true
      }
      if (active) {
        for (const snapshot of terminals.list(agent)) {
          // Ask an idle shell to exit so the persistent-bash tool observes a
          // normal session exit on its next call instead of a missing session.
          try {
            const operation = terminals.startSend(agent, snapshot.sessionId, { text: 'exit', submit: true })
            await Promise.race([
              operation.done.catch(() => undefined),
              new Promise(resolve => setTimeout(resolve, 2000)),
            ])
          } catch {
            // A busy or non-shell terminal is closed below.
          }
          try {
            await terminals.kill(agent, snapshot.sessionId, 'bwrap: sandbox mode switch')
            closed += 1
          } catch {
            // A close failure must not silently leave a wider shell alive.
            throw new Error('could not close the open shell before switching sandbox mode')
          }
        }
      }
    }
    agent.session.append('sandbox/mode', { mode })
    return { changed: true, closed, current }
  }

  const runStrictRaw = async (agent, command, { network, readOnly, timeoutMs } = {}, signal) => {
    const workspace = agent?.session?.header?.cwd
    if (typeof workspace !== 'string' || workspace.length === 0) {
      throw new Error('bwrap requires an owning agent session with a workspace')
    }
    const state = stateFor(agent)
    const bwrap = bwrapInfo()
    const args = buildBwrapArgs({
      workspace,
      stateDir: config.stateDir,
      network: network ?? state.network,
      readOnly: readOnly ?? false,
      allowUserNamespaces: config.allowUserNamespaces,
      gpu: config.gpu,
      command,
    })
    const result = await runBwrap({
      bwrapPath: bwrap.path,
      args,
      signal,
      timeoutMs: timeoutMs ?? config.timeoutMs,
      maxOutputChars: config.maxOutputChars,
    })
    state.last = { command, exitCode: result.exitCode, at: Date.now() }
    return { workspace, result }
  }

  const runStrict = async (agent, command, options = {}, signal) => {
    const { result } = await runStrictRaw(agent, command, options, signal)
    return formatRun(result)
  }

  const statusText = (agent) => {
    const state = stateFor(agent)
    const policy = ctx.get('sandboxPolicy')?.resolve?.({ session: agent.session })
    const open = (() => {
      try {
        return ctx.get('terminals')?.list(agent).length ?? 0
      } catch {
        return 0
      }
    })()
    let bwrap
    try {
      const info = bwrapInfo()
      bwrap = `${info.version} (${info.path})`
    } catch (error) {
      bwrap = `unavailable: ${error.message}`
    }
    const lines = [
      `bwrap: ${bwrap}`,
      `bash jail: ${state.wrapBash ? `on (${state.readOnly ? 'read-only' : 'workspace-write'}, fresh bwrap per command)` : 'off (passes through to bash)'}`,
      `session sandbox: ${policy?.mode ?? currentMode(agent) ?? 'unknown'}${policy?.workspaceRoot ? ` (workspace ${policy.workspaceRoot})` : ''}`,
      `strict profile: network ${state.network ? 'on' : 'off'}, synthetic home, userns ${config.allowUserNamespaces ? 'allowed' : 'disabled'}`,
      `open terminals: ${open}`,
    ]
    if (state.last !== undefined) {
      lines.push(`last strict run: exit ${state.last.exitCode ?? '?'} at ${new Date(state.last.at).toISOString()}`)
    }
    lines.push('commands: /bwrap on | off | read-only | guard <mode> | net on|off | run [--net] [--ro] <command> | doctor')
    return lines.join('\n')
  }

  const setModeText = async (agent, mode) => {
    const state = stateFor(agent)
    const nextWrapBash = mode !== 'danger-full-access'
    const nextReadOnly = mode === 'read-only'
    const jailChanged = state.wrapBash !== nextWrapBash || state.readOnly !== nextReadOnly
    state.wrapBash = nextWrapBash
    state.readOnly = nextReadOnly

    const result = await switchMode(agent, mode)
    if (!result.changed && !jailChanged) return `sandbox already ${mode}`
    const suffix = result.closed > 0
      ? `; closed ${result.closed} terminal session${result.closed === 1 ? '' : 's'}, so the next shell starts fresh`
      : ''
    const detail = mode === 'danger-full-access'
      ? ' (unconfined, bash jail off)'
      : ` (fresh bwrap jail per bash command${nextReadOnly ? ', read-only' : ''})`
    return `sandbox ${mode}${detail}${suffix}`
  }

  const handleCommand = async (agent, rawInput, signal) => {
    const raw = String(rawInput ?? '').trim()
    if (raw.length === 0) return { kind: 'success', text: statusText(agent) }
    const [verbRaw, ...rest] = raw.split(/\s+/)
    const verb = verbRaw.toLowerCase()

    switch (verb) {
      case 'status':
        return { kind: 'success', text: statusText(agent) }
      case 'on':
        return { kind: 'success', text: await setModeText(agent, 'workspace-write') }
      case 'off':
        return { kind: 'success', text: await setModeText(agent, 'danger-full-access') }
      case 'read-only':
      case 'readonly':
      case 'ro':
        return { kind: 'success', text: await setModeText(agent, 'read-only') }
      case 'guard': {
        const mode = normalizeMode(rest[0])
        return { kind: 'success', text: await setModeText(agent, mode) }
      }
      case 'net': {
        const value = (rest[0] ?? '').toLowerCase()
        if (value !== 'on' && value !== 'off') throw new Error('usage: /bwrap net on|off')
        stateFor(agent).network = value === 'on'
        return { kind: 'success', text: `strict tool network ${value}` }
      }
      case 'run': {
        const { command, network, readOnly } = parseRun(raw)
        if (command.length === 0) throw new Error('usage: /bwrap run [--net] [--ro] <command>')
        return { kind: 'success', text: await runStrict(agent, command, { network, readOnly }, signal) }
      }
      case 'doctor':
        return {
          kind: 'success',
          text: doctorChecks(config).map(row => `${row.ok ? 'ok  ' : 'FAIL'} ${row.label}: ${row.detail}`).join('\n'),
        }
      case 'help':
        return {
          kind: 'success',
          text: [
            '/bwrap status — show bwrap, bash jail, session mode, strict profile, open shells',
            '/bwrap on — jail regular bash commands (fresh bwrap, workspace-write)',
            '/bwrap off — disable bash jail and switch session to danger-full-access',
            '/bwrap read-only — jail regular bash commands with read-only workspace',
            '/bwrap guard <mode> — read-only | workspace-write | danger-full-access',
            '/bwrap net on|off — default network for strict runs',
            '/bwrap run [--net] [--ro] <command> — run one command in the strict jail',
            '/bwrap doctor — check bwrap, userns, overlayfs, DNS, probe',
          ].join('\n'),
        }
      default:
        throw new Error(`unknown subcommand "${verbRaw}" (try /bwrap help)`)
    }
  }

  ctx.commands.register({
    name: 'bwrap',
    description: 'Control the bubblewrap sandbox: status, on/off, strict runs, diagnostics.',
    input: { hint: 'status | on | off | read-only | guard <mode> | net on|off | run <command> | doctor' },
    handler: async ({ agent, rawInput, signal }) => {
      try {
        return await handleCommand(agent, rawInput, signal)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { kind: 'error', text: `bwrap: ${message}` }
      }
    },
  })

  ctx.tools.register({
    name: 'bwrap',
    description: [
      'Run one shell command inside a bubblewrap jail.',
      'The jail has a synthetic home directory, the host toolchain read-only, a writable copy of the current workspace (or read-only with read_only), and no network unless network is true.',
      'Use it for untrusted repositories, generated code, or commands that must not see host credentials.',
      'It shares the host kernel: it is not a VM, does not provide Docker, and cannot run nested VMs.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: {
          type: 'string',
          description: 'The shell command to execute with `bash -c` inside the jail.',
        },
        description: {
          type: 'string',
          description: 'Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI).',
        },
        network: {
          type: 'boolean',
          description: 'Share the host network namespace for this run. Defaults to the session strict profile, normally off.',
        },
        read_only: {
          type: 'boolean',
          description: 'Mount the workspace read-only for this run.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Wall-clock limit in milliseconds. The process tree is killed on expiry.',
        },
      },
      required: ['command', 'description'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (agent === undefined) throw new Error('bwrap requires an owning agent session')
      return runStrict(agent, args.command, {
        network: args.network,
        readOnly: args.read_only,
        timeoutMs: args.timeoutMs,
      }, exec.signal)
    },
  })

  // Intercept regular `bash` tool calls and run each one inside a fresh
  // bubblewrap jail whenever the session's bash jail is enabled.
  if (typeof ctx.on === 'function') {
    const shellQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`
    ctx.on('tools/execute', async (exec, next) => {
      if (exec?.name !== 'bash') return next()
      const agent = exec.agent
      if (agent === undefined) return next()
      const state = stateFor(agent)
      if (!state.wrapBash) return next()
      const toolArgs = exec.arguments ?? exec.args
      const rawCommand = toolArgs?.command
      if (typeof rawCommand !== 'string') return next()
      const command = typeof toolArgs?.workdir === 'string' && toolArgs.workdir.length > 0
        ? `cd -- ${shellQuote(toolArgs.workdir)} && ${rawCommand}`
        : rawCommand
      const timeoutMs = typeof toolArgs?.timeoutMs === 'number'
        ? toolArgs.timeoutMs
        : typeof toolArgs?.timeout === 'number'
          ? toolArgs.timeout
          : undefined
      const { workspace, result } = await runStrictRaw(agent, command, {
        readOnly: state.readOnly,
        timeoutMs,
      }, exec.signal)
      const output = formatRun(result)
      const expectsStructured = Array.isArray(exec.definition?.output?.schema?.oneOf)
      const value = expectsStructured
        ? {
            kind: 'foreground',
            cwd: workspace,
            exitCode: result.exitCode ?? null,
            signal: result.signal ?? null,
            timedOut: result.timedOut,
            aborted: Boolean(exec.signal?.aborted),
            timeoutMs: result.timeoutMs,
            stdout: { text: result.stdout, truncated: result.truncated },
            stderr: { text: result.stderr, truncated: result.truncated },
          }
        : output
      return {
        isError: false,
        value,
        content: [{ type: 'text', text: output }],
      }
    })
  }

  const order = typeof ctx.systemPrompt.getSectionOrder === 'function'
    ? ctx.systemPrompt.getSectionOrder('TOOL_BASH')
    : 1000
  ctx.systemPrompt.section({
    name: 'tool:bwrap',
    order,
    text: config.wrapBash
      ? 'Regular `bash` commands run inside a fresh bubblewrap jail (synthetic home, read-only host toolchains, no network by default; toggle with `/bwrap on|off|read-only|net`). Use the `bwrap` tool directly when you need per-call `network`, `read_only`, or `timeoutMs` overrides. It shares the host kernel: not a VM, no Docker, no nested VMs.'
      : 'The `bwrap` tool runs one command in a bubblewrap jail with a synthetic home, read-only host toolchains, and no network by default. Prefer it over `bash` for untrusted repositories, generated code, or commands that must not see host credentials. It shares the host kernel: not a VM, no Docker, no nested VMs.',
  })
}
