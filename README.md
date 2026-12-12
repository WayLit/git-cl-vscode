# git-cl for VS Code

Manage [git-cl](https://github.com/BHFock/git-cl) changelists directly in VS Code. Organize your working changes into logical groups for focused commits — no Python dependency required.

## Features

- **Changelists in Source Control** — Each changelist appears as a group in the Source Control sidebar with file status decorations (modified, added, deleted, untracked).
- **List and tree views** — Toggle the Changelists view between a flat list (file name with its directory alongside) and a folder tree, using the button in the view title bar.
- **Add files from anywhere** — Right-click files in the built-in Git Changes section or the Unassigned group to assign them to a changelist.
- **Stage, commit, diff, revert per changelist** — Inline buttons on each changelist header let you stage, commit, diff, or revert all files in the group with one click.
- **Stash & unstash changelists** — Temporarily shelve a changelist (or all of them) and restore later. Stash metadata tracks source branch and timestamps.
- **Branch from changelist** — Create a new branch containing only the files in a specific changelist.
- **Auto-refresh** — The tree updates automatically when `cl.json` changes on disk (e.g. from the CLI tool) or when git status changes.
- **Manual refresh** — Use the refresh button in the Changelists view or run `git-cl: Refresh Changelists` from the Command Palette.
- **Prune** — After committing outside git-cl (e.g. plain `git commit`), changelists keep files that no longer have changes. A prune button appears in the Changelists view when there are such entries; it removes them, deletes changelists left empty, and forgets stashed changelists whose Git stash was popped or dropped outside git-cl, then refreshes. Same rules as `git cl prune`. Also available as `git-cl: Prune Changelists`.
- **Fully interoperable** — Reads and writes the same `cl.json` and `cl-stashes.json` files as the Python CLI (git-cl 1.10), following its [metadata compatibility rules](https://github.com/BHFock/git-cl/blob/main/docs/design-notes.md#metadata-compatibility), so you can use both tools side by side. The files live in `git rev-parse --git-dir`, so each linked worktree has its own changelists. Fields the extension does not know are kept, and a damaged file is reported instead of being overwritten.

## Installation

### From VSIX (local build)

```sh
npm install
npm run package
code --install-extension git-cl-vscode-0.0.1.vsix
```

### Development

```sh
npm install
# Press F5 in VS Code to launch the Extension Development Host
```

## Usage

Open a workspace that contains a `.git` directory. The extension activates automatically and adds a **Changelists** section to the Source Control sidebar.

### Adding files to a changelist

- Right-click a file in the built-in **Changes** list and select **Add to Changelist**.
- Or right-click a file in the **Unassigned** group under Changelists.
- Or run `git-cl: Add to Changelist` from the Command Palette.

You'll be prompted to pick an existing changelist or create a new one. Files can only belong to one changelist at a time — adding a file to a new changelist silently moves it.

### Changelist operations

Each changelist group header has inline action buttons:

| Button | Action |
|--------|--------|
| **+** | Stage all tracked files in the changelist |
| **-** | Unstage all staged files in the changelist |
| **checkmark** | Commit the changelist (prompts for message) |
| **trash** | Delete the changelist (files return to Unassigned) |

Additional operations are available via right-click on the changelist header or the Command Palette:

- **Stage and Delete Changelist** / **Unstage and Delete Changelist** — Stage or unstage, then delete the changelist (`git cl stage --delete`, `git cl unstage --delete`).
- **Commit and Keep Changelist** — Commit, but keep the changelist afterwards (`git cl commit --keep`).
- **Commit Changelist with Message from File...** — Commit with the message read from a file you pick (`git cl commit -F`).
- **Diff Changelist** — Open diff tabs for every file in the changelist, comparing HEAD with the working tree.
- **Diff Staged Changes** — Compare HEAD with the index (`git cl diff --staged`).
- **Diff Staged and Unstaged Changes** — Open the unstaged changes (index against working tree) and the staged ones (HEAD against index) in separate tabs (`git cl diff --both`).
- **Checkout (Revert) Changelist** — Discard all changes, reverting files to HEAD.
- **Stash Changelist** — Stash the changelist's changes and save metadata.
- **Branch from Changelist** — Create a new branch with only this changelist's files.

Stage, unstage, commit, diff and delete work on several changelists at once, as `git cl` does with several names: select them in the view (Ctrl/Cmd-click or Shift-click) and use any of these, or pick several in the Command Palette. Several changelists are committed as one commit.

### Stashed changelists

Stashed changelists appear in a read-only **Stashed** section with their source branch and timestamp. Right-click to **Unstash** and restore the changelist.

## Commands

All commands are available via the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) under the `git-cl` category:

| Command | Description |
|---------|-------------|
| `git-cl: Refresh Changelists` | Reload changelists and Git status |
| `git-cl: Prune Changelists` | Remove unchanged files from changelists, then refresh |
| `git-cl: View as Tree` | Show changelist files in a folder hierarchy |
| `git-cl: View as List` | Show changelist files as a flat list with directories |
| `git-cl: Expand All` / `git-cl: Collapse All` | Expand or collapse every changelist and folder (one toggle button in the view title bar) |
| `git-cl: Add to Changelist` | Add files to a changelist |
| `git-cl: Remove from Changelist` | Remove files from their changelist |
| `git-cl: Rename or Merge Changelist...` | Rename a changelist, or merge it into an existing one (`git cl move`) |
| `git-cl: Delete Changelist` | Delete one or more changelists |
| `git-cl: Delete All Changelists` | Delete all changelists |
| `git-cl: Stage Changelist` | Stage tracked files in one or more changelists |
| `git-cl: Stage and Delete Changelist` | Stage, then delete the changelists |
| `git-cl: Unstage Changelist` | Unstage files in one or more changelists |
| `git-cl: Unstage and Delete Changelist` | Unstage, then delete the changelists |
| `git-cl: Commit Changelist` | Commit one or more changelists with a message |
| `git-cl: Commit and Keep Changelist` | Commit, and keep the changelists |
| `git-cl: Commit Changelist with Message from File...` | Commit with the message read from a file |
| `git-cl: Diff Changelist` | Open diffs (HEAD against working tree) for the files in one or more changelists |
| `git-cl: Diff Staged Changes` | Open diffs of the staged changes (HEAD against index) |
| `git-cl: Diff Staged and Unstaged Changes` | Open the unstaged and the staged changes in separate diffs |
| `git-cl: Checkout (Revert) Changelist` | Revert files to HEAD |
| `git-cl: Show Changelist Status` | Show formatted status in the output panel |
| `git-cl: Stash Changelist` | Stash a single changelist |
| `git-cl: Stash All Changelists` | Stash all active changelists |
| `git-cl: Unstash Changelist` | Restore a stashed changelist |
| `git-cl: Unstash Changelist (Force)` | Unstash without branch/conflict checks |
| `git-cl: Unstash All Changelists` | Restore all stashed changelists |
| `git-cl: Branch from Changelist` | Create a new branch from a changelist |

## Requirements

- VS Code 1.85+
- Git installed and available on `PATH`

## License

MIT
