import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { execFile } from 'child_process';
import { ChangelistStore, findStaleEntries, realDirChecker } from './changelistStore';
import { StashStore, StashMetadata, describeStashOrigin } from './stashStore';
import { MetadataLoadError } from './metadataFile';
import { describeRefusals, pathsToAdd, readRepoFacts } from './addPaths';
import { findOrphanedStashes, getGitStatus, GitStatusMap, isRenameSource } from './gitUtils';

/** Files in HEAD: `git-cl-head:/<path>` */
export const HEAD_SCHEME = 'git-cl-head';
/** Files as staged: `git-cl-index:/<path>` */
export const INDEX_SCHEME = 'git-cl-index';
/** No content: the other side of a deletion. `git-cl-empty:/<path>` */
export const EMPTY_SCHEME = 'git-cl-empty';

/**
 * A file's content at a revision: `HEAD` or the index. Empty if no file is
 * there: a new file in HEAD, a staged deletion in the index, or a directory
 * at that path. A submodule shows the commit it records, as `git diff` does.
 * Any other failure (a file too large to read, say) is reported, rather than
 * shown as an empty file.
 */
class RevisionContentProvider implements vscode.TextDocumentContentProvider {
	constructor(private readonly gitRoot: string, private readonly revision: 'HEAD' | 'index') {}

	private git(args: string[]): Promise<string> {
		// As in gitUtils: these would change how the :(literal) pathspecs read
		const env = { ...process.env };
		delete env.GIT_ICASE_PATHSPECS;
		delete env.GIT_LITERAL_PATHSPECS;
		return new Promise((resolve, reject) => {
			execFile('git', args, { cwd: this.gitRoot, env, maxBuffer: 512 * 1024 * 1024 }, (error, stdout, stderr) => {
				if (error) {
					reject(new Error(stderr.trim() || error.message));
					return;
				}
				resolve(stdout);
			});
		});
	}

	/** The entry at the path, as [mode, object id], or undefined. */
	private async entry(file: string): Promise<[string, string] | undefined> {
		const pathspec = `:(literal)${file}`;
		if (this.revision === 'HEAD') {
			let listing: string;
			try {
				listing = await this.git(['ls-tree', '-z', 'HEAD', '--', pathspec]);
			} catch {
				return undefined; // no commit yet
			}
			// "<mode> <type> <id>\t<path>"; a directory is listed as itself
			const match = listing.split('\0').map(line => /^(\d+) \S+ (\S+)\t(.*)$/s.exec(line)).find(m => m?.[3] === file);
			return match ? [match[1], match[2]] : undefined;
		}
		// "<mode> <id> <stage>\t<path>"; a directory lists its files, which do not match
		const listing = await this.git(['ls-files', '-z', '--stage', '--', pathspec]);
		const match = listing.split('\0').map(line => /^(\d+) (\S+) 0\t(.*)$/s.exec(line)).find(m => m?.[3] === file);
		return match ? [match[1], match[2]] : undefined;
	}

	async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
		const relativePath = uri.path.startsWith('/') ? uri.path.slice(1) : uri.path;
		try {
			const entry = await this.entry(relativePath);
			if (!entry || entry[0] === '040000') {
				return '';
			}
			if (entry[0] === '160000') {
				return `Subproject commit ${entry[1]}\n`;
			}
			return await this.git(['cat-file', 'blob', entry[1]]);
		} catch (e: unknown) {
			const msg = e instanceof Error ? e.message : String(e);
			vscode.window.showErrorMessage(`git-cl: Could not read ${relativePath} from ${this.revision === 'HEAD' ? 'HEAD' : 'the index'}: ${msg}`);
			throw e;
		}
	}
}

function formatStashLabel(name: string, meta: StashMetadata): string {
	return `${name} (${describeStashOrigin(meta)})`;
}

export type TreeNode =
	| { type: 'changelist'; name: string }
	| { type: 'changelistFile'; filePath: string; changelistName: string }
	| { type: 'unassignedSection' }
	| { type: 'unassignedFile'; filePath: string }
	| { type: 'stashedChangelist'; name: string; metadata: StashMetadata }
	| { type: 'stashedFile'; filePath: string; stashName: string }
	| { type: 'folder'; dirPath: string; container: TreeNode };

type FileNode = Extract<TreeNode, { filePath: string }>;

export type ViewMode = 'list' | 'tree';

const TREE_MIME_TYPE = 'application/vnd.code.tree.git-cl.changelists';

/**
 * TreeDataProvider that surfaces changelists in a TreeView within the
 * Source Control sidebar.
 *
 * Tree structure: [active changelists] → Unassigned → [stashed changelists].
 */
export class ChangelistTreeDataProvider implements vscode.TreeDataProvider<TreeNode>, vscode.TreeDragAndDropController<TreeNode>, vscode.Disposable {
	readonly dropMimeTypes = [TREE_MIME_TYPE];
	readonly dragMimeTypes = [TREE_MIME_TYPE];
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined | void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	private readonly changelistStore: ChangelistStore;
	private readonly stashStore: StashStore;
	private readonly disposables: vscode.Disposable[] = [];

	private refreshTimeout: ReturnType<typeof setTimeout> | undefined;
	/** Bumped by each refresh; an older one still awaiting Git then publishes nothing */
	private refreshSeq = 0;
	private lastWarnedMissingFiles = new Set<string>();

	// Cached data from last refresh
	private cachedChangelists: Record<string, string[]> = {};
	private cachedStashData: Record<string, StashMetadata> = {};
	private cachedGitStatus: GitStatusMap = new Map();
	private cachedUnassigned: string[] = [];

	private lastLoadError: string | undefined;
	private viewMode: ViewMode = 'list';
	// Set by Expand/Collapse All. VS Code remembers each item's expansion by id, so the
	// generation goes into container ids to make it apply the new state.
	private forcedState: vscode.TreeItemCollapsibleState | undefined;
	private generation = 0;

	/**
	 * @param gitDir the worktree's own git directory (`git rev-parse --git-dir`), where git-cl keeps cl.json and cl-stashes.json
	 * @param gitCommonDir the directory shared by all worktrees (`git rev-parse --git-common-dir`), which holds the stash list
	 */
	constructor(
		private readonly gitRoot: string,
		private readonly outputChannel?: vscode.OutputChannel,
		private readonly gitDir: string = path.join(gitRoot, '.git'),
		private readonly gitCommonDir: string = gitDir,
	) {
		this.changelistStore = new ChangelistStore(gitRoot, gitDir);
		this.stashStore = new StashStore(gitRoot, gitDir);

		// Register HEAD and index content providers for diffs
		this.disposables.push(
			vscode.workspace.registerTextDocumentContentProvider(
				HEAD_SCHEME,
				new RevisionContentProvider(gitRoot, 'HEAD')
			),
			vscode.workspace.registerTextDocumentContentProvider(
				INDEX_SCHEME,
				new RevisionContentProvider(gitRoot, 'index')
			),
			vscode.workspace.registerTextDocumentContentProvider(
				EMPTY_SCHEME,
				{ provideTextDocumentContent: () => '' }
			)
		);

		this.setupWatchers();
		this.refresh().catch(err => {
			const msg = err instanceof Error ? err.message : String(err);
			this.outputChannel?.appendLine(`git-cl: Initial refresh error: ${msg}`);
		});
	}

	private setupWatchers(): void {
		const patterns = [
			{ dir: this.gitDir, file: 'cl.json' },
			{ dir: this.gitDir, file: 'cl-stashes.json' },
			{ dir: this.gitDir, file: 'index' },
			{ dir: this.gitDir, file: 'HEAD' },
			// A stash popped or dropped with plain git (in any worktree) can orphan a stash record
			{ dir: this.gitCommonDir, file: 'logs/refs/stash' },
			// The same with the reftable ref backend, which rewrites this list on every ref update
			{ dir: this.gitCommonDir, file: 'reftable/tables.list' },
		];
		for (const { dir, file } of patterns) {
			const watcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(vscode.Uri.file(dir), file)
			);
			watcher.onDidChange(() => this.debouncedRefresh());
			watcher.onDidCreate(() => this.debouncedRefresh());
			watcher.onDidDelete(() => this.debouncedRefresh());
			this.disposables.push(watcher);
		}

		// Refresh on file saves (git status may change)
		this.disposables.push(
			vscode.workspace.onDidSaveTextDocument(() => this.debouncedRefresh())
		);
	}

	private debouncedRefresh(): void {
		if (this.refreshTimeout) {
			clearTimeout(this.refreshTimeout);
		}
		this.refreshTimeout = setTimeout(() => {
			this.refresh().catch(err => {
				const msg = err instanceof Error ? err.message : String(err);
				this.outputChannel?.appendLine(`git-cl: Refresh error: ${msg}`);
			});
		}, 300);
	}

	async refresh(): Promise<void> {
		const seq = ++this.refreshSeq;
		try {
			this.changelistStore.load();
			this.stashStore.load();
			this.lastLoadError = undefined;
		} catch (err) {
			if (!(err instanceof MetadataLoadError)) {
				throw err;
			}
			// Show nothing rather than half the data, and warn once per problem
			this.cachedChangelists = {};
			this.cachedStashData = {};
			this.cachedUnassigned = [];
			void vscode.commands.executeCommand('setContext', 'git-cl:hasStaleEntries', false);
			if (this.lastLoadError !== err.message) {
				this.lastLoadError = err.message;
				this.outputChannel?.appendLine(`git-cl: ${err.message} ${err.hint}`);
				void vscode.window.showErrorMessage(`git-cl: ${err.message} ${err.hint}`);
			}
			this._onDidChangeTreeData.fire(undefined);
			return;
		}

		// Independent of the status: read the stash list meanwhile
		const orphanedStashes = findOrphanedStashes(this.stashStore.getAll(), this.gitRoot);
		let gitStatus: GitStatusMap;
		let gitStatusOk = true;
		try {
			gitStatus = await getGitStatus(this.gitRoot);
		} catch (err) {
			gitStatusOk = false;
			const errMsg = err instanceof Error ? err.message : String(err);
			this.outputChannel?.appendLine(`git-cl: Failed to read git status: ${errMsg}`);
			gitStatus = new Map();
		}
		if (seq !== this.refreshSeq) {
			return;
		}

		this.cachedChangelists = this.changelistStore.getAll();
		this.cachedStashData = this.stashStore.getAll();
		this.cachedGitStatus = gitStatus;
		// Without a git status every entry would look stale, so don't offer to prune
		const hasStale = (gitStatusOk && Object.keys(findStaleEntries(this.cachedChangelists, gitStatus, realDirChecker(this.gitRoot))).length > 0)
			|| (await orphanedStashes).length > 0;
		if (seq !== this.refreshSeq) {
			return;
		}
		void vscode.commands.executeCommand('setContext', 'git-cl:hasStaleEntries', hasStale);

		// Compute unassigned files
		const assignedFiles = new Set<string>();
		for (const files of Object.values(this.cachedChangelists)) {
			for (const f of files) {
				assignedFiles.add(f);
			}
		}

		const stashedFiles = this.stashStore.getStashedFiles();
		this.cachedUnassigned = [];
		for (const [filePath] of gitStatus) {
			if (!assignedFiles.has(filePath) && !stashedFiles.has(filePath) && !isRenameSource(gitStatus, filePath)) {
				this.cachedUnassigned.push(filePath);
			}
		}

		// Check for files in changelists that no longer exist on disk
		const currentMissingFiles = new Set<string>();
		for (const files of Object.values(this.cachedChangelists)) {
			for (const filePath of files) {
				const status = gitStatus.get(filePath);
				const isGitDeleted = status !== undefined &&
					(status[1] === 'D' || (status[0] === 'D' && status[1] === ' '));
				if (!isGitDeleted && !fs.existsSync(path.join(this.gitRoot, filePath))) {
					currentMissingFiles.add(filePath);
				}
			}
		}

		// Warn about newly missing files (avoid repeating for already-warned files)
		const newlyMissing = [...currentMissingFiles].filter(f => !this.lastWarnedMissingFiles.has(f));
		if (newlyMissing.length > 0) {
			const fileList = newlyMissing.slice(0, 3).join(', ');
			const suffix = newlyMissing.length > 3 ? ` and ${newlyMissing.length - 3} more` : '';
			vscode.window.showWarningMessage(
				`git-cl: ${newlyMissing.length} file(s) in changelists no longer exist on disk: ${fileList}${suffix}`
			);
		}
		this.lastWarnedMissingFiles = currentMissingFiles;

		this._onDidChangeTreeData.fire(undefined);
	}

	setAllExpanded(expanded: boolean): void {
		this.forcedState = expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed;
		this.generation++;
		this._onDidChangeTreeData.fire(undefined);
	}

	private containerItem(label: string | vscode.TreeItemLabel, defaultState: vscode.TreeItemCollapsibleState, id: string): vscode.TreeItem {
		const item = new vscode.TreeItem(label, this.forcedState ?? defaultState);
		item.id = this.generation ? `${id}#${this.generation}` : id;
		return item;
	}

	setViewMode(mode: ViewMode): void {
		this.viewMode = mode;
		this._onDidChangeTreeData.fire(undefined);
	}

	/** List mode shows the containing directory next to the file name, like the built-in Changes view. */
	private dirDescription(filePath: string): string | undefined {
		const dir = path.posix.dirname(filePath);
		return this.viewMode === 'list' && dir !== '.' ? dir : undefined;
	}

	private fileNodes(container: TreeNode): FileNode[] {
		switch (container.type) {
			case 'changelist':
				return (this.cachedChangelists[container.name] ?? []).map(filePath => ({
					type: 'changelistFile' as const,
					filePath,
					changelistName: container.name,
				}));
			case 'unassignedSection':
				return this.cachedUnassigned.map(filePath => ({
					type: 'unassignedFile' as const,
					filePath,
				}));
			case 'stashedChangelist':
				return container.metadata.files.map(filePath => ({
					type: 'stashedFile' as const,
					filePath,
					stashName: container.name,
				}));
			default:
				return [];
		}
	}

	/** Children of `container` directly under `prefix` ('' or 'dir/'): folders first in tree mode, all files in list mode. */
	private childrenUnder(container: TreeNode, prefix: string): TreeNode[] {
		const files = this.fileNodes(container);
		if (this.viewMode === 'list') {
			return files;
		}
		const folders = new Map<string, TreeNode>();
		const leaves: TreeNode[] = [];
		for (const node of files) {
			if (!node.filePath.startsWith(prefix)) {
				continue;
			}
			const slash = node.filePath.indexOf('/', prefix.length);
			if (slash === -1) {
				leaves.push(node);
			} else {
				const dirPath = node.filePath.slice(0, slash);
				if (!folders.has(dirPath)) {
					folders.set(dirPath, { type: 'folder', dirPath, container });
				}
			}
		}
		return [...folders.values(), ...leaves];
	}

	getTreeItem(element: TreeNode): vscode.TreeItem {
		switch (element.type) {
			case 'folder': {
				const item = this.containerItem(
					path.posix.basename(element.dirPath),
					vscode.TreeItemCollapsibleState.Expanded,
					`${this.getTreeItem(element.container).id}/dir:${element.dirPath}`
				);
				item.contextValue = 'folder';
				item.iconPath = vscode.ThemeIcon.Folder;
				item.resourceUri = vscode.Uri.file(path.join(this.gitRoot, element.dirPath));
				item.tooltip = element.dirPath;
				return item;
			}

			case 'changelist': {
				const files = this.cachedChangelists[element.name] ?? [];
				const item = this.containerItem(
					element.name,
					vscode.TreeItemCollapsibleState.Expanded,
					`cl:${element.name}`
				);
				item.contextValue = 'changelist';
				item.iconPath = new vscode.ThemeIcon('list-unordered', new vscode.ThemeColor('charts.blue'));
				item.description = `${files.length} file(s)`;
				return item;
			}

			case 'changelistFile': {
				const uri = vscode.Uri.file(path.join(this.gitRoot, element.filePath));
				const item = new vscode.TreeItem(uri);
				item.id = `cl:${element.changelistName}:${element.filePath}`;
				item.contextValue = 'changelistFile';
				item.description = this.dirDescription(element.filePath);
				item.command = this.createFileCommand(element.filePath, uri);
				item.resourceUri = uri;
				this.applyFileDecorations(item, element.filePath, uri);
				return item;
			}

			case 'unassignedSection': {
				const item = this.containerItem('Unassigned', vscode.TreeItemCollapsibleState.Collapsed, 'unassigned');
				item.contextValue = 'unassignedSection';
				item.description = `${this.cachedUnassigned.length} file(s)`;
				return item;
			}

			case 'unassignedFile': {
				const uri = vscode.Uri.file(path.join(this.gitRoot, element.filePath));
				const item = new vscode.TreeItem(uri);
				item.id = `unassigned:${element.filePath}`;
				item.contextValue = 'unassignedFile';
				item.description = this.dirDescription(element.filePath);
				item.command = this.createFileCommand(element.filePath, uri);
				item.resourceUri = uri;
				this.applyFileDecorations(item, element.filePath, uri);
				return item;
			}

			case 'stashedChangelist': {
				const item = this.containerItem(
					formatStashLabel(element.name, element.metadata),
					vscode.TreeItemCollapsibleState.Collapsed,
					`stash:${element.name}`
				);
				item.contextValue = 'stashedChangelist';
				item.iconPath = new vscode.ThemeIcon('archive');
				return item;
			}

			case 'stashedFile': {
				const uri = vscode.Uri.file(path.join(this.gitRoot, element.filePath));
				const item = new vscode.TreeItem(uri);
				item.id = `stash:${element.stashName}:${element.filePath}`;
				item.contextValue = 'stashedFile';
				item.description = [this.dirDescription(element.filePath), '(stashed)'].filter(Boolean).join(' ');
				item.resourceUri = uri;
				return item;
			}
		}
	}

	getChildren(element?: TreeNode): TreeNode[] {
		if (!element) {
			// Root level
			const nodes: TreeNode[] = [];

			// Active changelists
			for (const name of Object.keys(this.cachedChangelists)) {
				nodes.push({ type: 'changelist', name });
			}

			// Unassigned section (only if there are unassigned files)
			if (this.cachedUnassigned.length > 0) {
				nodes.push({ type: 'unassignedSection' });
			}

			// Stashed changelists
			for (const [name, metadata] of Object.entries(this.cachedStashData)) {
				nodes.push({ type: 'stashedChangelist', name, metadata });
			}

			return nodes;
		}

		return element.type === 'folder'
			? this.childrenUnder(element.container, `${element.dirPath}/`)
			: this.childrenUnder(element, '');
	}

	handleDrag(source: readonly TreeNode[], dataTransfer: vscode.DataTransfer, _token: vscode.CancellationToken): void {
		// Only allow dragging file nodes (changelist files and unassigned files)
		const draggable = source.filter(
			n => n.type === 'changelistFile' || n.type === 'unassignedFile'
		);
		if (draggable.length > 0) {
			dataTransfer.set(TREE_MIME_TYPE, new vscode.DataTransferItem(draggable));
		}
	}

	async handleDrop(target: TreeNode | undefined, dataTransfer: vscode.DataTransfer, _token: vscode.CancellationToken): Promise<void> {
		const transferItem = dataTransfer.get(TREE_MIME_TYPE);
		if (!transferItem) {
			return;
		}

		const draggedNodes: TreeNode[] = transferItem.value;
		if (!draggedNodes || draggedNodes.length === 0) {
			return;
		}

		// Dropping onto a folder targets the changelist (or Unassigned) that contains it
		if (target?.type === 'folder') {
			target = target.container;
		}

		// Determine target changelist name
		let targetChangelist: string | undefined;
		if (target) {
			if (target.type === 'changelist') {
				targetChangelist = target.name;
			} else if (target.type === 'changelistFile') {
				targetChangelist = target.changelistName;
			}
		}

		// Dropping onto unassigned section or stashed items: remove from changelist
		if (!targetChangelist) {
			if (target?.type === 'unassignedSection' || target?.type === 'unassignedFile') {
				const filePaths = draggedNodes
					.filter((n): n is Extract<TreeNode, { type: 'changelistFile' }> => n.type === 'changelistFile')
					.map(n => n.filePath);
				if (filePaths.length > 0) {
					for (const filePath of filePaths) {
						const clName = this.changelistStore.findChangelist(filePath);
						if (clName) {
							this.changelistStore.removeFiles(clName, [filePath]);
						}
					}
					this.changelistStore.save();
					await this.refresh();
				}
			}
			return;
		}

		// Collect file paths from dragged nodes
		const filePaths = draggedNodes
			.filter((n): n is Extract<TreeNode, { type: 'changelistFile' | 'unassignedFile' }> =>
				n.type === 'changelistFile' || n.type === 'unassignedFile'
			)
			.map(n => n.filePath);

		if (filePaths.length === 0) {
			return;
		}

		try {
			// Git is asked first, so that the files are loaded right before they are changed
			const facts = await readRepoFacts(this.gitRoot);
			// Reloaded: the cached copy may predate a change by git-cl
			this.changelistStore.load();
			this.stashStore.load();
			// Like `git cl add`: refused paths (a submodule, a directory) are reported, the others still added.
			// Entries already in a changelist are only moved.
			const { files, refused } = pathsToAdd(facts, filePaths, this.changelistStore.getAll(), true);
			if (files.length > 0) {
				this.changelistStore.addFiles(targetChangelist, files, this.stashStore);
				this.changelistStore.save();
			}
			if (refused.length > 0) {
				const { summary, log } = describeRefusals(refused);
				log.forEach(line => this.outputChannel?.appendLine(line));
				vscode.window.showWarningMessage(summary);
			}
		} catch (e: unknown) {
			const msg = e instanceof Error ? e.message : String(e);
			vscode.window.showErrorMessage(`git-cl: ${msg}`);
			return;
		}

		await this.refresh();
	}

	private createFileCommand(filePath: string, uri: vscode.Uri): vscode.Command {
		const status = this.cachedGitStatus.get(filePath) ?? '  ';
		const isDeleted = status[1] === 'D' || (status[0] === 'D' && status[1] === ' ');
		const isUntracked = status === '??';
		const isMissing = !isDeleted && !fs.existsSync(uri.fsPath);

		if (isUntracked || isMissing) {
			return { title: 'Open File', command: 'vscode.open', arguments: [uri] };
		}

		return {
			title: 'Open Diff',
			command: 'vscode.diff',
			arguments: [
				vscode.Uri.from({ scheme: HEAD_SCHEME, path: `/${filePath}` }),
				uri,
				`${path.basename(filePath)} (Working Tree)`,
			],
		};
	}

	private applyFileDecorations(item: vscode.TreeItem, filePath: string, uri: vscode.Uri): void {
		const status = this.cachedGitStatus.get(filePath) ?? '  ';
		const isDeleted = status[1] === 'D' || (status[0] === 'D' && status[1] === ' ');
		const isMissing = !isDeleted && !fs.existsSync(uri.fsPath);

		if (isMissing) {
			item.tooltip = `${filePath} [missing from disk]`;
			item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
		} else {
			item.tooltip = `${filePath} [${status.trim() || 'clean'}]`;
		}
	}

	getChangelistStore(): ChangelistStore {
		return this.changelistStore;
	}

	getStashStore(): StashStore {
		return this.stashStore;
	}

	getGitRoot(): string {
		return this.gitRoot;
	}

	dispose(): void {
		if (this.refreshTimeout) {
			clearTimeout(this.refreshTimeout);
		}
		for (const d of this.disposables) {
			d.dispose();
		}
	}
}
