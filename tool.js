import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { WorktreeError } from '@deepseek-ai/dsh-experimental-worktree'

/** Cordis plugin name. */
export const name = 'tool-worktree'
/** Services used by the model-facing JJ workspace tools. */
export const inject = ['tools', 'worktrees']

/** Result fields of the workspace a Session entered; a created one adds `baseCommit`, and `branch` is absent on a detached HEAD. */
const ENTERED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    branch: { type: 'string' },
    baseCommit: { type: 'string' },
    repositoryRoot: { type: 'string', required: true },
    created: { type: 'boolean', required: true },
  },
}

/** Result fields of the workspace a Session left. */
const EXITED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    branch: { type: 'string' },
    baseCommit: { type: 'string' },
    repositoryRoot: { type: 'string', required: true },
  },
}

/** Register the JJ-aware enter_worktree and exit_worktree tools. */
export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'enter_worktree',
    description: 'Change this session\'s working directory to a Jujutsu workspace of the repository it is in. An existing workspace named name is entered as it is; if its directory was deleted, it is recreated at the workspace\'s last recorded commit. Otherwise a new native JJ workspace is created from a local revision or bookmark. exit_worktree returns to the main checkout.',
    parameters: {
      name: { type: 'string', description: 'Workspace to enter, also its directory name: a few lowercase words joined by hyphens that describe the task, such as fix-login-retry. Omit to create a workspace with a generated name.' },
      from: { type: 'string', description: 'Local JJ revision or bookmark a new workspace starts from. Omit to use the source workspace\'s parent revisions; no fetch is performed. Fails when the workspace already exists.' },
    },
    output: {
      schema: ENTERED_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute({ name, from }, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('enter_worktree requires a calling agent')
      // A start revision asks for a new workspace, as does a call without a name.
      if (name !== undefined && from === undefined) {
        try {
          return { ...await ctx.worktrees.enter(exec.agent, { name }, exec.signal), created: false }
        } catch (error) {
          if (!(error instanceof WorktreeError && error.code === 'WORKTREE_NOT_FOUND')) throw error
        }
      }
      const request = { ...name === undefined ? {} : { name }, ...from === undefined ? {} : { from } }
      return { ...await ctx.worktrees.create(exec.agent, request, exec.signal), created: true }
    },
    presentCall: args => ({ card: 'generic', title: 'enter_worktree', rawInput: args }),
  }))
  ctx.tools.register(defineTool({
    name: 'exit_worktree',
    description: 'Change this session\'s working directory from the Jujutsu workspace it is in back to the repository\'s main checkout, and report the workspace left. The workspace remains on disk.',
    parameters: {},
    output: {
      schema: EXITED_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(_args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('exit_worktree requires a calling agent')
      return ctx.worktrees.exit(exec.agent, exec.signal)
    },
    presentCall: args => ({ card: 'generic', title: 'exit_worktree', rawInput: args }),
  }))
}
