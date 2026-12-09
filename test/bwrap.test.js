import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildBwrapArgs, formatRun, normalizeConfig, resolveBwrap, runBwrap,
} from '../lib/bwrap.js'
import { normalizeMode, parseRun } from '../index.js'

const withRoot = async (fn) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-bwrap-test-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  try {
    return await fn({ root, workspace, stateDir: join(root, 'state') })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('parseRun keeps the command verbatim and strips leading flags', () => {
  assert.deepEqual(parseRun('run --net --ro echo hi  there'), {
    command: 'echo hi  there', network: true, readOnly: true,
  })
  assert.deepEqual(parseRun('run npm test'), { command: 'npm test', network: undefined, readOnly: false })
  assert.equal(parseRun('run --offline make').network, false)
})

test('normalizeMode accepts the documented aliases', () => {
  assert.equal(normalizeMode('full'), 'danger-full-access')
  assert.equal(normalizeMode('RO'), 'read-only')
  assert.equal(normalizeMode('workspace'), 'workspace-write')
  assert.throws(() => normalizeMode('wide'), /unknown mode/)
})

test('buildBwrapArgs mounts the synthetic home before the workspace', () => withRoot(({ workspace, stateDir }) => {
  const args = buildBwrapArgs({ workspace, stateDir, command: 'echo hi' })
  const homeMount = args.findIndex((arg, index) => arg === homedir() && args[index - 1] === '--tmpfs')
  const workspaceMount = args.findIndex((arg, index) => arg === workspace && args[index - 1] === '--bind')
  assert.ok(homeMount > 0, 'home tmpfs is present')
  assert.ok(workspaceMount > homeMount, 'workspace is bound after the home tmpfs')
  assert.ok(args.includes('--unshare-all'))
  assert.ok(args.includes('--disable-userns'))
  assert.deepEqual(args.slice(-4), ['--', 'bash', '-c', 'echo hi'])
}))

test('buildBwrapArgs uses a read-only workspace bind when asked', () => withRoot(({ workspace, stateDir }) => {
  const args = buildBwrapArgs({ workspace, stateDir, readOnly: true, command: 'true' })
  assert.ok(args.some((arg, index) => arg === workspace && args[index - 1] === '--ro-bind'))
}))

test('buildBwrapArgs refuses protected workspaces', () => {
  assert.throws(() => buildBwrapArgs({ workspace: '/', stateDir: '/tmp/x', command: 'true' }), /refusing/)
})

test('runBwrap executes a command and masks the host home', async () => withRoot(async ({ workspace, stateDir }) => {
  const config = normalizeConfig({})
  const info = resolveBwrap(config)
  const args = buildBwrapArgs({
    workspace, stateDir, command: 'printf ok; test ! -e "$HOME/.ssh" && printf " clean"',
  })
  const result = await runBwrap({
    bwrapPath: info.path, args, timeoutMs: 30000, maxOutputChars: 10000,
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, 'ok clean')
  assert.equal(result.stderr, '')
  assert.equal(result.timedOut, false)
  assert.match(formatRun(result), /^ok clean$/)
}))

test('runBwrap reports a non-zero exit without throwing', async () => withRoot(async ({ workspace, stateDir }) => {
  const config = normalizeConfig({})
  const info = resolveBwrap(config)
  const args = buildBwrapArgs({ workspace, stateDir, command: 'echo bad >&2; exit 3' })
  const result = await runBwrap({ bwrapPath: info.path, args, timeoutMs: 30000, maxOutputChars: 10000 })
  assert.equal(result.exitCode, 3)
  assert.match(formatRun(result), /\[stderr\]\nbad\n+\[exit code: 3\]$/)
}))
