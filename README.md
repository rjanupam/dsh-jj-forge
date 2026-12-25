# JJ workspaces for DSH Forge

This single local DSH bundle composes Forge's official change-request, GitHub, and Session modules with JJ-native workspace creation. It targets DSH `0.3.0-rc.4`.

The service creates workspaces with `jj workspace add`, uses the requested name as the JJ workspace name, and enters that directory as the Session working directory. By default, a workspace starts from the parents of the calling checkout's working-copy commit, not from JJ's own `revsets.workspace-add` default. An explicit `from` value is resolved as a JJ revision in the calling checkout. Directories live under `.agents/workspaces` of the main checkout, also when the Session is already inside a workspace; JJ workspaces are retained when a Session is archived.

## Install

Disable or remove the official **Change requests & worktrees** bundle, then add and enable only this directory (`@local/dsh-jj-forge`). Its dependencies include Forge's official feature modules and the local JJ-aware panel, and its bundle patch composes them together. The panel module under `panel-source` is a dependency; do not enable it separately.

The new-chat “New worktree” toggle and model `enter_worktree` tool both create or enter JJ workspaces; `exit_worktree` returns to the main checkout. The panel displays the JJ workspace name for Sessions created through the JJ service when Git reports a detached HEAD. Existing JJ workspaces that were not created by this service still use the panel's regular Git checkout label. GitHub change requests, status, and diffs continue to use Forge's official Git integration and need a colocated Git repository. JJ workspaces are retained when a Session is archived.

## Deleted workspace directories

When a workspace directory was deleted, Forge's restore action and `enter_worktree` recreate it at the last working-copy commit JJ recorded for it, so committed work and changes JJ had already snapshotted come back. Changes made after the last `jj` command in that directory are lost with it. The recorded base commit is used only when JJ no longer knows the workspace. If restoring fails, the workspace's registration is put back so it can be tried again.

## What happens to Forge's components

The bundle patch composes the official change-request modules, replacing the Git worktree parts while retaining the official change-request features:

| Forge component | JJ integration behavior |
| --- | --- |
| `@deepseek-ai/dsh-experimental-worktree` | Replaced by this package's JJ `worktrees` service. |
| `@deepseek-ai/dsh-experimental-tool-worktree` | Replaced by this package's `enter_worktree` and `exit_worktree` tools. |
| `@deepseek-ai/dsh-experimental-forge` | Kept; Forge change-request services remain active. |
| `@deepseek-ai/dsh-experimental-forge-github` | Kept; GitHub integration remains active for colocated Git repositories. |
| `@deepseek-ai/dsh-experimental-forge-session` | Kept; it retains the Session creation and worktree request flow. |
| `@deepseek-ai/dsh-experimental-client-ui-forge` | Replaced by the [vendored panel module](panel-source/README.md), which keeps the Forge UI and labels JJ-created Sessions by workspace name. |

The root bundle is the only bundle you enable. It depends on the official Forge modules and the vendored panel module, then inserts all components in one top-level composition.

The service applies the Session's sandbox policy when it runs `jj`, `node`, and `git`. Each JJ command receives the one-command `--config signing.behavior=drop` override, which avoids passphrase prompts without changing the user's saved signing configuration. Configure the `worktrees` service's `directory`, `jjCommand`, `nodeCommand`, `gitCommand`, and command limits if the defaults do not fit the execution environment.

## Panel bundle source

`panel-source` contains the local panel source and a runtime client bundle copied from DSH `0.3.0-rc.4`. To regenerate its patched client artifact, copy the official Forge package's `lib` files into `panel-source/lib`, then run `node panel-source/scripts/patch-client-bundle.mjs`. The patch script changes the client module id, the Forge-created checkout label, and its locale strings.

## Tests

`npm test` runs the workspace service against temporary JJ repositories; it needs `jj` and `git` on `PATH`.
