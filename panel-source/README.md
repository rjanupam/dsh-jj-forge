# JJ-aware Forge panel module

This is a local fork of DSH's Forge client panel. It keeps the official change request features and uses JJ-specific labels for a Forge-created workspace when the Git checkout reports a detached HEAD. The source follows the upstream panel; `lib` contains the runtime JavaScript copied from installed DSH `0.3.0-rc.4` and patched for that runtime.

This is a vendored dependency of the single `@local/dsh-jj-forge` bundle. Do not add or enable it separately. The parent bundle inserts this panel at the top level beside the JJ worktree service, so the first-message “New worktree” toggle and panel-created Sessions use JJ.

The JJ label uses the created-workspace record, so it applies to Sessions whose workspace was created through the local JJ service. GitHub change requests, status, and diffs continue to use the official Git integration and require a colocated Git repository. Workspaces are retained when Sessions are archived.

`lib/client.js` can be regenerated from the installed Forge package's `0.3.0-rc.4` `lib` files by running `node scripts/patch-client-bundle.mjs` after copying those files into `lib`.
