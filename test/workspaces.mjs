/** Runs the workspace service against real JJ repositories in a temporary directory. */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { WorktreeError, worktreeProjection } from '@deepseek-ai/dsh-experimental-worktree'
import { Session } from '@deepseek-ai/dsh-session-store'
import JjWorktreeService from '../worktree.js'
import { apply } from '../tool.js'

// Session data is a dependency of the session store, not of this package.
const storeRequire = createRequire(fs.realpathSync(new URL(import.meta.resolve('@deepseek-ai/dsh-session-store'))))
const { ArraySessionData } = await import(storeRequire.resolve('@deepseek-ai/dsh-session-data'))

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-jj-forge-')))
after(() => fs.rmSync(scratch, { recursive: true, force: true }))
const env = { ...process.env, JJ_USER: 'Test', JJ_EMAIL: 'test@example.invalid', JJ_CONFIG: '/dev/null' }
const jj = (cwd, ...args) => execFileSync('jj', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** Real path of the longest existing prefix, like DSH's local file system. */
function canonical(file) {
  try { return fs.realpathSync(file) } catch { return path.join(canonical(path.dirname(file)), path.basename(file)) }
}

const files = {
  resolve: async (file, { cwd = '/' } = {}) => canonical(path.resolve(cwd, file)),
  processPath: target => target,
  readText: async target => fs.readFileSync(target, 'utf8'),
  lstat: async file => {
    const info = fs.lstatSync(file, { throwIfNoEntry: false })
    return info && { type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other' }
  },
}

/** `state.fail(argv)` makes matching commands exit 1 without running. */
function subprocess(state) {
  return {
    resolveExecutable: async name => name,
    spawn({ argv, cwd }) {
      const output = { stdout: '', stderr: '' }
      const child = state.fail?.(argv) ? spawn('false') : spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
      for (const key of ['stdout', 'stderr']) child[key].on('data', data => { output[key] += data })
      const done = new Promise((ok, no) => { child.on('error', no); child.on('close', exitCode => ok({ exitCode })) })
      const read = key => ({ readFrom: () => ({ text: output[key], lossy: false }) })
      return { done, collected: { stdout: read('stdout'), stderr: read('stderr') }, terminate() {}, waitForExit: () => done.catch(() => {}) }
    },
  }
}

let count = 0
function setup({ colocate = true } = {}) {
  const root = path.join(scratch, `repo-${count += 1}`)
  fs.mkdirSync(root)
  jj(root, 'git', 'init', colocate ? '--colocate' : '--no-colocate', '.')
  fs.writeFileSync(path.join(root, 'base.txt'), 'base')
  jj(root, 'commit', '-m', 'base')
  const state = { cwd: root, fail: undefined }
  const header = { version: 4, id: 'test', createdAt: 0, cwd: root, isSeeded: false }
  const data = new ArraySessionData({ header, inheritedEventCount: 0, events: [] }, undefined)
  const agent = { session: Session.fromData(data, { mode: 'create' }) }
  const service = Object.create(JjWorktreeService.prototype, {
    ctx: { value: {
      fs: files,
      subprocess: subprocess(state),
      sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
      workingDirectory: { ensure: async () => state.cwd, set: async (_agent, dir) => { state.cwd = canonical(dir); return state.cwd } },
    } },
  })
  Object.assign(service, {
    config: { directory: '.agents/workspaces', jjCommand: 'jj', nodeCommand: 'node', gitCommand: 'git', timeoutMs: 15_000, graceMs: 100, maxOutputBytes: 65_536 },
    lifetime: new AbortController(),
    pending: new Set(),
    projection: { stateOf: session => session.snapshotEvents().reduce(worktreeProjection.apply, worktreeProjection.init(header, 0)) },
  })
  return { root, pool: path.join(root, '.agents/workspaces'), state, agent, service }
}

const has = (dir, file) => fs.existsSync(path.join(dir, file))
const change = dir => jj(dir, 'log', '--no-graph', '-r', '@', '-T', 'change_id')
const names = root => jj(root, 'workspace', 'list', '-T', 'name ++ "\\n"').trim().split('\n').sort()

/** One committed change and one uncommitted change that JJ has recorded; returns the working-copy change. */
function work(dir) {
  fs.writeFileSync(path.join(dir, 'done.txt'), 'done')
  jj(dir, 'commit', '-m', 'work')
  fs.writeFileSync(path.join(dir, 'pending.txt'), 'pending')
  return change(dir)
}

describe('JJ workspaces', { concurrency: 4, timeout: 50_000 }, () => {
  for (const colocate of [true, false]) {
    test(`restore brings back the latest work (colocated: ${colocate})`, async () => {
      const { root, agent, service } = setup({ colocate })
      const created = await service.create(agent, { name: 'one' })
      const last = work(created.path)
      fs.rmSync(created.path, { recursive: true })
      assert.deepEqual(await service.restore(agent, created), { path: created.path, branchRecreated: false })
      assert.ok(has(created.path, 'done.txt') && has(created.path, 'pending.txt'))
      assert.equal(change(created.path), last)
      assert.deepEqual(names(root), ['default', 'one'])
    })
  }

  test('a new workspace starts from the calling checkout\'s parents, including a merge', async () => {
    const { root, agent, service } = setup()
    const parents = dir => jj(dir, 'log', '--no-graph', '-r', '@-', '-T', 'commit_id ++ "\\n"').trim().split('\n').sort()
    const one = await service.create(agent, { name: 'one' })
    assert.ok(has(one.path, 'base.txt'))
    assert.deepEqual(parents(one.path), [one.baseCommit])
    work(one.path)
    jj(root, 'new', 'default@-', 'one@-')
    const two = await service.create(agent, { name: 'two' })
    assert.deepEqual(parents(two.path), parents(one.path))
    await service.exit(agent)
    const three = await service.create(agent, { name: 'three' })
    assert.deepEqual(parents(three.path), parents(root))
  })

  test('restore of a workspace left on a blank change starts from its last commit', async () => {
    const { agent, service } = setup()
    const created = await service.create(agent, { name: 'one' })
    fs.writeFileSync(path.join(created.path, 'done.txt'), 'done')
    jj(created.path, 'commit', '-m', 'work')
    fs.rmSync(created.path, { recursive: true })
    await service.restore(agent, created)
    assert.ok(has(created.path, 'done.txt'))
    assert.equal(jj(created.path, 'log', '--no-graph', '-r', '@-', '-T', 'description').trim(), 'work')
  })

  test('restore of a workspace JJ no longer knows uses the recorded base', async () => {
    const { root, agent, service } = setup()
    const created = await service.create(agent, { name: 'one' })
    fs.rmSync(created.path, { recursive: true })
    jj(root, 'workspace', 'forget', 'one')
    await service.restore(agent, created)
    assert.ok(has(created.path, 'base.txt'))
  })

  test('a failed restore keeps the workspace, and a retry gets the latest work', async () => {
    const { root, state, agent, service } = setup()
    const created = await service.create(agent, { name: 'one' })
    const last = work(created.path)
    fs.rmSync(created.path, { recursive: true })
    state.fail = argv => argv.includes('add')
    await assert.rejects(service.restore(agent, created), { code: 'WORKTREE_COMMAND_FAILED' })
    assert.deepEqual(names(root), ['default', 'one'])
    state.fail = undefined
    await service.restore(agent, created)
    assert.equal(change(created.path), last)
  })

  test('enter recreates a registered workspace whose directory is missing', async () => {
    const { root, state, agent, service } = setup()
    const created = await service.create(agent, { name: 'one' })
    work(created.path)
    state.cwd = root
    fs.rmSync(created.path, { recursive: true })
    const entered = await service.enter(agent, { name: 'one' })
    assert.deepEqual(entered, { path: created.path, branch: 'one', repositoryRoot: root })
    assert.ok(has(created.path, 'pending.txt'))
  })

  test('from inside a workspace, siblings are found and new ones are not nested', async () => {
    const { root, pool, state, agent, service } = setup()
    const one = await service.create(agent, { name: 'one' })
    work(one.path)
    const two = await service.create(agent, { name: 'two' })
    assert.equal(two.path, path.join(pool, 'two'))
    assert.equal(two.repositoryRoot, root)
    // It starts from the calling workspace's parents, not from the main checkout's.
    assert.ok(has(two.path, 'done.txt') && !has(two.path, 'pending.txt'))
    assert.equal((await service.enter(agent, { name: 'one' })).path, one.path)
    assert.equal(state.cwd, one.path)
    assert.equal((await service.exit(agent)).branch, 'one')
    assert.equal(state.cwd, root)
    await service.enter(agent, { name: 'one' })
    const three = await service.create(agent, { name: 'three', from: '@' })
    assert.ok(has(three.path, 'pending.txt'))
  })

  test('enter refuses the main checkout and reports unknown names', async () => {
    const { agent, service } = setup()
    await assert.rejects(service.enter(agent, { name: 'default' }), { code: 'WORKTREE_INVALID_ARGUMENT' })
    await assert.rejects(service.enter(agent, { name: 'nope' }), { code: 'WORKTREE_NOT_FOUND' })
  })

  test('create reuses the path of a workspace that was deleted and forgotten', async () => {
    const { root, state, agent, service } = setup()
    const created = await service.create(agent, { name: 'one' })
    state.cwd = root
    fs.rmSync(created.path, { recursive: true })
    jj(root, 'workspace', 'forget', 'one')
    assert.equal((await service.create(agent, { name: 'one' })).path, created.path)
  })

  test('enter_worktree enters an existing workspace and otherwise creates one', async () => {
    const calls = []
    const tools = {}
    apply({
      tools: { register: tool => { tools[tool.name] = tool } },
      worktrees: {
        async enter(_agent, { name }) {
          calls.push('enter')
          if (name !== 'old') throw new WorktreeError('missing', 'WORKTREE_NOT_FOUND')
          return { path: '/old', branch: 'old', repositoryRoot: '/r' }
        },
        async create(_agent, { name }) {
          calls.push('create')
          return { path: '/new', branch: name, baseCommit: 'c', repositoryRoot: '/r' }
        },
      },
    })
    const run = args => tools.enter_worktree.execute(args, { agent: {} })
    assert.equal((await run({ name: 'old' })).created, false)
    assert.equal((await run({ name: 'new' })).created, true)
    assert.deepEqual(calls, ['enter', 'enter', 'create'])
  })
})
