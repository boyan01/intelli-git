# Changelog

## 0.0.14

- Added configurable inline Git blame for the current line and IntelliJ-style gutter blame annotations opened from the editor line-number context menu.
- Added blame annotation actions to open commits in Git Log, view diffs, annotate specific or previous revisions at the matching line, copy commit hashes, and customize visible columns and age/author coloring.
- Attributed unsaved edits as uncommitted changes in blame annotations, kept editing and scrolling responsive on large files, and automatically refreshed unavailable blame after external index changes.
- Showed diff line stats (+additions / -deletions) on hover for Staged Changes, Changes, and changelist group headers in the Commit view, beside the file count in expanded Push commits, and in the Git Log detail panel toolbar for single and multi-commit selections.
- Fixed opening a commit in a hidden Git Log panel so the target commit filter is preserved when the panel opens.

## 0.0.13

- Show new untracked files next to modified files in the commit view: under Changes in staged mode, and in the active changelist in changes mode. The separate Untracked Changes group is removed.
- Removed the inactive changes feature; existing inactive changes move once into an ordinary "Inactive Changes" changelist.
- Added per-file reviewed marks in both commit view modes. Reviewed files are dimmed, the mark clears when the file changes again, and it never changes what gets committed.
- Fixed changes mode commits of renamed files leaving the old path behind, and kept partly staged files hunk-precise in changes mode. Editor change block labels and actions now appear only in changes mode.
- Made the worktree drawer easier to scan with two-line rows showing the branch and path, an inline Open in New Window action, and Prune Stale Worktrees shown only when stale worktrees exist.
- Made Git Log branch and tag labels readable: each row shows one primary label plus a +N count, a local branch and its same-named remote branch share one label, remote HEAD is hidden, and hovering lists every ref without being clipped by the list.
- Fixed local branches whose names contain "/" being shown as remote branches in Git Log and commit details.
- Removed empty folder icon spacing in the branch list when the active icon theme provides no folder icon.

## 0.0.12

- Preview image changes with VS Code's native image diff editor, including staged, unstaged, history, and stash comparisons.
- Compare unstaged deletions against the index and keep added history files separate from the current index.
- Improve tree hierarchy guides and horizontal scrolling for deeply nested changes, commits, stashes, and branches.
- Keep long branch names within the Commit header and show their full names in tooltips.
- Limit sticky folders and prevent scroll jumps caused by hidden drag targets.

## 0.0.11

- Follow the active VS Code file icon theme for file and folder icons in Commit and Git Log webviews.
- Use VS Code UI fonts for webview controls and commit messages, and editor fonts for commit hashes and code.
- Use compact file tree spacing for icon themes without folder icons.

## 0.0.10

- Open-sourced Intelli Git, with source code and contribution guidance in the Intelli Git repository.
- Removed Early Access expiration warnings and restrictions so builds keep working without a time limit.
- Fixed excessive memory use during change detection in repositories with large untracked directories.

## 0.0.9

- Added a Codex CLI AI provider with model discovery, configurable reasoning effort, and guided setup from Intelli Git.
- Improved Git Log graph readability with more stable branch lanes, clearer folded edges, and sharper arrow routing.
- Fixed change detection for Windows workspaces opened below the repository root by normalizing scoped repository paths.

## 0.0.8

- Added an opt-in experimental three-way merge editor with per-change review, editable results, and dedicated binary and submodule conflict actions.
- Added conflict resolution support for marker-free manually resolved files directly from the commit view.
- Improved commit view responsiveness by coalescing repeated refreshes and preserving visible content during background validation.
- Prevented remote fetch and push operations from blocking local Git status reads, and disabled Intelli Git background fetches by default.
- Extended the Early Access build lifetime from 30 days to 180 days, with expiration warnings limited to the final seven days.

## 0.0.7

- Added Create Patch submenu actions for changelist, staged, unstaged, and untracked tree nodes.
- Improved Git operation safety by serializing repository-scoped write actions such as commit, stash, checkout, rebase, merge, and reset.
- Improved parent repository handling for subdirectory workspaces by detecting unopened parent Git roots and offering explicit setup actions.

## 0.0.6

- Added worktree-aware repository switching and repository controls for multi-root and worktree-based projects.
- Added multi-repository commit view support so commit operations stay scoped to the selected repository.
- Added safer branch, checkout, rebase, and reset workflows that preview destructive operations and protect dirty worktrees.
- Added protected-branch push warnings and a native review branch publish flow.
- Added background origin fetches and clearer branch status indicators.
- Improved Push tab target selection, empty states, danger states, refresh stability, and operation error reporting.
- Improved Git Log loading performance for large repositories and refined narrow-layout commit details.
- Improved AI commit message generation with provider status, scoped generation, and clearer configuration controls.
- Improved webview loading feedback with delayed top progress bars instead of blocking spinners.
- Added Open VSX packaging support alongside Marketplace release packaging.

## 0.0.5

- Added Early Access messaging that clarifies Intelli Git is currently free.
- Updated expiration warnings to use Early Access wording.
- Added repository switching support for multi-root workspaces.
- Added keyboard navigation for webview trees and Git Log filter menus.
- Added branch log filtering, visible Git Log filter summaries, and inline Git Log details for narrow layouts.
- Improved commit view empty states, background mode switching, and split indicators for files spread across changelists.
- Improved branch and push workflow reliability around remotes and subdirectory merge states.
- Simplified commit empty states by removing redundant quick actions.

## 0.0.4

- Added a native commit mode menu in the commit view title bar with clear staged and changelist mode switching.
- Added editor change-block decorations and actions for staged, inactive, and changelist-specific changes.
- Improved staged mode drag and drop with clearer drop targets and better auto-scroll behavior.
- Added configurable AI commit message prompts.
- Added public feedback and issue-reporting entry points.
- Improved Intelli Git diagnostics formatting for easier local review and sharing.
- Fixed full commit message preservation in amend and push commit editing workflows.
- Fixed staged and changelist commit planning so partial staging, untracked files, inactive blocks, and changelist assignments are preserved more reliably.
- Fixed whole-file editor decorations for deleted and untracked files.

## 0.0.3

- Improved tree navigation with sticky section headers across commit, Git log, stash, and push views.
- Added compact single-child folder rendering in the commit tree.
- Added context menu actions for latest unpushed commits in the push workflow.
- Fixed rebase editor flows so Git environment isolation no longer breaks editor handoff.
- Fixed changelist tree actions for inactive files.
- Improved Marketplace discoverability with clearer JetBrains, IntelliJ IDEA, commit panel, changelist, stash, and Git log metadata.

## 0.0.2

- Fixed Marketplace display name and description metadata.

## 0.0.1

- Initial Marketplace release.
- Added IntelliJ-style commit panel workflow for VS Code.
- Added staged and changelist-based commit modes.
- Added inactive changes support.
- Added Git log, branch, stash, and push actions.
- Added AI-assisted commit message generation with configurable providers.
