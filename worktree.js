import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { CREATED_RECORD, WorktreeError, worktreeProjection } from '@deepseek-ai/dsh-experimental-worktree'
import { randomBytes } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'

/** Plugin record type of an existing checkout the Session entered. */
const ENTERED_RECORD = 'plugin:worktree/entered'

const PREPARE_POOL = `
import fs from 'node:fs/promises';
import path from 'node:path';
const [pool] = process.argv.slice(1);
await fs.mkdir(path.dirname(pool), { recursive: true });
let created = false;
try { await fs.mkdir(pool); created = true; }
catch (error) { if (error.code !== 'EEXIST' || !(await fs.stat(pool)).isDirectory()) throw error; }
if (created) await fs.writeFile(path.join(pool, '.gitignore'), '*\\n', { flag: 'wx' });
`

/** Native Jujutsu workspace implementation of Forge's worktree service. */
export default class JjWorktreeService extends Service {
  static inject = ['workingDirectory', 'fs', 'subprocess', 'sandbox', 'sandboxPolicy', 'sessionProjections']
  static Config = z.object({
    directory: z.string().default('.agents/workspaces'),
    jjCommand: z.string().default('jj'),
    nodeCommand: z.string().default('node'),
    timeoutMs: z.number().default(300_000),
    graceMs: z.number().default(3_000),
    maxOutputBytes: z.number().default(65_536),
  })

  constructor(ctx, config) {
    super(ctx, 'worktrees')
    this.config = config
    if (!relativePath(config.directory)) throw new Error('jj-worktree: directory must be relative and contain no dot segments')
    if (config.jjCommand.trim() === '' || config.nodeCommand.trim() === '') throw new Error('jj-worktree: executable names must not be empty')
    for (const key of ['timeoutMs', 'graceMs', 'maxOutputBytes']) {
      if (!Number.isSafeInteger(config[key]) || config[key] <= 0) throw new Error(`jj-worktree: ${key} must be a positive integer`)
    }
    this.lifetime = new AbortController()
    this.pending = new Set()
    this.projection = undefined
    ctx.effect(() => async () => {
      this.lifetime.abort(new WorktreeError('JJ workspace service disposed', 'WORKTREE_UNAVAILABLE'))
      await Promise.allSettled(this.pending)
    }, 'jj-worktree: active operations')
  }

  async [Service.init]() {
    this.projection = await this.ctx.sessionProjections.register(worktreeProjection)
  }

  /** Create a native JJ workspace and enter it as the Session's working directory. */
  async create(agent, request = {}, signal, onPhase) {
    const operation = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operation.throwIfAborted()
    return await this.track(this.createWorkspace(agent, request, operation, onPhase))
  }

  async createWorkspace(agent, request, operation, onPhase) {
    onPhase?.('prepare')
    const name = request.name ?? generatedName(agent.session.id)
    if (!validName(name)) throw new WorktreeError('JJ workspace name must contain letters, digits, dots, underscores, or hyphens', 'WORKTREE_INVALID_ARGUMENT')
    if (request.from !== undefined && (typeof request.from !== 'string' || request.from.length === 0)) {
      throw new WorktreeError('JJ revision must be a non-empty string', 'WORKTREE_INVALID_ARGUMENT')
    }
    const cwd = await this.ctx.workingDirectory.ensure(agent, operation)
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    const rootText = await this.run(policy, cwd, ['root'], operation)
    const rootTarget = await this.ctx.fs.resolve(rootText.trim(), { cwd, signal: operation })
    const repositoryRoot = this.ctx.fs.processPath(rootTarget)
    const poolTarget = await this.ctx.fs.resolve(this.config.directory, { cwd: repositoryRoot, signal: operation })
    const pool = this.ctx.fs.processPath(poolTarget)
    const pathTarget = await this.ctx.fs.resolve(name, { cwd: pool, signal: operation })
    const path = this.ctx.fs.processPath(pathTarget)
    if (await this.ctx.fs.lstat(path, undefined, operation) !== undefined) {
      throw new WorktreeError(`JJ workspace path already exists: ${path}`, 'WORKTREE_ALREADY_EXISTS')
    }

    const baseCommit = await this.resolveBase(policy, cwd, request.from, operation)
    await this.preparePool(policy, repositoryRoot, pool, operation)
    const args = ['workspace', 'add', '--name', name]
    if (request.from !== undefined) args.push(`--revision=${request.from}`)
    args.push(path)
    onPhase?.('checkout')
    await this.run(policy, repositoryRoot, args, operation)
    operation.throwIfAborted()
    const canonicalPath = await this.ctx.workingDirectory.set(agent, path, operation)
    const created = { path: canonicalPath, branch: name, baseCommit, repositoryRoot }
    appendPluginRecord(agent.session, CREATED_RECORD, created)
    return created
  }

  /** Enter an existing JJ workspace in the workspace pool of the current checkout. */
  async enter(agent, request, signal) {
    const operation = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operation.throwIfAborted()
    return await this.track(this.enterWorkspace(agent, request, operation))
  }

  async enterWorkspace(agent, request, operation) {
    const name = request?.name
    if (!validName(name)) throw new WorktreeError('JJ workspace name must contain letters, digits, dots, underscores, or hyphens', 'WORKTREE_INVALID_ARGUMENT')
    const cwd = await this.ctx.workingDirectory.ensure(agent, operation)
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    const rootText = await this.run(policy, cwd, ['root'], operation)
    const rootTarget = await this.ctx.fs.resolve(rootText.trim(), { cwd, signal: operation })
    const repositoryRoot = this.ctx.fs.processPath(rootTarget)
    const listed = await this.run(policy, repositoryRoot, ['workspace', 'list', '-T', 'name ++ "\\n"'], operation)
    const names = listed.split(/\r?\n/).map(entry => entry.trim()).filter(Boolean)
    if (!names.includes(name)) {
      throw new WorktreeError(`cannot enter JJ workspace ${JSON.stringify(name)}: it is not registered in this repository`, 'WORKTREE_NOT_FOUND')
    }
    const poolTarget = await this.ctx.fs.resolve(this.config.directory, { cwd: repositoryRoot, signal: operation })
    const pool = this.ctx.fs.processPath(poolTarget)
    const pathTarget = await this.ctx.fs.resolve(name, { cwd: pool, signal: operation })
    const path = this.ctx.fs.processPath(pathTarget)
    if (await this.ctx.fs.lstat(path, undefined, operation) === undefined) {
      throw new WorktreeError(`cannot enter JJ workspace ${JSON.stringify(name)}: ${path} does not exist`, 'WORKTREE_NOT_FOUND')
    }
    const canonicalPath = await this.ctx.workingDirectory.set(agent, path, operation)
    const entered = { path: canonicalPath, branch: name, repositoryRoot }
    appendPluginRecord(agent.session, ENTERED_RECORD, entered)
    return entered
  }

  /** Return the Session to the source checkout of the JJ workspace it is in. */
  async exit(agent, signal) {
    const operation = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operation.throwIfAborted()
    return await this.track(this.exitWorkspace(agent, operation))
  }

  async exitWorkspace(agent, operation) {
    const cwd = await this.ctx.workingDirectory.ensure(agent, operation)
    const state = this.projection.stateOf(agent.session)
    let left
    for (const worktree of [...state.entered, ...state.created.map(creation => creation.worktree)]) {
      if (within(worktree.path, cwd) && (left === undefined || worktree.path.length >= left.path.length)) left = worktree
    }
    if (left === undefined) {
      throw new WorktreeError(`cannot exit a worktree: no recorded workspace contains the working directory ${JSON.stringify(cwd)}`, 'WORKTREE_NOT_ENTERED')
    }
    await this.ctx.workingDirectory.set(agent, left.repositoryRoot, operation)
    return left
  }

  /** Restore a missing workspace directory from its recorded JJ commit. */
  async restore(agent, request, signal, onPhase) {
    const operation = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operation.throwIfAborted()
    return await this.track(this.restoreWorkspace(agent, request, operation, onPhase))
  }

  async restoreWorkspace(agent, request, operation, onPhase) {
    onPhase?.('prepare')
    if (!validName(request.branch)) throw new WorktreeError('Recorded JJ workspace name is invalid', 'WORKTREE_INVALID_ARGUMENT')
    if (typeof request.path !== 'string' || request.path.length === 0 || typeof request.repositoryRoot !== 'string' || request.repositoryRoot.length === 0) {
      throw new WorktreeError('Recorded JJ workspace path and source root are required', 'WORKTREE_INVALID_ARGUMENT')
    }
    if (await this.ctx.fs.lstat(request.path, undefined, operation) !== undefined) {
      throw new WorktreeError(`JJ workspace path already exists: ${request.path}`, 'WORKTREE_ALREADY_EXISTS')
    }
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    await this.run(policy, request.repositoryRoot, ['workspace', 'forget', request.branch], operation)
    const poolTarget = await this.ctx.fs.resolve(this.config.directory, { cwd: request.repositoryRoot, signal: operation })
    const pool = this.ctx.fs.processPath(poolTarget)
    await this.preparePool(policy, request.repositoryRoot, pool, operation)
    onPhase?.('checkout')
    await this.run(policy, request.repositoryRoot, [
      'workspace', 'add', '--name', request.branch, `--revision=${request.baseCommit}`, request.path,
    ], operation)
    return { path: request.path, branchRecreated: false }
  }

  /** JJ workspaces are retained on archive; Forge can query cleanup through this compatible no-op. */
  async cleanupOf() {
    return null
  }

  async track(operation) {
    this.pending.add(operation)
    try { return await operation }
    finally { this.pending.delete(operation) }
  }

  async resolveBase(policy, cwd, from, signal) {
    const revision = from === undefined ? '@-' : from
    const value = await this.run(policy, cwd, ['log', '--no-graph', `--revisions=${revision}`, '-T', 'commit_id ++ "\\n"'], signal)
    const base = value.split(/\r?\n/).find(line => line.length > 0)
    if (base === undefined) throw new WorktreeError(`JJ revision did not resolve to a commit: ${revision}`, 'WORKTREE_COMMAND_FAILED')
    return base
  }

  async preparePool(policy, root, pool, signal) {
    await this.run(policy, root, [this.config.nodeCommand, '--input-type=module', '-e', PREPARE_POOL, pool], signal)
  }

  async run(policy, cwd, args, signal) {
    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const commandSignal = AbortSignal.any([signal, timeout])
    commandSignal.throwIfAborted()
    const isNode = args[0] === this.config.nodeCommand
    const executableName = isNode ? this.config.nodeCommand : this.config.jjCommand
    const commandArgs = isNode
      ? args.slice(1)
      : ['--config', 'signing.behavior=drop', ...args]
    const executable = await this.ctx.subprocess.resolveExecutable(executableName, undefined, commandSignal)
    const command = [executable, ...commandArgs]
    const argv = policy.mode === 'danger-full-access'
      ? command
      : (await this.ctx.sandbox.confine(command, { ...policy, mode: policy.mode }, commandSignal)).argv
    const child = this.ctx.subprocess.spawn({
      argv,
      cwd,
      signal: commandSignal,
      graceMs: this.config.graceMs,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: this.config.maxOutputBytes },
        stderr: { maxBytes: this.config.maxOutputBytes },
      },
    })
    try {
      const outcome = await child.done
      commandSignal.throwIfAborted()
      const stdout = child.collected.stdout.readFrom(0)
      const stderr = child.collected.stderr.readFrom(0)
      if (outcome.exitCode !== 0) {
        throw new WorktreeError(`jj command failed (${outcome.signal ?? outcome.exitCode}): ${stderr.text.trim()}`, 'WORKTREE_COMMAND_FAILED')
      }
      if (stdout.lossy || stderr.lossy) throw new WorktreeError('JJ command output exceeded the configured size limit', 'WORKTREE_OUTPUT_TOO_LARGE')
      return stdout.text
    } finally {
      child.terminate()
      await child.waitForExit()
    }
  }
}

function validName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes('..')
}

function relativePath(value) {
  return value.length > 0 && !value.includes('\\') && !value.includes(':')
    && value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..')
}

function within(root, path) {
  const rest = relative(root, path)
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))
}

function generatedName(sessionId) {
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(sessionId)?.[0]
  return uuid === undefined
    ? `dsh-${randomBytes(4).toString('hex')}`
    : `dsh-${uuid.slice(0, 8).toLowerCase()}-${randomBytes(2).toString('hex')}`
}
