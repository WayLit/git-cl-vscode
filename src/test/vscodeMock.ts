/**
 * Stand-in for the `vscode` module, so that tests can run the extension's
 * real command handlers under Node. Commands are recorded for the test to
 * call; dialogs answer as `answers` says and log what they showed.
 */

/** Registered command handlers, by command id. */
export const handlers: Record<string, (...args: unknown[]) => unknown> = {};

/** Messages, prompts and pickers shown, in order: "error: ...", "input: ...". */
export const log: string[] = [];

/** Content providers registered, by URI scheme. */
export const contentProviders: Record<string, { provideTextDocumentContent(uri: MockUri): string | Promise<string> }> = {};

/** Editor commands run (vscode.open, vscode.diff), with their arguments. */
export const opened: { command: string; args: unknown[] }[] = [];

/** How dialogs answer. Reset with `resetAnswers` before every command. */
export const answers: {
	/** Button to press in a warning dialog; undefined dismisses it. */
	warning: string | undefined;
	/** Values for successive input boxes; when empty, the box's default value. */
	inputs: (string | undefined)[];
	/** Labels to pick in a QuickPick (the first for a single choice). */
	picks: string[];
	/** Path chosen in an open dialog; undefined cancels it. */
	openPath: string | undefined;
	/** Run while an input box is open, as another program might meanwhile. */
	whileInput?: () => void;
} = { warning: undefined, inputs: [], picks: [], openPath: undefined };

export function resetAnswers(): void {
	Object.assign(answers, { warning: undefined, inputs: [], picks: [], openPath: undefined, whileInput: undefined });
	log.length = 0;
	opened.length = 0;
}

/** The workspace folder the extension activates in. */
export const workspaceState: { root: string } = { root: '' };

const disposable = { dispose(): void { /* nothing to release */ } };
const noEvent = () => disposable;

export class EventEmitter<T> {
	event = noEvent;
	fire(_value?: T): void { /* nobody listens */ }
	dispose(): void { /* nothing to release */ }
}

export class TreeItem {
	constructor(public label: unknown, public collapsibleState?: number) {}
}

export class ThemeIcon {
	static readonly Folder = new ThemeIcon('folder');
	static readonly File = new ThemeIcon('file');
	constructor(public id: string, public color?: unknown) {}
}

export class ThemeColor {
	constructor(public id: string) {}
}

export class DataTransferItem {
	constructor(public value: unknown) {}
}

export class RelativePattern {
	constructor(public base: unknown, public pattern: string) {}
}

export interface MockUri { scheme: string; fsPath: string; path: string; toString(): string }

function uri(scheme: string, p: string): MockUri {
	return { scheme, fsPath: p, path: p, toString: () => `${scheme}:${p}` };
}

export const Uri = {
	file: (p: string): MockUri => uri('file', p),
	from: (parts: { scheme: string; path: string }): MockUri => uri(parts.scheme, parts.path),
};

export const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 };

interface QuickPickItemLike { label: string }

export const window = {
	createOutputChannel: () => ({ appendLine(): void { /* ignored */ }, append(): void { /* ignored */ }, show(): void { /* ignored */ }, clear(): void { /* ignored */ }, dispose(): void { /* ignored */ } }),
	createTreeView: () => ({ ...disposable }),
	showInformationMessage: async (message: string): Promise<undefined> => { log.push(`info: ${message}`); return undefined; },
	showErrorMessage: async (message: string): Promise<undefined> => { log.push(`error: ${message}`); return undefined; },
	showWarningMessage: async (message: string, ...rest: unknown[]): Promise<string | undefined> => {
		log.push(`warning: ${message}`);
		const buttons = rest.filter((r): r is string => typeof r === 'string');
		return answers.warning !== undefined && buttons.includes(answers.warning) ? answers.warning : undefined;
	},
	showInputBox: async (options?: { prompt?: string; value?: string; validateInput?: (v: string) => unknown }): Promise<string | undefined> => {
		log.push(`input: ${options?.prompt ?? ''}`);
		answers.whileInput?.();
		const value = answers.inputs.length > 0 ? answers.inputs.shift() : options?.value ?? '';
		if (value !== undefined && options?.validateInput && await options.validateInput(value)) {
			return undefined; // a real input box does not accept a value its validation rejects
		}
		return value;
	},
	showQuickPick: async <T extends QuickPickItemLike>(items: readonly T[], options?: { placeHolder?: string; canPickMany?: boolean }): Promise<T | T[] | undefined> => {
		log.push(`pick: ${options?.placeHolder ?? ''}`);
		if (options?.canPickMany) {
			return items.filter(item => answers.picks.includes(item.label));
		}
		return items.find(item => item.label === answers.picks[0]);
	},
	showOpenDialog: async (options?: { title?: string }): Promise<MockUri[] | undefined> => {
		log.push(`open: ${options?.title ?? ''}`);
		return answers.openPath === undefined ? undefined : [Uri.file(answers.openPath)];
	},
};

export const commands = {
	registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
		handlers[id] = handler;
		return disposable;
	},
	executeCommand: async (command: string, ...args: unknown[]): Promise<undefined> => {
		if (command !== 'setContext') {
			opened.push({ command, args });
		}
		return undefined;
	},
};

export const workspace = {
	get workspaceFolders() {
		return [{ uri: Uri.file(workspaceState.root), name: 'repo', index: 0 }];
	},
	createFileSystemWatcher: () => ({ ...disposable, onDidChange: noEvent, onDidCreate: noEvent, onDidDelete: noEvent }),
	registerTextDocumentContentProvider: (scheme: string, provider: { provideTextDocumentContent(uri: MockUri): string | Promise<string> }) => {
		contentProviders[scheme] = provider;
		return disposable;
	},
	onDidSaveTextDocument: noEvent,
};
