import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { CREATED_RECORD, WorktreeError, worktreeProjection } from '@deepseek-ai/dsh-experimental-worktree'
import { randomBytes } from 'node:crypto'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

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
    gitCommand: z.string().default('git'),
    timeoutMs: z.number().default(300_000),
    graceMs: z.number().default(3_000),
    maxOutputBytes: z.number().default(65_536),
  })

  constructor(ctx, config) {
    super(ctx, 'worktrees')
    this.config = config
    if (!relativePath(config.directory)) throw new Error('jj-worktree: directory must be relative and contain no dot segments')
    if ([config.jjCommand, config.nodeCommand, config.gitCommand].some(command => command.trim() === '')) throw new Error('jj-worktree: executable names must not be empty')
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
    const checkoutRoot = await this.checkoutRoot(policy, cwd, operation)
    const repositoryRoot = await this.mainRoot(checkoutRoot, operation)
    const pool = await this.poolPath(repositoryRoot, operation)
    const pathTarget = await this.ctx.fs.resolve(name, { cwd: pool, signal: operation })
    const path = this.ctx.fs.processPath(pathTarget)
    if (await this.ctx.fs.lstat(path, undefined, operation) !== undefined) {
      throw new WorktreeError(`JJ workspace path already exists: ${path}`, 'WORKTREE_ALREADY_EXISTS')
    }

    const bases = await this.resolveBases(policy, cwd, request.from, operation)
    await this.preparePool(policy, repositoryRoot, pool, operation)
    // Always explicit: JJ's own default is the closest immutable ancestor, which is the empty root commit without a remote.
    const args = ['workspace', 'add', '--name', name, ...bases.map(base => `--revision=${base}`), path]
    onPhase?.('checkout')
    await this.dropMissingGitWorktree(policy, repositoryRoot, path, operation)
    // Run in the calling checkout, whose sparse patterns JJ copies.
    await this.run(policy, checkoutRoot, args, operation)
    operation.throwIfAborted()
    const canonicalPath = await this.ctx.workingDirectory.set(agent, path, operation)
    const created = { path: canonicalPath, branch: name, baseCommit: bases[0], repositoryRoot }
    appendPluginRecord(agent.session, CREATED_RECORD, created)
    return created
  }

  /** Enter an existing JJ workspace of the repository, recreating its directory when it is missing. */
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
    const repositoryRoot = await this.mainRoot(await this.checkoutRoot(policy, cwd, operation), operation)
    if (!await this.registered(policy, repositoryRoot, name, operation)) {
      throw new WorktreeError(`cannot enter JJ workspace ${JSON.stringify(name)}: it is not registered in this repository`, 'WORKTREE_NOT_FOUND')
    }
    const path = await this.workspacePath(policy, repositoryRoot, name, operation)
    if (path === repositoryRoot) {
      throw new WorktreeError(`JJ workspace ${JSON.stringify(name)} is the main checkout; use exit_worktree to return to it`, 'WORKTREE_INVALID_ARGUMENT')
    }
    if (await this.ctx.fs.lstat(path, undefined, operation) === undefined) {
      await this.recreate(policy, repositoryRoot, { name, path }, operation)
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

  /** Restore a missing workspace directory at the last commit JJ recorded for it. */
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
    const repositoryRoot = await this.mainRoot(request.repositoryRoot, operation)
    // The Session's own root may be the missing directory, so confine to the source checkout, as Forge does.
    const policy = { ...this.ctx.sandboxPolicy.resolve({ session: agent.session }), workspaceRoot: repositoryRoot }
    await this.recreate(policy, repositoryRoot, {
      name: request.branch, path: request.path, baseCommit: request.baseCommit,
    }, operation, onPhase)
    return { path: request.path, branchRecreated: false }
  }

  /**
   * Recreate a missing workspace directory where its work left off. `baseCommit` is used only when JJ no
   * longer knows the workspace. A failure after the workspace was forgotten puts its registration back,
   * so a retry still finds its latest commit.
   */
  async recreate(policy, repositoryRoot, { name, path, baseCommit }, operation, onPhase) {
    const known = await this.registered(policy, repositoryRoot, name, operation)
    const target = known
      ? await this.lastPosition(policy, repositoryRoot, name, operation)
      : { revisions: [baseCommit], edit: undefined }
    const pool = await this.poolPath(repositoryRoot, operation)
    if (dirname(path) === pool) await this.preparePool(policy, repositoryRoot, pool, operation)
    onPhase?.('checkout')
    await this.dropMissingGitWorktree(policy, repositoryRoot, path, operation)
    try {
      if (known) await this.run(policy, repositoryRoot, ['workspace', 'forget', name], operation)
      await this.run(policy, repositoryRoot, [
        'workspace', 'add', '--name', name, ...target.revisions.map(revision => `--revision=${revision}`), path,
      ], operation)
    } catch (error) {
      if (known) await this.undoForget(policy, repositoryRoot, name)
      throw error
    }
    if (target.edit === undefined) return
    try {
      await this.run(policy, path, ['edit', target.edit], operation)
    } catch {
      // The files are already there, on top of the commit, when JJ refuses to edit it (such as an immutable one).
      operation.throwIfAborted()
    }
  }

  /** Where to recreate a workspace: on its working-copy commit, or on that commit's parents when it is blank. */
  async lastPosition(policy, repositoryRoot, name, operation) {
    const current = `${JSON.stringify(name)}@`
    const text = await this.run(policy, repositoryRoot, [
      'log', '--no-graph', `--revisions=${current}`, '-T', 'commit_id ++ if(empty && !description, " blank") ++ "\\n"',
    ], operation)
    const [commit, blank] = text.trim().split(' ')
    if (blank === undefined) return { revisions: [commit], edit: commit }
    return { revisions: await this.commits(policy, repositoryRoot, `${current}-`, operation), edit: undefined }
  }

  /** Revert the operation that forgot a workspace, unless the workspace is registered again. Best effort. */
  async undoForget(policy, repositoryRoot, name) {
    // The caller's signal may be the reason for the failure; the command timeout still applies.
    const signal = new AbortController().signal
    try {
      if (await this.registered(policy, repositoryRoot, name, signal)) return
      const log = await this.run(policy, repositoryRoot, [
        'op', 'log', '--no-graph', '--limit=20', '-T', 'id ++ " " ++ description.first_line() ++ "\\n"',
      ], signal)
      const forgot = lines(log).find(line => line.endsWith(` forget workspace ${name}`))
      if (forgot !== undefined) await this.run(policy, repositoryRoot, ['op', 'revert', forgot.split(' ')[0]], signal)
    } catch {
      // The original failure is the one to report.
    }
  }

  /** Whether JJ has a workspace of this name. */
  async registered(policy, repositoryRoot, name, signal) {
    return lines(await this.run(policy, repositoryRoot, ['workspace', 'list', '-T', 'name ++ "\\n"'], signal)).includes(name)
  }

  /** Root of the checkout containing `cwd`, which may itself be a secondary workspace. */
  async checkoutRoot(policy, cwd, signal) {
    const text = await this.run(policy, cwd, ['root'], signal)
    return this.ctx.fs.processPath(await this.ctx.fs.resolve(text.trim(), { cwd, signal }))
  }

  /** Main checkout of the repository: a secondary workspace has a `.jj/repo` file pointing at the main `.jj/repo`. */
  async mainRoot(checkoutRoot, signal) {
    const pointer = resolve(checkoutRoot, '.jj', 'repo')
    if ((await this.ctx.fs.lstat(pointer, undefined, signal))?.type !== 'file') return checkoutRoot
    const text = await this.ctx.fs.readText(await this.ctx.fs.resolve(pointer, { signal }), signal)
    const repository = resolve(dirname(pointer), text.replace(/\r?\n$/, ''))
    return this.ctx.fs.processPath(await this.ctx.fs.resolve(dirname(dirname(repository)), { signal }))
  }

  async poolPath(repositoryRoot, signal) {
    return this.ctx.fs.processPath(await this.ctx.fs.resolve(this.config.directory, { cwd: repositoryRoot, signal }))
  }

  /** Directory JJ recorded for a workspace; one without a recorded path is looked up in the pool. */
  async workspacePath(policy, repositoryRoot, name, signal) {
    let recorded = ''
    try {
      recorded = (await this.run(policy, repositoryRoot, ['workspace', 'root', '--name', name], signal)).replace(/\r?\n$/, '')
    } catch {
      signal.throwIfAborted()
    }
    const target = await this.ctx.fs.resolve(recorded || name, {
      cwd: recorded ? repositoryRoot : await this.poolPath(repositoryRoot, signal), signal,
    })
    return this.ctx.fs.processPath(target)
  }

  /**
   * Drop Git's registration of a worktree whose directory is gone; in a colocated repository it makes
   * `jj workspace add` fail. Call only when `path` does not exist. Without Git there is nothing to drop.
   */
  async dropMissingGitWorktree(policy, repositoryRoot, path, signal) {
    try {
      const listed = await this.exec(policy, repositoryRoot, this.config.gitCommand, ['worktree', 'list', '--porcelain', '-z'], signal)
      if (!listed.split('\0').includes(`worktree ${path}`)) return
      await this.exec(policy, repositoryRoot, this.config.gitCommand, ['worktree', 'remove', '--force', path], signal)
    } catch {
      signal.throwIfAborted()
    }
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

  /** Commits a new workspace starts from: those of `from`, or the calling checkout's parents. */
  async resolveBases(policy, cwd, from, signal) {
    const revision = from === undefined ? '@-' : from
    const bases = await this.commits(policy, cwd, revision, signal)
    if (bases.length === 0) throw new WorktreeError(`JJ revision did not resolve to a commit: ${revision}`, 'WORKTREE_COMMAND_FAILED')
    return bases
  }

  /** Commit ids a revset resolves to. */
  async commits(policy, cwd, revset, signal) {
    return lines(await this.run(policy, cwd, ['log', '--no-graph', `--revisions=${revset}`, '-T', 'commit_id ++ "\\n"'], signal))
  }

  async preparePool(policy, root, pool, signal) {
    await this.exec(policy, root, this.config.nodeCommand, ['--input-type=module', '-e', PREPARE_POOL, pool], signal)
  }

  /** Run one JJ command and return its stdout. */
  async run(policy, cwd, args, signal) {
    return await this.exec(policy, cwd, this.config.jjCommand, ['--config', 'signing.behavior=drop', ...args], signal)
  }

  /** Run one command under the Session's sandbox policy and return its stdout. */
  async exec(policy, cwd, executableName, commandArgs, signal) {
    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const commandSignal = AbortSignal.any([signal, timeout])
    commandSignal.throwIfAborted()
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
        throw new WorktreeError(`${executableName} command failed (${outcome.signal ?? outcome.exitCode}): ${stderr.text.trim()}`, 'WORKTREE_COMMAND_FAILED')
      }
      if (stdout.lossy || stderr.lossy) throw new WorktreeError(`${executableName} command output exceeded the configured size limit`, 'WORKTREE_OUTPUT_TOO_LARGE')
      return stdout.text
    } finally {
      child.terminate()
      await child.waitForExit()
    }
  }
}

/** Non-empty trimmed lines of command output. */
function lines(text) {
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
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
