import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { getGitRoot, getGitDir, getGitCommonDir, getGitStatus, gitAdd, gitReset, gitCommit, gitCheckout, gitStashPush, getCurrentBranch, gitCheckoutBranch, gitBranchExists, gitCheckoutExistingBranch, findStashEntry, findStashEntryUnambiguous, findOrphanedStashes, applyStashedChangelist, dropStashCommit, isRenameSource, findSplitRenames, findMergeConflicts, getPathsInHead, isValidBranchName, getStagedPaths } from './gitUtils';
import { ChangelistTreeDataProvider, EMPTY_SCHEME, HEAD_SCHEME, INDEX_SCHEME, TreeNode, ViewMode } from './changelistTreeProvider';
import { changelistLabel, collectFiles, DiffMode, diffTabs, FileVersion, readCommitMessageFile, uniqueNames } from './changelistSelection';
import { findStaleEntries, realDirChecker, sanitizeFilePath, validateChangelistName } from './changelistStore';
import { FileCategories, StashMetadata, describeStashOrigin } from './stashStore';
import { MetadataLoadError } from './metadataFile';
import { describeRefusals, pathsToAdd, readRepoFacts } from './addPaths';

/**
 * Earlier versions kept changelists in the directory shared by all worktrees;
 * like git-cl they now live in each worktree's own git directory. In a linked
 * worktree without files of its own, say once where the old ones are. They
 * are not copied: they may belong to the main worktree.
 */
async function noticeLegacySharedMetadata(
	context: vscode.ExtensionContext,
	gitDir: string,
	gitCommonDir: string,
	outputChannel: vscode.OutputChannel,
): Promise<void> {
	if (path.resolve(gitDir) === path.resolve(gitCommonDir) || context.workspaceState.get('git-cl.legacyNoticeShown')) {
		return;
	}
	const hasData = (file: string): boolean => {
		try {
			return fs.readFileSync(file, 'utf-8').replace(/[\s{}]/g, '').length > 0;
		} catch {
			return false;
		}
	};
	const legacy = ['cl.json', 'cl-stashes.json'].filter(name =>
		!fs.existsSync(path.join(gitDir, name)) && hasData(path.join(gitCommonDir, name)));
	if (legacy.length === 0) {
		return;
	}
	await context.workspaceState.update('git-cl.legacyNoticeShown', true);
	const where = legacy.map(name => path.join(gitCommonDir, name)).join(' and ');
	outputChannel.appendLine(`git-cl: Changelists are now kept per worktree, as git-cl does. Existing ones in ${where} belong to the main worktree.`);
	vscode.window.showInformationMessage(
		`git-cl: Changelists are now kept per worktree, as the git-cl command does. Changelists in ${where} are shown in the main worktree, not here; to move some here, copy them to the same file in ${gitDir}.`
	);
}

/**
 * Register a command that stops with a clear message when cl.json or
 * cl-stashes.json is damaged, instead of failing with a generic error.
 * The stores refuse to save after such a load, so nothing is overwritten.
 */
function registerCommand(id: string, handler: (...args: unknown[]) => unknown): vscode.Disposable {
	return vscode.commands.registerCommand(id, async (...args: unknown[]) => {
		try {
			return await handler(...args);
		} catch (err) {
			if (err instanceof MetadataLoadError) {
				vscode.window.showErrorMessage(`git-cl: ${err.message} ${err.hint}`);
				return undefined;
			}
			throw err;
		}
	});
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const outputChannel = vscode.window.createOutputChannel('git-cl');
	context.subscriptions.push(outputChannel);

	// Find git root from first workspace folder
	const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
	if (!workspaceFolder) {
		outputChannel.appendLine('git-cl: No workspace folder found.');
		return;
	}

	let gitRoot: string;
	try {
		gitRoot = await getGitRoot(workspaceFolder.uri.fsPath);
	} catch {
		outputChannel.appendLine('git-cl: Not a git repository.');
		return;
	}

	// Like git-cl, keep changelists in the worktree's own git directory
	// (`git rev-parse --git-dir`): each linked worktree has its own.
	// The stash list is shared by all worktrees and lives in the common directory.
	let gitDir: string;
	let gitCommonDir: string;
	try {
		gitDir = await getGitDir(workspaceFolder.uri.fsPath);
		gitCommonDir = await getGitCommonDir(workspaceFolder.uri.fsPath);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		outputChannel.appendLine(`git-cl: Failed to resolve git directories: ${msg}`);
		vscode.window.showErrorMessage(`git-cl: Failed to resolve git directories: ${msg}`);
		return;
	}

	void noticeLegacySharedMetadata(context, gitDir, gitCommonDir, outputChannel);

	// Initialize TreeView provider (changelists section in Source Control sidebar)
	vscode.commands.executeCommand('setContext', 'git-cl:hasGitRoot', true);
	const scmProvider = new ChangelistTreeDataProvider(gitRoot, outputChannel, gitDir, gitCommonDir);
	const treeView = vscode.window.createTreeView('git-cl.changelists', {
		treeDataProvider: scmProvider,
		dragAndDropController: scmProvider,
		canSelectMany: true,
	});
	context.subscriptions.push(scmProvider, treeView);

	const setViewMode = (mode: ViewMode, persist = true) => {
		scmProvider.setViewMode(mode);
		vscode.commands.executeCommand('setContext', 'git-cl:viewMode', mode);
		if (persist) {
			context.workspaceState.update('git-cl.viewMode', mode);
		}
	};
	setViewMode(context.workspaceState.get<ViewMode>('git-cl.viewMode', 'list'), false);
	// shortcut: the button tracks the last Expand/Collapse All, not manual toggling of individual items
	const setAllExpanded = (expanded: boolean) => {
		scmProvider.setAllExpanded(expanded);
		vscode.commands.executeCommand('setContext', 'git-cl:allExpanded', expanded);
	};
	vscode.commands.executeCommand('setContext', 'git-cl:allExpanded', true);
	context.subscriptions.push(
		registerCommand('git-cl.expandAll', () => setAllExpanded(true)),
		registerCommand('git-cl.collapseAll', () => setAllExpanded(false)),
		registerCommand('git-cl.viewAsTree', () => setViewMode('tree')),
		registerCommand('git-cl.viewAsList', () => setViewMode('list')),
	);

	const statusCmd = registerCommand('git-cl.showStatus', async () => {
		await showFormattedStatus(outputChannel, scmProvider, gitRoot);
	});

	const refreshCmd = registerCommand('git-cl.refresh', async () => {
		try {
			await scmProvider.refresh();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			outputChannel.appendLine(`git-cl: Refresh error: ${msg}`);
			vscode.window.showErrorMessage(`git-cl: Refresh failed: ${msg}`);
		}
	});

	const pruneCmd = registerCommand('git-cl.prune', async () => {
		const store = scmProvider.getChangelistStore();
		store.load();
		const stashStore = scmProvider.getStashStore();
		stashStore.load();

		// Stash records whose Git stash was popped or dropped outside git-cl,
		// as `git cl prune` removes them; each counts as one stale entry
		const snapshot = { ...stashStore.getAll() };
		const orphaned = await findOrphanedStashes(snapshot, gitRoot);

		// Status last, so that the stale files are as fresh as possible when pruned
		let gitStatusMap: Map<string, string>;
		try {
			gitStatusMap = await getGitStatus(gitRoot);
		} catch {
			vscode.window.showErrorMessage('git-cl: Failed to read git status.');
			return;
		}
		const stale = findStaleEntries(store.getAll(), gitStatusMap, realDirChecker(gitRoot));
		const count = Object.values(stale).reduce((n, files) => n + files.length, 0) + orphaned.length;
		if (count === 0) {
			vscode.window.showInformationMessage('git-cl: Nothing to prune.');
			await scmProvider.refresh();
			return;
		}

		// Records exactly as checked, so that one git-cl rewrote meanwhile is kept
		const checked = new Map(orphaned.map(name => [name, JSON.stringify(snapshot[name])]));
		const removed: string[] = [];
		try {
			// Reload: git-cl may have changed either file during the Git calls above
			// Only when there is something to prune: saving drops empty changelists
			if (Object.keys(stale).length > 0) {
				store.load();
				store.prune(stale);
				store.save();
			}
			if (orphaned.length > 0) {
				stashStore.load();
				for (const name of orphaned) {
					if (JSON.stringify(stashStore.getStash(name)) === checked.get(name)) {
						stashStore.removeStash(name);
						removed.push(name);
					}
				}
				stashStore.save();
			}
		} catch (e: unknown) {
			const msg = e instanceof Error ? e.message : String(e);
			vscode.window.showErrorMessage(`git-cl: ${msg}`);
			return;
		}
		for (const [name, files] of Object.entries(stale)) {
			outputChannel.appendLine(`git-cl: Pruned from "${name}": ${files.join(', ')}`);
		}
		for (const name of removed) {
			outputChannel.appendLine(`git-cl: Pruned stashed changelist "${name}": its Git stash no longer exists`);
		}

		await scmProvider.refresh();
		const pruned = count - orphaned.length + removed.length;
		vscode.window.showInformationMessage(`git-cl: Pruned ${pruned} stale entr${pruned === 1 ? 'y' : 'ies'}.`);
	});

	const addToChangelistCmd = registerCommand(
		'git-cl.addToChangelist',
		async (...args: unknown[]) => {
			const filePaths = await resolveFilePaths(gitRoot, args);
			if (!filePaths || filePaths.length === 0) {
				return;
			}

			const changelistName = await pickChangelist(scmProvider);
			if (!changelistName) {
				return;
			}

			try {
				// Git is asked first, so that the files are loaded right before they are changed
				const facts = await readRepoFacts(gitRoot);
				// Reloaded: git-cl may have changed the files while the picker was open
				const store = scmProvider.getChangelistStore();
				store.load();
				const stashStore = scmProvider.getStashStore();
				stashStore.load();
				// Like `git cl add`: refused paths are reported, the others are still added
				const { files, refused } = pathsToAdd(facts, filePaths, store.getAll());
				if (files.length > 0) {
					store.addFiles(changelistName, files, stashStore);
					store.save();
				}
				if (refused.length > 0) {
					const { summary, log } = describeRefusals(refused);
					log.forEach(line => outputChannel.appendLine(line));
					vscode.window.showWarningMessage(summary);
				}
			} catch (e: unknown) {
				const msg = e instanceof Error ? e.message : String(e);
				vscode.window.showErrorMessage(`git-cl: ${msg}`);
				return;
			}

			await scmProvider.refresh();
		}
	);

	const removeFromChangelistCmd = registerCommand(
		'git-cl.removeFromChangelist',
		async (...args: unknown[]) => {
			const filePaths = await resolveFilePathsFromChangelists(gitRoot, scmProvider, args);
			if (!filePaths || filePaths.length === 0) {
				return;
			}

			try {
				const store = scmProvider.getChangelistStore();
				store.load();
				for (const filePath of filePaths) {
					const clName = store.findChangelist(filePath);
					if (clName) {
						store.removeFiles(clName, [filePath]);
					}
				}
				store.save();
			} catch (e: unknown) {
				const msg = e instanceof Error ? e.message : String(e);
				vscode.window.showErrorMessage(`git-cl: ${msg}`);
				return;
			}

			await scmProvider.refresh();
		}
	);

	const openFileDiffCmd = registerCommand(
		'git-cl.openFileDiff',
		async (...args: unknown[]) => {
			const filePath = resolveFilePathFromArg(gitRoot, args[0]);
			if (!filePath) {
				return;
			}

			let gitStatusMap: Map<string, string>;
			try {
				gitStatusMap = await getGitStatus(gitRoot);
			} catch (e: unknown) {
				const msg = e instanceof Error ? e.message : String(e);
				vscode.window.showErrorMessage(`git-cl: Failed to read git status: ${msg}`);
				return;
			}

			const status = gitStatusMap.get(filePath);
			const fileUri = vscode.Uri.file(path.join(gitRoot, filePath));
			const isUntracked = status === '??';
			const isDeleted = status !== undefined &&
				(status[1] === 'D' || (status[0] === 'D' && status[1] === ' '));

			if (isUntracked) {
				await vscode.commands.executeCommand('vscode.open', fileUri);
			} else if (isDeleted) {
				const headUri = vscode.Uri.from({
					scheme: 'git-cl-head',
					path: `/${filePath}`,
				});
				await vscode.commands.executeCommand('vscode.open', headUri);
			} else {
				const headUri = vscode.Uri.from({
					scheme: 'git-cl-head',
					path: `/${filePath}`,
				});
				await vscode.commands.executeCommand('vscode.diff',
					headUri,
					fileUri,
					`${path.basename(filePath)} (Working Tree)`
				);
			}
		}
	);

	const moveChangelistCmd = registerCommand(
		'git-cl.moveChangelist',
		async (...args: unknown[]) => {
			const source = resolveChangelistName(args) ?? await pickChangelistForAction(scmProvider, 'rename or merge');
			if (!source) {
				return;
			}
			const store = scmProvider.getChangelistStore();
			store.load();
			const stashStore = scmProvider.getStashStore();
			stashStore.load();
			const stashed = new Set(stashStore.getNames());

			const target = await vscode.window.showInputBox({
				prompt: `New name for "${source}". An existing changelist name merges "${source}" into it.`,
				value: source,
				validateInput: value => {
					const name = value.trim();
					if (name === source) {
						return 'Enter a different name';
					}
					if (stashed.has(name)) {
						return `"${name}" is a stashed changelist; unstash it first, or choose another name`;
					}
					return validateChangelistName(name);
				},
			});
			if (!target) {
				return;
			}

			let outcome: 'renamed' | 'merged';
			try {
				// Reload: the CLI may have changed either file while the prompt was open
				store.load();
				stashStore.load();
				outcome = store.moveChangelist(source, target.trim(), new Set(stashStore.getNames()));
				store.save();
			} catch (e: unknown) {
				const msg = e instanceof Error ? e.message : String(e);
				vscode.window.showErrorMessage(`git-cl: ${msg}`);
				return;
			}
			await scmProvider.refresh();
			vscode.window.showInformationMessage(outcome === 'renamed'
				? `git-cl: Renamed changelist "${source}" to "${target.trim()}".`
				: `git-cl: Merged changelist "${source}" into "${target.trim()}".`);
		}
	);

	const deleteChangelistCmd = registerCommand(
		'git-cl.deleteChangelist',
		async (...args: unknown[]) => {
			const names = resolveChangelistNames(args) ?? await pickChangelistsForAction(scmProvider, 'delete');
			if (names) {
				await deleteChangelistsWithConfirmation(scmProvider, names);
			}
		}
	);

	const deleteAllChangelistsCmd = registerCommand(
		'git-cl.deleteAllChangelists',
		async () => {
			const store = scmProvider.getChangelistStore();
			store.load();
			const names = store.getNames();

			if (names.length === 0) {
				vscode.window.showInformationMessage('git-cl: No changelists to delete.');
				return;
			}

			const totalFiles = names.reduce(
				(sum, name) => sum + store.getFiles(name).length, 0
			);

			const message = totalFiles > 0
				? `Delete all ${names.length} changelist(s)? ${totalFiles} file(s) will be moved to Unassigned.`
				: `Delete all ${names.length} empty changelist(s)?`;

			const answer = await vscode.window.showWarningMessage(
				message,
				{ modal: true },
				'Delete All'
			);

			if (answer !== 'Delete All') {
				return;
			}

			try {
				store.load();
				store.deleteAll();
				store.save();
			} catch (e: unknown) {
				const msg = e instanceof Error ? e.message : String(e);
				vscode.window.showErrorMessage(`git-cl: ${msg}`);
				return;
			}

			await scmProvider.refresh();
		}
	);

	const stageChangelistCmd = registerCommand(
		'git-cl.stageChangelist',
		async (...args: unknown[]) => {
			const names = resolveChangelistNames(args) ?? await pickChangelistsForAction(scmProvider, 'stage');
			if (names) {
				await stageChangelists(scmProvider, gitRoot, names, false);
			}
		}
	);

	const stageAndDeleteChangelistCmd = registerCommand(
		'git-cl.stageAndDeleteChangelist',
		async (...args: unknown[]) => {
			const names = resolveChangelistNames(args) ?? await pickChangelistsForAction(scmProvider, 'stage and delete');
			if (names) {
				await stageChangelists(scmProvider, gitRoot, names, true);
			}
		}
	);

	const unstageChangelistCmd = registerCommand(
		'git-cl.unstageChangelist',
		async (...args: unknown[]) => {
			const names = resolveChangelistNames(args) ?? await pickChangelistsForAction(scmProvider, 'unstage');
			if (names) {
				await unstageChangelists(scmProvider, gitRoot, names, false);
			}
		}
	);

	const unstageAndDeleteChangelistCmd = registerCommand(
		'git-cl.unstageAndDeleteChangelist',
		async (...args: unknown[]) => {
			const names = resolveChangelistNames(args) ?? await pickChangelistsForAction(scmProvider, 'unstage and delete');
			if (names) {
				await unstageChangelists(scmProvider, gitRoot, names, true);
			}
		}
	);

	const commitChangelistCmd = registerCommand(
		'git-cl.commitChangelist',
		async (...args: unknown[]) => {
			const names = resolveChangelistNames(args) ?? await pickChangelistsForAction(scmProvider, 'commit');
			if (names) {
				await commitChangelists(scmProvider, gitRoot, names, { keep: false, messageFrom: 'input' });
			}
		}
	);

	const commitAndKeepChangelistCmd = registerCommand(
		'git-cl.commitAndKeepChangelist',
		async (...args: unknown[]) => {
			const names = resolveChangelistNames(args) ?? await pickChangelistsForAction(scmProvider, 'commit and keep');
			if (names) {
				await commitChangelists(scmProvider, gitRoot, names, { keep: true, messageFrom: 'input' });
			}
		}
	);

	const commitChangelistFromFileCmd = registerCommand(
		'git-cl.commitChangelistFromFile',
		async (...args: unknown[]) => {
			const names = resolveChangelistNames(args) ?? await pickChangelistsForAction(scmProvider, 'commit');
			if (names) {
				await commitChangelists(scmProvider, gitRoot, names, { keep: false, messageFrom: 'file' });
			}
		}
	);

	const diffCommand = (id: string, mode: DiffMode, action: string) => registerCommand(
		id,
		async (...args: unknown[]) => {
			const names = resolveChangelistNames(args) ?? await pickChangelistsForAction(scmProvider, action);
			if (names) {
				await diffChangelists(scmProvider, gitRoot, names, mode);
			}
		}
	);
	const diffChangelistCmd = diffCommand('git-cl.diffChangelist', 'all', 'diff');
	const diffChangelistStagedCmd = diffCommand('git-cl.diffChangelistStaged', 'staged', 'diff staged changes of');
	const diffChangelistBothCmd = diffCommand('git-cl.diffChangelistBoth', 'both', 'diff staged and unstaged changes of');

	const checkoutChangelistCmd = registerCommand(
		'git-cl.checkoutChangelist',
		async (...args: unknown[]) => {
			const changelistName = resolveChangelistName(args);
			const name = changelistName ?? await pickChangelistForAction(scmProvider, 'revert');
			if (!name) {
				return;
			}

			const store = scmProvider.getChangelistStore();
			store.load();
			const files = store.getFiles(name);
			if (files.length === 0) {
				vscode.window.showInformationMessage(`git-cl: Changelist "${name}" is empty.`);
				return;
			}

			const gitStatusMap = await readStatusUnlessConflicted(gitRoot, 'revert');
			if (!gitStatusMap) {
				return;
			}

			// As git-cl: only files in HEAD can be reverted to it. Untracked and
			// newly added files are skipped (and kept), not deleted.
			const inHead = await getPathsInHead(files, gitRoot);
			const toRevert = files.filter(f => inHead.has(f) && gitStatusMap.has(f));
			const skipped = files.filter(f => !inHead.has(f) && gitStatusMap.has(f));
			const skippedNote = skipped.length > 0
				? ` ${skipped.length} file(s) not in HEAD (untracked or newly added) are skipped and kept: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', ...' : ''}.`
				: '';

			if (toRevert.length === 0) {
				vscode.window.showInformationMessage(
					`git-cl: No files with changes to revert to HEAD in "${name}".${skippedNote}`
				);
				return;
			}

			// Confirmation dialog — warns about data loss
			const answer = await vscode.window.showWarningMessage(
				`Revert ${toRevert.length} file(s) in changelist "${name}" to HEAD? This will discard all uncommitted changes to them and cannot be undone.${skippedNote}`,
				{ modal: true },
				'Revert',
				'Revert & Delete Changelist'
			);

			if (!answer) {
				return;
			}

			try {
				await gitCheckout(toRevert, gitRoot);
			} catch (e: unknown) {
				const msg = e instanceof Error ? e.message : String(e);
				vscode.window.showErrorMessage(`git-cl: Revert failed: ${msg}`);
				return;
			}

			// Delete the changelist if requested (reloaded: the prompt was open)
			if (answer === 'Revert & Delete Changelist') {
				try {
					store.load();
					store.deleteChangelist(name);
					store.save();
				} catch (e: unknown) {
					const saveMsg = e instanceof Error ? e.message : String(e);
					vscode.window.showWarningMessage(`git-cl: Revert succeeded but failed to update changelist data: ${saveMsg}`);
				}
			}

			await scmProvider.refresh();
			vscode.window.showInformationMessage(
				`git-cl: Reverted ${toRevert.length} file(s) in "${name}" to HEAD.`
			);
		}
	);

	const stashChangelistCmd = registerCommand(
		'git-cl.stashChangelist',
		async (...args: unknown[]) => {
			const changelistName = resolveChangelistName(args);
			const name = changelistName ?? await pickChangelistForAction(scmProvider, 'stash');
			if (!name) {
				return;
			}

			const success = await stashSingleChangelist(scmProvider, name, gitRoot);
			if (success) {
				await scmProvider.refresh();
				vscode.window.showInformationMessage(
					`git-cl: Stashed changelist "${name}".`
				);
			}
		}
	);

	const stashAllChangelistsCmd = registerCommand(
		'git-cl.stashAllChangelists',
		async () => {
			const store = scmProvider.getChangelistStore();
			store.load();
			// By name, as git-cl stashes them
			const names = [...store.getNames()].sort();

			if (names.length === 0) {
				vscode.window.showInformationMessage('git-cl: No changelists to stash.');
				return;
			}

			let stashedCount = 0;
			for (const name of names) {
				const success = await stashSingleChangelist(scmProvider, name, gitRoot);
				if (success) {
					stashedCount++;
				}
			}

			await scmProvider.refresh();
			if (stashedCount > 0) {
				vscode.window.showInformationMessage(
					`git-cl: Stashed ${stashedCount} changelist(s).`
				);
			}
		}
	);

	const unstashChangelistCmd = registerCommand(
		'git-cl.unstashChangelist',
		async (...args: unknown[]) => {
			const stashName = resolveStashName(args);
			const name = stashName ?? await pickStashedChangelistForAction(scmProvider, 'unstash');
			if (!name) {
				return;
			}

			const result = await unstashSingleChangelist(scmProvider, name, gitRoot, false);
			if (result !== 'failed') {
				await scmProvider.refresh();
			}
			if (result === 'ok') {
				vscode.window.showInformationMessage(
					`git-cl: Unstashed changelist "${name}".`
				);
			}
		}
	);

	const unstashForceChangelistCmd = registerCommand(
		'git-cl.unstashChangelistForce',
		async (...args: unknown[]) => {
			const stashName = resolveStashName(args);
			const name = stashName ?? await pickStashedChangelistForAction(scmProvider, 'force unstash');
			if (!name) {
				return;
			}

			const result = await unstashSingleChangelist(scmProvider, name, gitRoot, true);
			if (result !== 'failed') {
				await scmProvider.refresh();
			}
			if (result === 'ok') {
				vscode.window.showInformationMessage(
					`git-cl: Unstashed changelist "${name}".`
				);
			}
		}
	);

	const unstashAllChangelistsCmd = registerCommand(
		'git-cl.unstashAllChangelists',
		async () => {
			const stashStore = scmProvider.getStashStore();
			stashStore.load();
			// Oldest first, as git-cl unstashes them
			const stamp = (n: string) => { const t = stashStore.getStash(n)?.timestamp; return typeof t === 'string' ? t : ''; };
			const names = [...stashStore.getNames()].sort((a, b) => stamp(a).localeCompare(stamp(b)));

			if (names.length === 0) {
				vscode.window.showInformationMessage('git-cl: No stashed changelists to unstash.');
				return;
			}

			let unstashedCount = 0;
			for (const name of names) {
				const success = await unstashSingleChangelist(scmProvider, name, gitRoot, false) === 'ok';
				if (success) {
					unstashedCount++;
				}
			}

			await scmProvider.refresh();
			if (unstashedCount > 0) {
				vscode.window.showInformationMessage(
					`git-cl: Unstashed ${unstashedCount} changelist(s).`
				);
			}
		}
	);

	const branchFromChangelistCmd = registerCommand(
		'git-cl.branchFromChangelist',
		async (...args: unknown[]) => {
			const changelistName = resolveChangelistName(args);
			const name = changelistName ?? await pickChangelistForAction(scmProvider, 'branch from');
			if (!name) {
				return;
			}

			const store = scmProvider.getChangelistStore();
			store.load();
			const files = store.getFiles(name);
			if (files.length === 0) {
				vscode.window.showInformationMessage(`git-cl: Changelist "${name}" is empty.`);
				return;
			}

			// Prompt for branch name (defaults to changelist name)
			const branchName = await vscode.window.showInputBox({
				prompt: 'Enter branch name',
				value: name,
				placeHolder: 'feature/my-branch',
				validateInput: async (value) => {
					if (!value || value.trim().length === 0) {
						return 'Branch name cannot be empty';
					}
					// Git's own rules, checked before anything is stashed
					if (!await isValidBranchName(value, gitRoot)) {
						return 'Not a valid branch name (see git help check-ref-format)';
					}
					return null;
				},
			});
			if (!branchName) {
				return;
			}

			if (!await isValidBranchName(branchName, gitRoot)) {
				vscode.window.showErrorMessage(`git-cl: "${branchName}" is not a valid branch name.`);
				return;
			}

			// Check if branch already exists
			const exists = await gitBranchExists(branchName, gitRoot);
			if (exists) {
				vscode.window.showErrorMessage(`git-cl: Branch "${branchName}" already exists.`);
				return;
			}

			// Get current branch for base branch prompt and rollback
			let currentBranch: string | null;
			try {
				currentBranch = await getCurrentBranch(gitRoot);
			} catch {
				vscode.window.showErrorMessage('git-cl: Failed to determine current branch.');
				return;
			}

			// As git-cl: rolling back would have no branch to return to
			if (currentBranch === null) {
				vscode.window.showErrorMessage('git-cl: Cannot create a branch from a detached HEAD. Check out a branch first.');
				return;
			}

			// Optionally prompt for base branch (defaults to current branch)
			const baseBranch = await vscode.window.showInputBox({
				prompt: `Base branch (leave empty for current: ${currentBranch})`,
				placeHolder: currentBranch,
			});
			// undefined = cancelled, empty string = use default
			if (baseBranch === undefined) {
				return;
			}
			const resolvedBase = baseBranch.trim() || undefined;

			// Validate: no unassigned uncommitted changes
			let gitStatusMap: Map<string, string>;
			try {
				gitStatusMap = await getGitStatus(gitRoot);
			} catch {
				vscode.window.showErrorMessage('git-cl: Failed to read git status.');
				return;
			}

			const stashStore = scmProvider.getStashStore();
			stashStore.load();
			const stashedFiles = stashStore.getStashedFiles();

			// Collect all files assigned to active changelists
			const assignedFiles = new Set<string>();
			const allChangelists = store.getAll();
			for (const clFiles of Object.values(allChangelists)) {
				for (const f of clFiles) {
					assignedFiles.add(f);
				}
			}

			// Check for unassigned uncommitted changes. Untracked files are not
			// touched by a branch switch: they stay and come along, as in git-cl.
			// Staged paths are read separately: a file git rm --cached removed from
			// the index is untracked in the status map, but its deletion is staged.
			let stagedPaths: Set<string>;
			try {
				stagedPaths = await getStagedPaths(gitRoot);
			} catch {
				vscode.window.showErrorMessage('git-cl: Failed to read git status.');
				return;
			}
			const unassigned: string[] = [];
			const changed = new Set([...[...gitStatusMap].filter(([, status]) => status !== '??').map(([p]) => p), ...stagedPaths]);
			for (const filePath of changed) {
				if (!assignedFiles.has(filePath) && !stashedFiles.has(filePath) && !isRenameSource(gitStatusMap, filePath)) {
					unassigned.push(filePath);
				}
			}

			if (unassigned.length > 0) {
				const answer = await vscode.window.showWarningMessage(
					`There are ${unassigned.length} uncommitted change(s) not in any changelist, which would move to the new branch unnoticed. Please assign them to a changelist first, or commit/stash them.\n\nFiles: ${unassigned.slice(0, 5).join(', ')}${unassigned.length > 5 ? '...' : ''}`,
					{ modal: true },
					'Cancel'
				);
				// Only option is cancel (or dismiss)
				return;
			}

			// git stash records the whole index, so with several changelists a
			// staged file goes into every stash made while it is staged; git-cl
			// refuses, and so does this (the extra copies would keep stashes)
			const active = store.getNames().filter(n => store.getFiles(n).length > 0);
			if (active.length > 1) {
				const staged = active.flatMap(n => store.getFiles(n)
					.filter(f => stagedPaths.has(f))
					.map(f => `${f} (${n})`));
				if (staged.length > 0) {
					vscode.window.showErrorMessage(
						`git-cl: Cannot create the branch: it stashes every active changelist, and staged files would go into each of those stashes. Unstage them first: ${staged.slice(0, 5).join(', ')}${staged.length > 5 ? ', ...' : ''}.`
					);
					return;
				}
			}

			// Stash all active changelists
			const activeNames = [...store.getNames()];
			const stashedByUs: string[] = [];

			for (const clName of activeNames) {
				const clFiles = store.getFiles(clName);
				if (clFiles.length === 0) {
					continue;
				}
				const success = await stashSingleChangelist(scmProvider, clName, gitRoot);
				if (!success) {
					// Rollback: unstash everything we already stashed
					for (const stashedName of stashedByUs.reverse()) {
						await unstashSingleChangelist(scmProvider, stashedName, gitRoot, true);
					}
					vscode.window.showErrorMessage(`git-cl: Failed to stash changelist "${clName}". Branch creation aborted.`);
					await scmProvider.refresh();
					return;
				}
				stashedByUs.push(clName);
			}

			// Create and switch to the new branch
			try {
				await gitCheckoutBranch(branchName, gitRoot, resolvedBase);
			} catch (e: unknown) {
				// Rollback: unstash all changelists and stay on original branch
				for (const stashedName of stashedByUs.reverse()) {
					await unstashSingleChangelist(scmProvider, stashedName, gitRoot, true);
				}
				const msg = e instanceof Error ? e.message : String(e);
				vscode.window.showErrorMessage(`git-cl: Failed to create branch "${branchName}": ${msg}`);
				await scmProvider.refresh();
				return;
			}

			// Unstash the target changelist only
			const unstashResult = await unstashSingleChangelist(scmProvider, name, gitRoot, true);
			if (unstashResult === 'metadata-failed') {
				// The changes are back on the new branch; switching back would take them along
				await scmProvider.refresh();
				vscode.window.showErrorMessage(
					`git-cl: Created branch "${branchName}" and restored the changes of "${name}", but its changelist could not be saved. See the message above.`
				);
				return;
			}
			if (unstashResult === 'conflict') {
				// The working tree has conflicts, so switching back is not possible;
				// the other changelists stay stashed for the user to unstash later
				await scmProvider.refresh();
				vscode.window.showErrorMessage(
					`git-cl: Created branch "${branchName}", but changelist "${name}" was unstashed with conflicts. Resolve them before continuing.`
				);
				return;
			}
			if (unstashResult === 'failed') {
				// Rollback: switch back to original branch, unstash everything
				try {
					await gitCheckoutExistingBranch(currentBranch, gitRoot);
				} catch { /* best effort */ }
				for (const stashedName of stashedByUs.reverse()) {
					await unstashSingleChangelist(scmProvider, stashedName, gitRoot, true);
				}
				vscode.window.showErrorMessage(`git-cl: Failed to unstash changelist "${name}" on new branch. Rolled back to original branch.`);
				await scmProvider.refresh();
				return;
			}

			await scmProvider.refresh();
			vscode.window.showInformationMessage(
				`git-cl: Created branch "${branchName}" with changelist "${name}".`
			);
		}
	);

	context.subscriptions.push(statusCmd, refreshCmd, pruneCmd, addToChangelistCmd, removeFromChangelistCmd, openFileDiffCmd, moveChangelistCmd, deleteChangelistCmd, deleteAllChangelistsCmd, stageChangelistCmd, stageAndDeleteChangelistCmd, unstageChangelistCmd, unstageAndDeleteChangelistCmd, commitChangelistCmd, commitAndKeepChangelistCmd, commitChangelistFromFileCmd, diffChangelistCmd, diffChangelistStagedCmd, diffChangelistBothCmd, checkoutChangelistCmd, stashChangelistCmd, stashAllChangelistsCmd, unstashChangelistCmd, unstashForceChangelistCmd, unstashAllChangelistsCmd, branchFromChangelistCmd);
	outputChannel.appendLine('git-cl extension activated.');
}

/** The first few of a list of paths, for a message. */
function listSome(items: readonly string[], max = 5): string {
	return `${items.slice(0, max).join(', ')}${items.length > max ? ', ...' : ''}`;
}

/**
 * The changelists, reloaded, if all of the named ones exist. Otherwise shows
 * which are missing and returns undefined: as git-cl, nothing is done then.
 */
function loadNamedChangelists(
	scmProvider: ChangelistTreeDataProvider,
	names: readonly string[],
	nothingDone: string
): Readonly<Record<string, readonly string[]>> | undefined {
	const store = scmProvider.getChangelistStore();
	store.load();
	const all = store.getAll();
	const missing = names.filter(name => !Object.prototype.hasOwnProperty.call(all, name));
	if (missing.length > 0) {
		vscode.window.showErrorMessage(
			`git-cl: ${missing.map(name => `Changelist "${name}" not found.`).join(' ')}${names.length > 1 ? ` ${nothingDone}` : ''}`
		);
		return undefined;
	}
	return all;
}

/** A note on untracked files of the changelists, which Git cannot stage or commit yet. */
function untrackedNote(
	names: readonly string[],
	changelists: Readonly<Record<string, readonly string[]>>,
	status: ReadonlyMap<string, string>
): string {
	const untracked = collectFiles(names, changelists, f => status.get(f) === '??');
	return untracked.length > 0
		? ` Untracked files are left out until you add them to Git: ${listSome(untracked)}.`
		: '';
}

/**
 * Delete changelists after an operation on them succeeded (the file is
 * reloaded: it may have changed meanwhile). A changelist whose files changed
 * since `before`, which the operation worked on, is kept with a warning:
 * the files added meanwhile were left out of it. Warns if it cannot be saved.
 */
function deleteChangelistsAfter(
	scmProvider: ChangelistTreeDataProvider,
	names: readonly string[],
	before: Readonly<Record<string, readonly string[]>>,
	operation: string
): void {
	const store = scmProvider.getChangelistStore();
	const changed: string[] = [];
	try {
		store.load();
		for (const name of names) {
			if (JSON.stringify(store.getFiles(name)) === JSON.stringify(before[name] ?? [])) {
				store.deleteChangelist(name);
			} else if (store.getFiles(name).length > 0) {
				changed.push(name);
			}
		}
		store.save();
	} catch (e: unknown) {
		const msg = e instanceof Error ? e.message : String(e);
		vscode.window.showWarningMessage(`git-cl: ${operation} succeeded but failed to update changelist data: ${msg}`);
		return;
	}
	if (changed.length > 0) {
		vscode.window.showWarningMessage(
			`git-cl: ${operation} succeeded, but ${changelistLabel(changed)} changed meanwhile, so ${changed.length > 1 ? 'they were' : 'it was'} kept. Check ${changed.length > 1 ? 'their' : 'its'} files and delete ${changed.length > 1 ? 'them' : 'it'} if you no longer need ${changed.length > 1 ? 'them' : 'it'}.`
		);
	}
}

/**
 * Stage the tracked files with changes of the changelists, as `git cl stage`;
 * with `deleteAfter`, delete the changelists afterwards (`--delete`).
 */
async function stageChangelists(
	scmProvider: ChangelistTreeDataProvider,
	gitRoot: string,
	names: readonly string[],
	deleteAfter: boolean
): Promise<void> {
	const changelists = loadNamedChangelists(scmProvider, names, 'Nothing was staged.');
	if (!changelists) {
		return;
	}
	const label = changelistLabel(names);

	// git add would mark a file with conflict markers as resolved
	const gitStatusMap = await readStatusUnlessConflicted(gitRoot, 'stage');
	if (!gitStatusMap) {
		return;
	}

	// Tracked files with changes; untracked ones ("??") need git add first
	const files = collectFiles(names, changelists, f => {
		const status = gitStatusMap.get(f);
		return status !== undefined && status !== '??';
	});
	if (files.length === 0) {
		vscode.window.showInformationMessage(
			`git-cl: No tracked files with changes to stage in ${label}.${untrackedNote(names, changelists, gitStatusMap)}`
		);
		return;
	}

	// A staged deletion (the old path of a staged rename too) is staged
	// already and no longer exists, so `git add` would reject it
	const toAdd = files.filter(f => gitStatusMap.get(f) !== 'D ' && !isRenameSource(gitStatusMap, f));
	try {
		await gitAdd(toAdd, gitRoot);
	} catch (e: unknown) {
		const msg = e instanceof Error ? e.message : String(e);
		vscode.window.showErrorMessage(`git-cl: Failed to stage files: ${msg}`);
		return;
	}

	if (deleteAfter) {
		deleteChangelistsAfter(scmProvider, names, changelists, 'Staging');
	}
	await scmProvider.refresh();
}

/**
 * Unstage the staged files of the changelists, as `git cl unstage`; with
 * `deleteAfter`, delete the changelists afterwards (`--delete`).
 */
async function unstageChangelists(
	scmProvider: ChangelistTreeDataProvider,
	gitRoot: string,
	names: readonly string[],
	deleteAfter: boolean
): Promise<void> {
	const changelists = loadNamedChangelists(scmProvider, names, 'Nothing was unstaged.');
	if (!changelists) {
		return;
	}
	const label = changelistLabel(names);

	const gitStatusMap = await readStatusUnlessConflicted(gitRoot, 'unstage');
	if (!gitStatusMap) {
		return;
	}

	// A file `git rm --cached` took out of the index is untracked in the
	// status, but its deletion is staged: the index diff has it
	let stagedPaths: Set<string>;
	try {
		stagedPaths = await getStagedPaths(gitRoot);
	} catch {
		vscode.window.showErrorMessage('git-cl: Failed to read the staged changes.');
		return;
	}
	// The first status letter is the index's: a space, or "?" for an
	// untracked file, means nothing is staged
	const files = collectFiles(names, changelists, f => {
		const status = gitStatusMap.get(f);
		return status !== undefined && (status === '??' ? stagedPaths.has(f) : status[0] !== ' ');
	});
	if (files.length === 0) {
		vscode.window.showInformationMessage(`git-cl: No staged files to unstage in ${label}.`);
		return;
	}

	try {
		await gitReset(files, gitRoot);
	} catch (e: unknown) {
		const msg = e instanceof Error ? e.message : String(e);
		vscode.window.showErrorMessage(`git-cl: Failed to unstage files: ${msg}`);
		return;
	}

	if (deleteAfter) {
		deleteChangelistsAfter(scmProvider, names, changelists, 'Unstaging');
	}
	await scmProvider.refresh();
}

/**
 * Commit the tracked files with changes of the changelists as one commit,
 * as `git cl commit`. The message is asked for, or read from a file the user
 * picks (`-F`). The changelists are deleted afterwards unless `keep` is set
 * (`--keep`).
 */
async function commitChangelists(
	scmProvider: ChangelistTreeDataProvider,
	gitRoot: string,
	names: readonly string[],
	options: { keep: boolean; messageFrom: 'input' | 'file' }
): Promise<void> {
	const changelists = loadNamedChangelists(scmProvider, names, 'Nothing was committed.');
	if (!changelists) {
		return;
	}
	const label = changelistLabel(names);

	// The commit would take conflict markers in, or finish the merge unresolved
	const gitStatusMap = await readStatusUnlessConflicted(gitRoot, 'commit');
	if (!gitStatusMap) {
		return;
	}

	// Tracked files with changes; untracked ones ("??") need git add first
	const trackedFiles = collectFiles(names, changelists, f => {
		const status = gitStatusMap.get(f);
		return status !== undefined && status !== '??';
	});
	if (trackedFiles.length === 0) {
		vscode.window.showInformationMessage(
			`git-cl: No tracked files with changes to commit in ${label}.${untrackedNote(names, changelists, gitStatusMap)}`
		);
		return;
	}

	// Only the changelists' paths are committed, so a staged rename with
	// one side elsewhere would be committed as just an addition or deletion
	const split = findSplitRenames(trackedFiles, gitStatusMap);
	const oldPathsAdded: string[] = [];
	if (split.length > 0) {
		const shown = split.slice(0, 3).map(({ present, missing }) => `${present} ↔ ${missing}`).join(', ');
		// An old path recreated in the work tree would be committed with
		// its new contents rather than as the staged deletion
		const recreated = split.some(({ missing, missingIsOld }) => missingIsOld && pathExists(gitRoot, missing));
		const answer = await vscode.window.showWarningMessage(
			`${split.length} staged rename(s) have only one side in ${label}: ${shown}${split.length > 3 ? ', ...' : ''}. Committing only one side commits just the addition or the deletion.`,
			{ modal: true },
			...(recreated ? [] : ['Include Both Sides']),
			'Commit Anyway'
		);
		if (answer === 'Include Both Sides') {
			trackedFiles.push(...split.map(({ missing }) => missing));
			oldPathsAdded.push(...split.filter(r => r.missingIsOld).map(r => r.missing));
		} else if (answer !== 'Commit Anyway') {
			return;
		}
	}

	let message: string;
	if (options.messageFrom === 'file') {
		const picked = await vscode.window.showOpenDialog({
			title: `Commit message file for ${label}`,
			openLabel: 'Use as Commit Message',
			canSelectFiles: true,
			canSelectFolders: false,
			canSelectMany: false,
			defaultUri: vscode.Uri.file(gitRoot),
		});
		if (!picked || picked.length === 0) {
			return;
		}
		try {
			message = readCommitMessageFile(picked[0].fsPath);
		} catch (e: unknown) {
			const msg = e instanceof Error ? e.message : String(e);
			vscode.window.showErrorMessage(`git-cl: Cannot read the commit message from ${picked[0].fsPath}: ${msg}. Nothing was committed.`);
			return;
		}
	} else {
		const input = await vscode.window.showInputBox({
			prompt: `Commit message for ${label}`,
			placeHolder: 'Enter commit message',
			validateInput: value => {
				if (!value || value.trim().length === 0) {
					return 'Commit message cannot be empty';
				}
				return null;
			},
		});
		if (!input) {
			return;
		}
		message = input.trim();
	}

	// Checked again: the old path may have been recreated while the prompt was open
	const recreatedNow = trackedFiles.find(p => (oldPathsAdded.includes(p) || isRenameSource(gitStatusMap, p)) && pathExists(gitRoot, p));
	if (recreatedNow !== undefined) {
		vscode.window.showErrorMessage(
			`git-cl: "${recreatedNow}" was recreated, so committing it would not commit the rename's deletion. Nothing was committed.`
		);
		return;
	}

	try {
		await gitCommit(trackedFiles, message, gitRoot);
	} catch (e: unknown) {
		const msg = e instanceof Error ? e.message : String(e);
		vscode.window.showErrorMessage(`git-cl: Commit failed: ${msg}`);
		return;
	}

	// Deleted after the commit unless kept, as git-cl does
	if (!options.keep) {
		deleteChangelistsAfter(scmProvider, names, changelists, 'Commit');
	}

	await scmProvider.refresh();
	vscode.window.showInformationMessage(
		`git-cl: Committed ${trackedFiles.length} file(s) from ${label}.${options.keep ? ` Kept ${label}.` : ''}`
	);
}

/**
 * A URI for a version of a file of the repository. `snapshot` tells diffs
 * apart: VS Code keeps a virtual document open under its URI, so a diff
 * opened again after the file was staged or committed would show the old
 * content under the same one.
 */
function fileVersionUri(gitRoot: string, file: string, version: FileVersion, snapshot: string): vscode.Uri {
	if (version === 'workingTree') {
		return vscode.Uri.file(path.join(gitRoot, file));
	}
	const scheme = version === 'head' ? HEAD_SCHEME : version === 'index' ? INDEX_SCHEME : EMPTY_SCHEME;
	return vscode.Uri.from({ scheme, path: `/${file}`, query: snapshot });
}

/**
 * Open the changes of the changelists' files in editor tabs, as `git cl diff`
 * shows them: all changes, the staged ones (`--staged`), or the unstaged and
 * the staged ones apart (`--both`).
 */
async function diffChangelists(
	scmProvider: ChangelistTreeDataProvider,
	gitRoot: string,
	names: readonly string[],
	mode: DiffMode
): Promise<void> {
	const changelists = loadNamedChangelists(scmProvider, names, 'Nothing to diff.');
	if (!changelists) {
		return;
	}
	const label = changelistLabel(names);

	let gitStatusMap: Map<string, string>;
	try {
		gitStatusMap = await getGitStatus(gitRoot);
	} catch {
		vscode.window.showErrorMessage('git-cl: Failed to read git status.');
		return;
	}

	// A directory entry, which older versions stored, stands for the changed
	// files in it, as git diff takes it
	const isDir = realDirChecker(gitRoot);
	const files = uniqueNames(collectFiles(names, changelists, () => true).flatMap(entry =>
		gitStatusMap.has(entry) || !isDir(entry)
			? [entry]
			: [...gitStatusMap.keys()].filter(f => f.startsWith(`${entry.replace(/\/+$/, '')}/`)).sort()
	));
	let stagedPaths = new Set<string>();
	let conflicted: string[] = [];
	if (mode !== 'all') {
		try {
			stagedPaths = await getStagedPaths(gitRoot);
		} catch {
			vscode.window.showErrorMessage('git-cl: Failed to read the staged changes.');
			return;
		}
		// An unmerged file has no single staged version to compare
		const inChangelists = new Set(files);
		conflicted = findMergeConflicts(gitStatusMap).filter(f => inChangelists.has(f));
		if (conflicted.length > 0) {
			vscode.window.showWarningMessage(
				`git-cl: Left out of the diff, as they have unresolved merge conflicts: ${listSome(conflicted)}. Open them to resolve the conflicts.`
			);
		}
	}

	const tabs = diffTabs(files, gitStatusMap, mode, stagedPaths);
	if (tabs.length === 0) {
		if (conflicted.length === 0) {
			const what = mode === 'staged' ? 'staged changes' : 'changed files';
			vscode.window.showInformationMessage(`git-cl: No ${what} to diff in ${label}.`);
		}
		return;
	}

	const snapshot = `v=${Date.now()}`;
	for (const tab of tabs) {
		const right = fileVersionUri(gitRoot, tab.file, tab.right, snapshot);
		if (tab.left === undefined) {
			await vscode.commands.executeCommand('vscode.open', right, { preview: false });
		} else {
			await vscode.commands.executeCommand('vscode.diff',
				fileVersionUri(gitRoot, tab.file, tab.left, snapshot),
				right,
				`${path.basename(tab.file)} (${tab.label})`,
				{ preview: false }
			);
		}
	}
}

/**
 * Resolve a single file path from a command argument.
 * Handles both TreeNode (from our tree view) and SourceControlResourceState
 * (from built-in Git context menu).
 */
function resolveFilePathFromArg(
	gitRoot: string,
	arg: unknown
): string | undefined {
	if (!arg || typeof arg !== 'object') {
		return undefined;
	}

	// TreeNode from our tree view
	if ('type' in (arg as Record<string, unknown>)) {
		const node = arg as TreeNode;
		if (node.type === 'changelistFile' || node.type === 'unassignedFile') {
			return node.filePath;
		}
		return undefined;
	}

	// SourceControlResourceState from built-in Git
	if ('resourceUri' in (arg as Record<string, unknown>)) {
		const resource = arg as vscode.SourceControlResourceState;
		return path.relative(gitRoot, resource.resourceUri.fsPath)
			.split(path.sep).join('/');
	}

	return undefined;
}

/**
 * Resolve file paths from command arguments (context menu) or prompt the user
 * to select files from git status (command palette).
 * Handles both TreeNode args (from our tree view) and SourceControlResourceState
 * args (from built-in Git's context menu).
 */
async function resolveFilePaths(
	gitRoot: string,
	args: unknown[]
): Promise<string[] | undefined> {
	// Context menu with multi-select: second arg is the array of selected items
	if (args.length >= 2 && Array.isArray(args[1])) {
		const items = args[1] as unknown[];
		const paths = items
			.map(item => resolveFilePathFromArg(gitRoot, item))
			.filter((p): p is string => p !== undefined);
		if (paths.length > 0) {
			return paths;
		}
	}

	// Context menu single-select: first arg is the clicked item
	if (args.length >= 1 && args[0]) {
		const filePath = resolveFilePathFromArg(gitRoot, args[0]);
		if (filePath) {
			return [filePath];
		}
	}

	// Command palette — show file picker from git status
	let gitStatus: Map<string, string>;
	try {
		gitStatus = await getGitStatus(gitRoot);
	} catch {
		vscode.window.showErrorMessage('git-cl: Failed to read git status.');
		return undefined;
	}

	if (gitStatus.size === 0) {
		vscode.window.showInformationMessage('git-cl: No changed files to add.');
		return undefined;
	}

	const items: vscode.QuickPickItem[] = [];
	for (const [filePath, status] of gitStatus) {
		items.push({
			label: filePath,
			description: status.trim(),
		});
	}

	const picked = await vscode.window.showQuickPick(items, {
		canPickMany: true,
		placeHolder: 'Select files to add to a changelist',
	});

	if (!picked || picked.length === 0) {
		return undefined;
	}

	return picked.map(item => item.label);
}

/**
 * Resolve file paths for removal: from context menu args or prompt the user
 * to pick files from existing changelists (command palette).
 */
async function resolveFilePathsFromChangelists(
	gitRoot: string,
	scmProvider: ChangelistTreeDataProvider,
	args: unknown[]
): Promise<string[] | undefined> {
	// Context menu with multi-select: second arg is the array of selected items
	if (args.length >= 2 && Array.isArray(args[1])) {
		const items = args[1] as unknown[];
		const paths = items
			.map(item => resolveFilePathFromArg(gitRoot, item))
			.filter((p): p is string => p !== undefined);
		if (paths.length > 0) {
			return paths;
		}
	}

	// Context menu single-select: first arg is the clicked item
	if (args.length >= 1 && args[0]) {
		const filePath = resolveFilePathFromArg(gitRoot, args[0]);
		if (filePath) {
			return [filePath];
		}
	}

	// Command palette — show file picker from all changelists
	const store = scmProvider.getChangelistStore();
	store.load();
	const changelists = store.getAll();

	const items: vscode.QuickPickItem[] = [];
	for (const [name, files] of Object.entries(changelists)) {
		for (const filePath of files) {
			items.push({
				label: filePath,
				description: name,
			});
		}
	}

	if (items.length === 0) {
		vscode.window.showInformationMessage('git-cl: No files in any changelist to remove.');
		return undefined;
	}

	const picked = await vscode.window.showQuickPick(items, {
		canPickMany: true,
		placeHolder: 'Select files to remove from their changelist',
	});

	if (!picked || picked.length === 0) {
		return undefined;
	}

	return picked.map(item => item.label);
}

/**
 * Show a QuickPick to select an existing changelist or create a new one.
 */
async function pickChangelist(
	scmProvider: ChangelistTreeDataProvider
): Promise<string | undefined> {
	const store = scmProvider.getChangelistStore();
	store.load();
	const existingNames = store.getNames();

	const createNewLabel = '$(plus) Create New Changelist';
	const items: vscode.QuickPickItem[] = [
		{ label: createNewLabel, description: 'Enter a new changelist name' },
		...existingNames.map(name => ({
			label: name,
			description: `${store.getFiles(name).length} file(s)`,
		})),
	];

	const picked = await vscode.window.showQuickPick(items, {
		placeHolder: 'Select or create a changelist',
	});

	if (!picked) {
		return undefined;
	}

	if (picked.label === createNewLabel) {
		const stashStore = scmProvider.getStashStore();
		stashStore.load();
		const name = await vscode.window.showInputBox({
			prompt: 'Enter changelist name',
			placeHolder: 'my-feature',
			validateInput: value => validateChangelistName(value)
				?? (stashStore.getStash(value) ? `Changelist "${value}" is stashed. Unstash it first, or choose another name.` : null),
		});
		return name ?? undefined;
	}

	return picked.label;
}

/**
 * Resolve changelist name from context menu args (tree node click).
 * Returns the name or undefined if not invoked from a changelist node.
 */
function resolveChangelistName(
	args: unknown[]
): string | undefined {
	if (args.length < 1 || !args[0]) {
		return undefined;
	}

	const node = args[0] as TreeNode;
	if (typeof node === 'object' && node !== null && 'type' in node && node.type === 'changelist') {
		return node.name;
	}

	return undefined;
}

/**
 * Show QuickPick to select a changelist for a given action (command palette flow).
 */
async function pickChangelistForAction(
	scmProvider: ChangelistTreeDataProvider,
	action: string
): Promise<string | undefined> {
	const store = scmProvider.getChangelistStore();
	store.load();
	const names = store.getNames();

	if (names.length === 0) {
		vscode.window.showInformationMessage(`git-cl: No changelists to ${action}.`);
		return undefined;
	}

	const items: vscode.QuickPickItem[] = names.map(name => ({
		label: name,
		description: `${store.getFiles(name).length} file(s)`,
	}));

	const picked = await vscode.window.showQuickPick(items, {
		placeHolder: `Select a changelist to ${action}`,
	});

	return picked?.label;
}

/**
 * Changelist names from context menu args: the changelists selected in the
 * tree if the clicked one is among them, else the clicked one. Undefined if
 * not invoked from a changelist node.
 */
function resolveChangelistNames(args: unknown[]): string[] | undefined {
	const clicked = resolveChangelistName(args);
	if (clicked === undefined) {
		return undefined;
	}
	const selected = Array.isArray(args[1])
		? args[1].map(node => resolveChangelistName([node])).filter((name): name is string => name !== undefined)
		: [];
	return selected.includes(clicked) ? uniqueNames(selected) : [clicked];
}

/**
 * Show a QuickPick to select one or more changelists for an action (command
 * palette flow). Undefined if none is picked.
 */
async function pickChangelistsForAction(
	scmProvider: ChangelistTreeDataProvider,
	action: string
): Promise<string[] | undefined> {
	const store = scmProvider.getChangelistStore();
	store.load();
	const names = store.getNames();

	if (names.length === 0) {
		vscode.window.showInformationMessage(`git-cl: No changelists to ${action}.`);
		return undefined;
	}

	const picked = await vscode.window.showQuickPick(
		names.map(name => ({ label: name, description: `${store.getFiles(name).length} file(s)` })),
		{ placeHolder: `Select the changelists to ${action}`, canPickMany: true }
	);

	return picked && picked.length > 0 ? picked.map(item => item.label) : undefined;
}

/**
 * Delete changelists after confirming with the user, as `git cl delete`.
 */
async function deleteChangelistsWithConfirmation(
	scmProvider: ChangelistTreeDataProvider,
	names: readonly string[]
): Promise<void> {
	const changelists = loadNamedChangelists(scmProvider, names, 'Nothing was deleted.');
	if (!changelists) {
		return;
	}
	const fileCount = names.reduce((sum, name) => sum + changelists[name].length, 0);

	const what = names.length === 1
		? `${fileCount > 0 ? '' : 'empty '}changelist "${names[0]}"`
		: `${names.length} changelists (${names.map(name => `"${name}"`).join(', ')})`;
	const message = fileCount > 0
		? `Delete ${what}? ${fileCount} file(s) will be moved to Unassigned.`
		: `Delete ${what}?`;

	const answer = await vscode.window.showWarningMessage(
		message,
		{ modal: true },
		'Delete'
	);

	if (answer !== 'Delete') {
		return;
	}

	const store = scmProvider.getChangelistStore();
	try {
		store.load(); // the file may have changed while the prompt was open
		for (const name of names) {
			store.deleteChangelist(name);
		}
		store.save();
	} catch (e: unknown) {
		const msg = e instanceof Error ? e.message : String(e);
		vscode.window.showErrorMessage(`git-cl: ${msg}`);
		return;
	}

	await scmProvider.refresh();
}

/**
 * Stash a single changelist: categorize files, create git stash,
 * save metadata, and remove from cl.json. Rolls back on failure.
 * Returns true on success, false on failure (with error shown to user).
 */
async function stashSingleChangelist(
	scmProvider: ChangelistTreeDataProvider,
	name: string,
	gitRoot: string
): Promise<boolean> {
	// Load both files before changing Git state, so a damaged file stops here
	const store = scmProvider.getChangelistStore();
	store.load();
	const stashStore = scmProvider.getStashStore();
	stashStore.load();
	const files = store.getFiles(name);

	if (files.length === 0) {
		vscode.window.showInformationMessage(`git-cl: Changelist "${name}" is empty.`);
		return false;
	}

	// Get git status to categorize files
	const gitStatusMap = await readStatusUnlessConflicted(gitRoot, `stash "${name}"`);
	if (!gitStatusMap) {
		return false;
	}

	// Categorize files by status (matching Python git-cl behavior)
	const fileCategories: Required<Pick<FileCategories, 'unstaged_changes' | 'staged_additions' | 'untracked' | 'deleted_files'>> = {
		unstaged_changes: [],
		staged_additions: [],
		untracked: [],
		deleted_files: [],
	};

	const stashableFiles: string[] = [];

	// A directory entry (from older versions) has no status of its own: its
	// files would be left behind, so refuse as git-cl does
	const isDir = realDirChecker(gitRoot);
	const dirEntry = files.find(f => !gitStatusMap.has(f) && isDir(f));
	if (dirEntry !== undefined) {
		vscode.window.showErrorMessage(
			`git-cl: Cannot stash changelist "${name}": "${dirEntry}" is a directory. Remove it from the changelist and add the files in it instead.`
		);
		return false;
	}

	for (const filePath of files) {
		const status = gitStatusMap.get(filePath);
		if (!status) {
			continue; // clean file — nothing to stash
		}

		stashableFiles.push(filePath);

		if (status === '??') {
			fileCategories.untracked.push(filePath);
		} else if (status[1] === 'D' || (status[0] === 'D' && status[1] === ' ')) {
			fileCategories.deleted_files.push(filePath);
		} else if (status[0] === 'A') {
			fileCategories.staged_additions.push(filePath);
		} else {
			fileCategories.unstaged_changes.push(filePath);
		}
	}

	if (stashableFiles.length === 0) {
		vscode.window.showErrorMessage(
			`git-cl: No stashable files in changelist "${name}". All files are clean.`
		);
		return false;
	}

	// Unstash checks the saved paths with sanitizeFilePath; refuse now what it would refuse then
	try {
		files.forEach(f => checkStashablePath(f, gitRoot));
	} catch (e: unknown) {
		vscode.window.showErrorMessage(`git-cl: Cannot stash changelist "${name}": ${e instanceof Error ? e.message : String(e)}`);
		return false;
	}

	// Git checks each path against the index, where the old path of a staged
	// rename no longer is, so the stash would fail (git-cl's too)
	const renameSource = stashableFiles.find(f => isRenameSource(gitStatusMap, f));
	if (renameSource !== undefined) {
		vscode.window.showErrorMessage(
			`git-cl: Cannot stash changelist "${name}": "${renameSource}" is the old path of a staged rename, which git stash cannot save by path. Commit the rename, or unstage it, first.`
		);
		return false;
	}

	// Create stash
	const timestamp = new Date().toISOString();
	const stashMessage = `git-cl-stash:${name}:${timestamp}`;
	const hasUntracked = fileCategories.untracked.length > 0;

	try {
		await gitStashPush(stashMessage, gitRoot, stashableFiles, {
			includeUntracked: hasUntracked,
		});
	} catch (e: unknown) {
		const msg = e instanceof Error ? e.message : String(e);
		vscode.window.showErrorMessage(`git-cl: Failed to stash changelist "${name}": ${msg}`);
		return false;
	}

	// Find the stash just made by its message (unique to the millisecond),
	// not as the newest stash: another worktree may have pushed one since.
	// Its commit hash then identifies it exactly from now on.
	const created = await findStashEntry({ stash_message: stashMessage }, name, gitRoot);
	if (!created) {
		vscode.window.showErrorMessage(
			`git-cl: Stashed changelist "${name}" but could not find the stash afterwards. The changelist is kept; look for "${stashMessage}" in "git stash list".`
		);
		return false;
	}
	const stashRef = created.ref;

	// Current branch for metadata; null in a detached HEAD, as git-cl writes it
	let sourceBranch: string | null;
	try {
		sourceBranch = await getCurrentBranch(gitRoot);
	} catch {
		sourceBranch = null;
	}

	// Save stash metadata to cl-stashes.json
	const metadata: StashMetadata = {
		stash_ref: stashRef,
		stash_message: stashMessage,
		files: [...files],
		timestamp,
		source_branch: sourceBranch,
		file_categories: fileCategories,
		stash_commit: created.commit,
	};

	try {
		// Reload: git-cl may have changed the file during the Git calls above
		stashStore.load();
		stashStore.setStash(name, metadata);
		stashStore.save();
	} catch (e: unknown) {
		// Rollback: bring the changes back from the stash just created (not
		// drop it: it holds the only copy); keep it if that does not work out
		const msg = e instanceof Error ? e.message : String(e);
		const undo = await applyStashedChangelist(created.commit, stashableFiles, fileCategories.untracked, gitRoot);
		const where = undo.outcome === 'applied' && !undo.stashKept
			? 'Your changes were restored.'
			: `Your changes are in the stash "${stashMessage}" (see "git stash list").`;
		vscode.window.showErrorMessage(`git-cl: Failed to save stash metadata: ${msg} ${where}`);
		return false;
	}

	// Remove changelist from cl.json
	try {
		store.deleteChangelist(name);
		store.save();
	} catch (e: unknown) {
		// Rollback: remove from stash store and bring the changes back. The
		// changes come back even if the record cannot be removed: the
		// changelist is still active, so they belong in the working tree.
		const msg = e instanceof Error ? e.message : String(e);
		let recordKept = false;
		try {
			stashStore.load();
			stashStore.removeStash(name);
			stashStore.save();
		} catch {
			recordKept = true;
		}
		const undo = await applyStashedChangelist(created.commit, stashableFiles, fileCategories.untracked, gitRoot);
		const where = undo.outcome === 'applied'
			? 'Your changes were restored.'
			: `Your changes are in the stash "${stashMessage}" (see "git stash list").`;
		const record = recordKept ? ` Its stash record could not be removed either; "Prune Changelists" removes it once its stash is gone.` : '';
		vscode.window.showErrorMessage(`git-cl: Failed to update changelist data: ${msg} ${where}${record}`);
		return false;
	}

	return true;
}

/**
 * Resolve stash changelist name from context menu args (tree node click).
 * Returns the name or undefined if not invoked from a stashed changelist node.
 */
function resolveStashName(args: unknown[]): string | undefined {
	if (args.length < 1 || !args[0]) {
		return undefined;
	}

	const node = args[0] as TreeNode;
	if (typeof node === 'object' && node !== null && 'type' in node && node.type === 'stashedChangelist') {
		return node.name;
	}

	return undefined;
}

/**
 * Show QuickPick to select a stashed changelist for an action (command palette flow).
 */
async function pickStashedChangelistForAction(
	scmProvider: ChangelistTreeDataProvider,
	action: string
): Promise<string | undefined> {
	const stashStore = scmProvider.getStashStore();
	stashStore.load();
	const names = stashStore.getNames();

	if (names.length === 0) {
		vscode.window.showInformationMessage(`git-cl: No stashed changelists to ${action}.`);
		return undefined;
	}

	const items: vscode.QuickPickItem[] = names.map(name => {
		const meta = stashStore.getStash(name);
		return {
			label: name,
			description: `${meta?.files.length ?? 0} file(s) — ${meta ? describeStashOrigin(meta) : ''}`,
		};
	});

	const picked = await vscode.window.showQuickPick(items, {
		placeHolder: `Select a stashed changelist to ${action}`,
	});

	return picked?.label;
}

/**
 * Unstash a single changelist: validate branch/conflicts, find the stash,
 * apply it, and restore the changelist to cl.json.
 * If force is true, skip branch and conflict checks.
 * Returns 'ok' on success; 'conflict' if the changes were applied with
 * conflicts (the changelist is restored, the stash kept); 'metadata-failed'
 * if the changes were applied but the metadata could not be updated (the
 * stash is kept); 'failed' if nothing changed. Errors and warnings are
 * shown to the user.
 */
async function unstashSingleChangelist(
	scmProvider: ChangelistTreeDataProvider,
	name: string,
	gitRoot: string,
	force: boolean
): Promise<'ok' | 'conflict' | 'metadata-failed' | 'failed'> {
	const stashStore = scmProvider.getStashStore();
	stashStore.load();
	const metadata = stashStore.getStash(name);

	if (!metadata) {
		vscode.window.showErrorMessage(`git-cl: No stash found for changelist "${name}".`);
		return 'failed';
	}
	// Checked before anything changes: the changelist could not be restored afterwards
	try {
		metadata.files.forEach(f => checkStashablePath(f, gitRoot));
	} catch (e: unknown) {
		vscode.window.showErrorMessage(`git-cl: Cannot unstash "${name}": ${e instanceof Error ? e.message : String(e)}`);
		return 'failed';
	}

	if (!force) {
		// Branch checks, as git-cl makes them (its --force is "Unstash Anyway" here)
		let currentBranch: string | null;
		try {
			currentBranch = await getCurrentBranch(gitRoot);
		} catch {
			currentBranch = null;
		}
		let gitStatusMap: Map<string, string>;
		try {
			gitStatusMap = await getGitStatus(gitRoot);
		} catch {
			vscode.window.showErrorMessage('git-cl: Failed to read git status.');
			return 'failed';
		}

		// Older extension versions wrote "HEAD" for a detached HEAD; git-cl writes null
		const sourceBranch = typeof metadata.source_branch === 'string' && metadata.source_branch !== 'HEAD' ? metadata.source_branch : null;
		let branchWarning: string | undefined;
		if (currentBranch === null) {
			branchWarning = `You are not on a branch (detached HEAD, or a rebase in progress). Create or check out a branch first, or unstash "${name}" here anyway?`;
		} else if (sourceBranch === null || currentBranch !== sourceBranch) {
			const origin = sourceBranch ? `Changelist "${name}" was stashed from branch "${sourceBranch}", but you are on "${currentBranch}"` : `You are on "${currentBranch}"`;
			branchWarning = gitStatusMap.size > 0
				? `${origin}, which has uncommitted changes: unstashing here would mix both pieces of work. Commit or stash them first, or unstash anyway?`
				: sourceBranch ? `${origin}. Unstash anyway?` : undefined;
		}
		if (branchWarning) {
			const answer = await vscode.window.showWarningMessage(branchWarning, { modal: true }, 'Unstash Anyway', 'Cancel');
			if (answer !== 'Unstash Anyway') {
				return 'failed';
			}
		}

		// Conflict detection: check if stashed files conflict with current working tree

		const conflicts: string[] = [];
		for (const filePath of metadata.files) {
			const status = gitStatusMap.get(filePath);
			if (status) {
				conflicts.push(filePath);
			}
		}

		if (conflicts.length > 0) {
			const suggestions = [
				'Commit the conflicting files',
				'Stash the conflicting files',
				'Discard changes to the conflicting files',
			];
			const answer = await vscode.window.showWarningMessage(
				`${conflicts.length} file(s) in stashed changelist "${name}" conflict with your working tree:\n${conflicts.slice(0, 5).join(', ')}${conflicts.length > 5 ? '...' : ''}\n\nSuggestions: ${suggestions.join('; ')}.`,
				{ modal: true },
				'Unstash Anyway',
				'Cancel'
			);
			if (answer !== 'Unstash Anyway') {
				return 'failed';
			}
		}
	}

	// Load cl.json now, so a damaged file stops before the stash is applied
	const store = scmProvider.getChangelistStore();
	store.load();
	// As git-cl: the stashed files would be merged into another changelist of the same name
	if (store.getFiles(name).length > 0) {
		vscode.window.showErrorMessage(
			`git-cl: Cannot unstash "${name}": an active changelist with that name exists. Rename or delete it first.`
		);
		return 'failed';
	}

	// Find the stash: by its commit hash, else by its message
	const found = await findStashEntryUnambiguous(metadata, name, gitRoot);
	// A record with neither commit nor message is matched by name alone,
	// which another worktree's stash shares: confirm even a single match
	const byNameOnly = !(typeof metadata.stash_commit === 'string' && metadata.stash_commit)
		&& !(typeof metadata.stash_message === 'string' && metadata.stash_message);
	const candidates = found && 'ambiguous' in found ? found.ambiguous : found && byNameOnly ? [found] : undefined;
	let stashEntry = found && 'ambiguous' in found ? undefined : found;
	if (candidates) {
		// The record predates stash_commit; let the user say which stash is its own
		const picked = await vscode.window.showQuickPick(
			candidates.map(entry => ({ label: entry.ref, description: entry.message, entry })),
			{
				title: `Its record does not say which git stash belongs to changelist "${name}"`,
				placeHolder: 'Pick the stash of this changelist (others may belong to another worktree)',
			}
		);
		if (!picked) {
			return 'failed';
		}
		stashEntry = picked.entry;
	}
	if (!stashEntry) {
		vscode.window.showErrorMessage(
			`git-cl: Could not find git stash for changelist "${name}". The stash may have been popped or dropped outside git-cl; "Prune Changelists" removes the record.`
		);
		return 'failed';
	}

	// Apply only this changelist's files, restore what was staged, then drop the stash
	const untrackedFiles = metadata.file_categories?.untracked ?? [];
	const stashRef = stashEntry.ref;
	// The stash is dropped only once the metadata is updated (below)
	const result = await applyStashedChangelist(stashEntry.commit, metadata.files, untrackedFiles, gitRoot, { drop: false });
	if (result.outcome === 'failed') {
		vscode.window.showErrorMessage(`git-cl: Failed to unstash changelist "${name}": ${result.message}`);
		return 'failed';
	}
	if (result.outcome === 'conflict') {
		// The changes are in the working tree with conflict markers; unstashing
		// again would apply them twice, so the changelist is restored below and
		// the stash is kept in case it is needed.
		vscode.window.showWarningMessage(
			(result.partial
				? `git-cl: Changelist "${name}" was only partly unstashed (${result.partial.trim()}). Check the working tree; the stash is kept as ${stashRef}.`
				: `git-cl: Unstashed changelist "${name}" with conflicts. Resolve them in the working tree; the stash is kept as ${stashRef}.`)
				+ (result.unfiltered ? ' It could not be limited to this changelist\'s files, so changes of other files may have come back too.' : '')
		);
	} else {
		if (result.otherFiles.length > 0) {
			vscode.window.showWarningMessage(
				`git-cl: The stash of "${name}" also holds changes to files outside the changelist${result.unfiltered ? '' : ', which were not restored'}. The stash is kept as ${stashRef}.`
			);
		}
		if (result.notRestored.length > 0) {
			vscode.window.showWarningMessage(
				`git-cl: These files were changed or staged since they were stashed; their staged changes from the stash are now unstaged: ${result.notRestored.join(', ')}. The stash is kept as ${stashRef} in case you need the staged version.`
			);
		}
		if (result.indexRestoreFailed) {
			vscode.window.showWarningMessage(`git-cl: Your changes are back, but which of them are staged may differ from before. The stash is kept as ${stashRef}.`);
		}
		if (result.unfiltered) {
			vscode.window.showWarningMessage(
				`git-cl: Could not limit the stash to the files of "${name}", so it was applied whole; staged changes of files in other changelists may have come back.`
			);
		}
	}

	// Move the changelist from cl-stashes.json back to cl.json. Both are
	// reloaded, as git-cl may have changed them meanwhile. The record is
	// removed first, so that addFiles does not see its files as stashed.
	try {
		stashStore.load();
		store.load();
		// Replaced meanwhile (by git-cl or another window): the new record belongs to another stash
		if (JSON.stringify(stashStore.getStash(name)) !== JSON.stringify(metadata)) {
			throw new Error('its stash record was replaced meanwhile');
		}
		stashStore.removeStash(name);
		// git-cl refuses to unstash into an active changelist of the same name
		if (store.getFiles(name).length > 0) {
			throw new Error(`an active changelist "${name}" was created meanwhile`);
		}
		store.addFiles(name, [...metadata.files], stashStore, { validateName: false, checkPaths: false });
	} catch (e: unknown) {
		const msg = e instanceof Error ? e.message : String(e);
		vscode.window.showErrorMessage(
			`git-cl: Your changes for "${name}" are back, but the changelist could not be restored (${msg}). The stash is kept as ${stashRef}.`
		);
		return 'metadata-failed';
	}
	try {
		stashStore.save();
	} catch (e: unknown) {
		const msg = e instanceof Error ? e.message : String(e);
		vscode.window.showErrorMessage(`git-cl: Your changes for "${name}" are back, but stash metadata could not be updated (${msg}). The stash is kept as ${stashRef}.`);
		return 'metadata-failed';
	}
	try {
		store.save();
	} catch (e: unknown) {
		// Rollback: put the stash record back; the Git stash is still there
		try {
			stashStore.setStash(name, metadata);
			stashStore.save();
		} catch { /* best effort */ }
		const msg = e instanceof Error ? e.message : String(e);
		vscode.window.showErrorMessage(`git-cl: Your changes for "${name}" are back, but the changelist could not be saved (${msg}). The stash is kept as ${stashRef}.`);
		return 'metadata-failed';
	}

	// Metadata is updated: now the stash can go, unless it must be kept
	if (result.outcome === 'applied' && !result.stashKept) {
		try {
			if (!await dropStashCommit(stashEntry.commit, gitRoot)) {
				vscode.window.showWarningMessage(`git-cl: Could not drop ${stashRef}; its changes are already restored.`);
			}
		} catch (e: unknown) {
			vscode.window.showErrorMessage(`git-cl: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	return result.outcome === 'conflict' ? 'conflict' : 'ok';
}

/**
 * The git status, or undefined (with an error shown) if it cannot be read or
 * files have unresolved merge conflicts: git-cl refuses to stage, unstage,
 * commit, stash or revert then.
 */
async function readStatusUnlessConflicted(gitRoot: string, operation: string): Promise<Map<string, string> | undefined> {
	let status: Map<string, string>;
	try {
		status = await getGitStatus(gitRoot);
	} catch {
		vscode.window.showErrorMessage('git-cl: Failed to read git status.');
		return undefined;
	}
	const conflicts = findMergeConflicts(status);
	if (conflicts.length === 0) {
		return status;
	}
	vscode.window.showErrorMessage(
		`git-cl: Cannot ${operation} while merge conflicts are unresolved: ${conflicts.slice(0, 5).join(', ')}${conflicts.length > 5 ? ', ...' : ''}. Resolve them and mark them resolved with git add, or abort the merge.`
	);
	return undefined;
}

/**
 * Throw if a path cannot go through a stash and back: Stash and Unstash
 * check the same, so the extension never creates a stash it cannot restore.
 */
function checkStashablePath(file: string, gitRoot: string): void {
	sanitizeFilePath(file, gitRoot);
	// git-cl can store non-UTF-8 file names as lone surrogates, which Node
	// cannot pass to Git unchanged; the stash would be applied without them
	if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(file)) {
		throw new Error(`the path ${JSON.stringify(file)} is not valid UTF-8; use git cl stash and git cl unstash for it`);
	}
}

/**
 * Whether a path exists in the work tree with exactly this spelling, a
 * dangling symlink included. On a case-insensitive file system the old name
 * of a case-only rename (foo.ts → Foo.ts) would otherwise find the new file.
 */
function pathExists(gitRoot: string, file: string): boolean {
	let dir = gitRoot;
	try {
		// Each component, so that a case-only rename of a directory counts too
		for (const part of file.split('/').filter(Boolean)) {
			if (!fs.readdirSync(dir).includes(part)) {
				return false;
			}
			dir = path.join(dir, part);
		}
		fs.lstatSync(dir);
		return true;
	} catch {
		return false;
	}
}

// ANSI color codes for output channel formatting
const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const CYAN = '\x1b[36m';
const DIM = '\x1b[2m';

/**
 * Map a 2-char git porcelain status to an ANSI-colored status label.
 */
function colorizeStatus(status: string): string {
	if (status === '??') {
		return `${GREEN}??${RESET}`;
	}

	const index = status[0];
	const working = status[1];

	// Conflicts
	if (index === 'U' || working === 'U' ||
		(index === 'A' && working === 'A') ||
		(index === 'D' && working === 'D')) {
		return `${RED}${status}${RESET}`;
	}

	// Deleted
	if (working === 'D' || index === 'D') {
		return `${RED}${status}${RESET}`;
	}

	// Added
	if (index === 'A') {
		return `${GREEN}${status}${RESET}`;
	}

	// Modified
	if (working === 'M' || index === 'M') {
		return `${YELLOW}${status}${RESET}`;
	}

	// Renamed / Copied
	if (index === 'R' || index === 'C') {
		return `${YELLOW}${status}${RESET}`;
	}

	return status;
}

/**
 * Show formatted changelist status in the output channel.
 */
async function showFormattedStatus(
	outputChannel: vscode.OutputChannel,
	scmProvider: ChangelistTreeDataProvider,
	gitRoot: string
): Promise<void> {
	const store = scmProvider.getChangelistStore();
	store.load();
	const stashStore = scmProvider.getStashStore();
	stashStore.load();

	let gitStatusMap: Map<string, string>;
	try {
		gitStatusMap = await getGitStatus(gitRoot);
	} catch {
		vscode.window.showErrorMessage('git-cl: Failed to read git status.');
		return;
	}

	const changelists = store.getAll();
	const stashData = stashStore.getAll();
	const activeNames = Object.keys(changelists);
	const stashedNames = Object.keys(stashData);

	outputChannel.clear();
	outputChannel.appendLine(`${BOLD}=== git-cl status ===${RESET}`);
	outputChannel.appendLine('');

	// Active changelists section
	const assignedFiles = new Set<string>();

	if (activeNames.length > 0) {
		outputChannel.appendLine(`${BOLD}Active Changelists:${RESET}`);
		outputChannel.appendLine('');

		for (const name of activeNames) {
			const files = changelists[name];
			outputChannel.appendLine(`  ${BOLD}${CYAN}${name}${RESET} ${DIM}(${files.length} file${files.length !== 1 ? 's' : ''})${RESET}`);
			for (const filePath of files) {
				assignedFiles.add(filePath);
				const status = gitStatusMap.get(filePath);
				if (status) {
					outputChannel.appendLine(`    ${colorizeStatus(status)} ${filePath}`);
				} else {
					outputChannel.appendLine(`    ${DIM}  ${RESET} ${filePath} ${DIM}(clean)${RESET}`);
				}
			}
			outputChannel.appendLine('');
		}
	} else {
		outputChannel.appendLine(`${DIM}No active changelists.${RESET}`);
		outputChannel.appendLine('');
	}

	// Stashed changelists section
	if (stashedNames.length > 0) {
		outputChannel.appendLine(`${BOLD}Stashed Changelists:${RESET}`);
		outputChannel.appendLine('');

		for (const name of stashedNames) {
			const meta = stashData[name];
			outputChannel.appendLine(`  ${BOLD}${CYAN}${name}${RESET} ${DIM}(${describeStashOrigin(meta)})${RESET}`);
			for (const filePath of meta.files) {
				assignedFiles.add(filePath);
				outputChannel.appendLine(`    ${DIM}  ${filePath}${RESET}`);
			}
			outputChannel.appendLine('');
		}
	}

	// Unassigned files section
	const stashedFiles = stashStore.getStashedFiles();
	const unassigned: [string, string][] = [];
	for (const [filePath, status] of gitStatusMap) {
		if (!assignedFiles.has(filePath) && !stashedFiles.has(filePath) && !isRenameSource(gitStatusMap, filePath)) {
			unassigned.push([filePath, status]);
		}
	}

	if (unassigned.length > 0) {
		outputChannel.appendLine(`${BOLD}Unassigned Files:${RESET}`);
		outputChannel.appendLine('');
		for (const [filePath, status] of unassigned) {
			outputChannel.appendLine(`    ${colorizeStatus(status)} ${filePath}`);
		}
		outputChannel.appendLine('');
	}

	// Summary
	const totalActive = activeNames.reduce(
		(sum, name) => sum + changelists[name].length, 0
	);
	outputChannel.appendLine(
		`${DIM}${activeNames.length} changelist(s), ${totalActive} assigned file(s), ` +
		`${unassigned.length} unassigned, ${stashedNames.length} stashed${RESET}`
	);

	outputChannel.show(true);
}

export function deactivate(): void {
	// cleanup
}
