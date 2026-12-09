import simpleGit, { SimpleGit, StatusResult } from 'simple-git';
import * as vscode from 'vscode';
import type {
    ConflictChange,
    ConflictFileContent,
    ConflictResolutionSnapshot,
    ConflictSideContent,
    DiffLineStats,
    FileStatus,
    CommitFile,
    GitStatusCode,
    GitHunk,
} from '@shared/messages';
import { hasConflictMarkerBlocks } from '@shared/conflictMarkers';
import { logger } from '../utils/logger';
import { i18n } from '../utils/i18n';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { parseDiffToFileHunks, parseDiffToHunks } from '../utils/diffParser';
import { GitLogService } from './GitLogService';
import { GitBranchRemoteService } from './GitBranchRemoteService';
import { mapNewLineToOldLine, parseDiffHunkRanges } from './blame/blameLineMapping';
import { parseBlamePorcelain, type FileBlame } from './blame/blameParser';
import type { ChangelistStateService, ChangelistStateSnapshot, CommitPlan } from './ChangelistStateService';
import type { ReviewedStateService } from './ReviewedStateService';

interface ExtensionGitStateSnapshot {
    changelists?: ChangelistStateSnapshot;
}

interface ConflictStageEntry {
    mode: string;
    objectId: string;
}

interface WorktreeFileSnapshot {
    content: Buffer;
    fingerprint: string;
    kind: 'file' | 'missing' | 'symlink' | 'other';
}

export interface LocalChangePreview {
    trackedCount: number;
    untrackedCount: number;
    sampleFiles: string[];
}

const SIMPLE_GIT_UNSAFE_ENV_KEYS = new Set([
    'editor',
    'git_askpass',
    'git_config',
    'git_config_count',
    'git_config_global',
    'git_config_system',
    'git_editor',
    'git_exec_path',
    'git_external_diff',
    'git_pager',
    'git_proxy_command',
    'git_sequence_editor',
    'git_ssh',
    'git_ssh_command',
    'git_template_dir',
    'pager',
    'prefix',
    'ssh_askpass',
]);
const SIMPLE_GIT_MAX_CONCURRENT_PROCESSES = 1;

function createQueuedSimpleGit(baseDir: string): SimpleGit {
    return simpleGit({
        baseDir,
        maxConcurrentProcesses: SIMPLE_GIT_MAX_CONCURRENT_PROCESSES,
    });
}

function normalizeExistingPath(filePath: string): string {
    try {
        return path.normalize(fs.realpathSync(filePath));
    } catch {
        return path.normalize(filePath);
    }
}

function formatGitError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/\s+/g, ' ').trim() || 'Unknown git error';
}

function createWorktreeFingerprint(kind: WorktreeFileSnapshot['kind'], content: Buffer, executable = false): string {
    return createHash('sha256')
        .update(kind)
        .update('\0')
        .update(executable ? 'executable' : 'non-executable')
        .update('\0')
        .update(content)
        .digest('hex');
}

function countContentLines(content: string): number {
    if (!content) {
        return 0;
    }
    const lines = content.split(/\r\n|\r|\n/);
    return lines.length - (/(?:\r\n|\r|\n)$/.test(content) ? 1 : 0);
}

function getDiffRangeStart(start: number, lineCount: number): number {
    return lineCount === 0 ? start : Math.max(0, start - 1);
}

function readWorktreeFileSnapshot(filePath: string): WorktreeFileSnapshot {
    let stat: fs.Stats;
    try {
        stat = fs.lstatSync(filePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            const content = Buffer.alloc(0);
            return {
                content,
                fingerprint: createWorktreeFingerprint('missing', content),
                kind: 'missing',
            };
        }
        throw error;
    }

    if (stat.isSymbolicLink()) {
        const content = Buffer.from(fs.readlinkSync(filePath));
        return {
            content,
            fingerprint: createWorktreeFingerprint('symlink', content),
            kind: 'symlink',
        };
    }

    if (stat.isFile()) {
        const content = fs.readFileSync(filePath);
        return {
            content,
            fingerprint: createWorktreeFingerprint('file', content, (stat.mode & 0o111) !== 0),
            kind: 'file',
        };
    }

    const content = Buffer.from(`${stat.mode}:${stat.size}:${stat.mtimeMs}`);
    return {
        content: Buffer.alloc(0),
        fingerprint: createWorktreeFingerprint('other', content),
        kind: 'other',
    };
}

function isRegularConflictMode(mode: string): boolean {
    return mode === '100644' || mode === '100755';
}

function isBinaryConflictContent(content: Buffer): boolean {
    return content.includes(0) || !isUtf8(content);
}

function toLiteralGitPathspec(repoPath: string): string {
    return `:(literal)${repoPath}`;
}

function resolveSafeConflictWorktreePath(workspaceRoot: string, filePath: string): string {
    const rootPath = path.resolve(workspaceRoot);
    const absolutePath = path.resolve(rootPath, filePath);
    const relativePath = path.relative(rootPath, absolutePath);
    if (
        !relativePath ||
        relativePath === '..' ||
        relativePath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePath)
    ) {
        throw new Error(i18n.t('extension.unsupportedConflictFile'));
    }

    let currentPath = rootPath;
    for (const segment of relativePath.split(path.sep).slice(0, -1)) {
        currentPath = path.join(currentPath, segment);
        try {
            const stat = fs.lstatSync(currentPath);
            if (stat.isSymbolicLink() || !stat.isDirectory()) {
                throw new Error(i18n.t('extension.unsupportedConflictFile'));
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                break;
            }
            throw error;
        }
    }

    return absolutePath;
}

export class GitService implements vscode.Disposable {
    private git: SimpleGit;
    private _workspaceRoot: string;
    private _gitRoot: string;
    private indexPath?: { gitRoot: string; path: string };
    private _changelistStateService?: ChangelistStateService;
    private _reviewedStateService?: ReviewedStateService;
    private _onDidChange = new vscode.EventEmitter<'local' | 'remote'>();
    private _onWillRunGitMutation = new vscode.EventEmitter<void>();
    private gitMutationQueue: Promise<void> = Promise.resolve();
    private readonly gitMutationContext = new AsyncLocalStorage<boolean>();
    private viewStatusCache?: { files: FileStatus[]; loadedAt: number };
    private viewStatusInFlight?: Promise<FileStatus[]>;
    private viewStatusGeneration = 0;
    private viewStatusFingerprint?: string;
    private viewBranchFingerprint?: string;
    private latestStatusIdentity = '';
    public readonly log: GitLogService;
    public readonly branchRemote: GitBranchRemoteService;

    /**
     * Fired after this service completes a local or remote Git operation. Repository watchers handle external changes.
     */
    public readonly onDidChange = this._onDidChange.event;
    public readonly onWillRunGitMutation = this._onWillRunGitMutation.event;

    public get changelistStateService(): ChangelistStateService | undefined {
        return this._changelistStateService;
    }

    public get reviewedStateService(): ReviewedStateService | undefined {
        return this._reviewedStateService;
    }

    constructor(
        workspaceRoot: string,
        gitRoot: string,
        git: SimpleGit,
        changelistStateService?: ChangelistStateService,
        reviewedStateService?: ReviewedStateService
    ) {
        this._workspaceRoot = normalizeExistingPath(workspaceRoot);
        this._gitRoot = normalizeExistingPath(gitRoot);
        this.git = git;
        this._changelistStateService = changelistStateService;
        this._reviewedStateService = reviewedStateService;
        this.log = new GitLogService(this.git, {
            toRepoPath: (filePath) => this.toRepoPath(filePath),
            toWorkspacePath: (repoPath) => this.toWorkspacePath(repoPath),
            getWorkspaceRoot: () => this.getWorkspaceRoot(),
        });
        this.branchRemote = new GitBranchRemoteService({
            git: this.git,
            gitRoot: this._gitRoot,
            notifyChanged: (kind) => this.fireChange(kind),
            withTemporaryStash: (operationName, operation) => this.withTemporaryStash(operationName, operation),
            createEditorGit: (envOverrides) => this.createEditorGit(envOverrides),
            runMutation: (operation) => this.runGitMutation(operation),
            getCommitFiles: (hash) => this.log.getCommitFiles(hash),
        });
    }

    public static async create(
        workspaceRoot: string,
        changelistStateService?: ChangelistStateService,
        reviewedStateService?: ReviewedStateService
    ): Promise<GitService> {
        const tempGit = createQueuedSimpleGit(workspaceRoot);
        let gitRoot = workspaceRoot;
        let finalGit = tempGit;

        try {
            const root = await tempGit.revparse(['--show-toplevel']);
            if (root && root.trim()) {
                gitRoot = path.normalize(root.trim());
                // If git root is different, re-init simple-git to run from git root
                if (gitRoot !== workspaceRoot) {
                    finalGit = createQueuedSimpleGit(gitRoot);
                }
            }
        } catch (e) {
            console.error('Failed to resolve git root, assuming workspace root:', e);
        }

        return new GitService(workspaceRoot, gitRoot, finalGit, changelistStateService, reviewedStateService);
    }

    public toRepoPath(filePath: string): string {
        if (this._gitRoot === this._workspaceRoot) {
            return filePath;
        }
        return path
            .relative(this._gitRoot, path.join(this._workspaceRoot, filePath))
            .replaceAll(path.sep, path.posix.sep);
    }

    public toWorkspacePath(repoPath: string): string | null {
        if (this._gitRoot === this._workspaceRoot) {
            return repoPath;
        }
        const absPath = path.join(this._gitRoot, repoPath);
        const rel = path.relative(this._workspaceRoot, absPath);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            return null;
        }
        return rel.replaceAll(path.sep, path.posix.sep);
    }

    /**
     * Notify listeners that Git state has changed.
     */
    private fireChange(kind: 'local' | 'remote' = 'local') {
        this.log.invalidateGraphCache();
        if (kind === 'local') {
            this.invalidateStatusCache();
        }
        this._onDidChange.fire(kind);
    }

    public invalidateStatusCache(): void {
        this.viewStatusGeneration += 1;
        this.viewStatusCache = undefined;
    }

    private cloneStatus(files: FileStatus[]): FileStatus[] {
        return files.map((file) => ({
            ...file,
            hunks: file.hunks?.map((hunk) => ({ ...hunk })),
            lineStats: file.lineStats ? { ...file.lineStats } : undefined,
        }));
    }

    private applyCurrentDiagnostics(files: FileStatus[]): FileStatus[] {
        return files.map((file) => {
            const uri = vscode.Uri.file(path.join(this._workspaceRoot, file.path));
            const error = vscode.languages
                .getDiagnostics(uri)
                .some((diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Error);
            return error === Boolean(file.error) ? file : { ...file, error };
        });
    }

    private createStatusFingerprint(files: FileStatus[]): string {
        return JSON.stringify({
            files: files.map((file) => ({
                path: file.path,
                status: file.status,
                staged: file.staged,
                resolvedCandidate: file.resolvedCandidate,
                lineStats: file.lineStats,
                hunks: file.hunks?.map((hunk) => hunk.id),
            })),
        });
    }

    public async runGitMutation<T>(operation: () => Promise<T>): Promise<T> {
        if (this.gitMutationContext.getStore()) {
            return operation();
        }

        this._onWillRunGitMutation.fire();
        const run = this.gitMutationQueue.then(
            () => this.gitMutationContext.run(true, operation),
            () => this.gitMutationContext.run(true, operation)
        );
        this.gitMutationQueue = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    private getWorkspacePathspecArgs(): string[] {
        if (this._gitRoot === this._workspaceRoot) {
            return [];
        }

        return ['--', path.relative(this._gitRoot, this._workspaceRoot)];
    }

    private async parseWorkspaceDiff(args: string[], idPrefix: string): Promise<Map<string, GitHunk[]>> {
        const diffText = await this.git.diff(args);
        if (!diffText) {
            return new Map();
        }

        return parseDiffToFileHunks(diffText, (repoPath) => this.toWorkspacePath(repoPath), { idPrefix });
    }

    // Status snapshots stay content-free for untracked files. Only editor operations
    // request their whole-file hunk, with a hard byte limit even if the file grows.
    public async getFileStatusWithHunks(filePath: string, status?: FileStatus[]): Promise<FileStatus[]> {
        const files = (status ?? (await this.getStatus())).filter((file) => file.path === filePath);
        if (!files.some((file) => file.status === '?')) {
            return files;
        }

        const maxBytes = 1024 * 1024;
        let hunks: GitHunk[] | undefined;
        try {
            const handle = await fs.promises.open(path.join(this._workspaceRoot, filePath), 'r');
            try {
                const stat = await handle.stat();
                if (!stat.isFile() || stat.size > maxBytes) {
                    return files;
                }
                const buffer = Buffer.alloc(maxBytes + 1);
                let length = 0;
                while (length < buffer.length) {
                    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
                    if (bytesRead === 0) break;
                    length += bytesRead;
                }
                if (length === 0 || length > maxBytes || buffer.subarray(0, length).includes(0)) {
                    return files;
                }
                const content = buffer.subarray(0, length).toString('utf8');
                const repoPath = this.toRepoPath(filePath);
                const diff = [
                    `diff --git a/${repoPath} b/${repoPath}`,
                    'new file mode 100644',
                    'index 0000000..1111111',
                    '--- /dev/null',
                    `+++ b/${repoPath}`,
                    `@@ -0,0 +1,${content.split('\n').length} @@`,
                    `+${content.replace(/\n/g, '\n+')}`,
                ].join('\n');
                hunks = parseDiffToFileHunks(diff, (repoPath) => this.toWorkspacePath(repoPath), {
                    idPrefix: 'head',
                }).get(filePath);
            } finally {
                await handle.close();
            }
        } catch (error) {
            logger.debug('Failed to read untracked file hunks', { path: filePath, error: `${error}` });
        }
        return files.map((file) => (file.status === '?' ? { ...file, hunks } : file));
    }

    private async hasLocalChanges(): Promise<boolean> {
        const status = await this.git.status();
        return status.files.length > 0;
    }

    private async withTemporaryStash(operationName: string, operation: () => Promise<void>): Promise<void> {
        const shouldStash = await this.hasLocalChanges();
        const stashMessage = `Intelli Git ${operationName}: ${new Date().toISOString()}`;

        if (!shouldStash) {
            await operation();
            this.fireChange();
            return;
        }

        const extensionStateSnapshot = this.createExtensionGitStateSnapshot();
        await this.git.stash(['push', '-u', '-m', stashMessage]);

        try {
            await operation();
        } catch (operationError) {
            const gitState = await this.describeCurrentGitState();
            await this.restoreExtensionGitStateSnapshot(extensionStateSnapshot);
            this.fireChange();
            throw new Error(
                `${operationName} failed after local changes were saved to the temporary stash "${stashMessage}". Current Git state: ${gitState}. Resolve the Git state, then restore the stash from the stash list. Git error: ${formatGitError(operationError)}`,
                { cause: operationError }
            );
        }

        try {
            await this.git.stash(['pop', '--index']);
        } catch (restoreError) {
            const gitState = await this.describeCurrentGitState();
            await this.restoreExtensionGitStateSnapshot(extensionStateSnapshot);
            this.fireChange();
            throw new Error(
                `${operationName} completed, but restoring local changes caused conflicts. The temporary stash "${stashMessage}" was kept for recovery. Current Git state: ${gitState}. Resolve conflicts, then restore or drop the stash from the stash list. Git error: ${formatGitError(restoreError)}`,
                { cause: restoreError }
            );
        }

        await this.restoreExtensionGitStateSnapshot(extensionStateSnapshot, true);
        this.fireChange();
    }

    private async describeCurrentGitState(): Promise<string> {
        try {
            const status = await this.git.status();
            const branchName = status.current || 'detached HEAD';
            const parts = [`branch ${branchName}`];

            if (status.conflicted.length > 0) {
                parts.push(`${status.conflicted.length} conflicted`);
            }

            if (status.staged.length > 0) {
                parts.push(`${status.staged.length} staged`);
            }

            const unstagedCount = status.files.filter((file) => file.index !== '?' && file.working_dir !== ' ').length;
            if (unstagedCount > 0) {
                parts.push(`${unstagedCount} unstaged`);
            }

            if (status.not_added.length > 0) {
                parts.push(`${status.not_added.length} untracked`);
            }

            if (parts.length === 1 && status.files.length === 0) {
                parts.push('clean');
            }

            return parts.join(', ');
        } catch (stateError) {
            return `unavailable (${formatGitError(stateError)})`;
        }
    }

    private createExtensionGitStateSnapshot(): ExtensionGitStateSnapshot {
        return {
            changelists: this._changelistStateService?.createSnapshot(),
        };
    }

    private async restoreExtensionGitStateSnapshot(
        snapshot: ExtensionGitStateSnapshot,
        reconcile: boolean = false
    ): Promise<void> {
        if (snapshot.changelists) {
            await this._changelistStateService?.restoreSnapshot(snapshot.changelists);
        }

        if (reconcile && this._changelistStateService) {
            const status = await this.getStatus();
            this._changelistStateService.syncWithStatus(status);
        }
    }

    private async withTemporaryIndex<T>(operation: (git: SimpleGit) => Promise<T>): Promise<T> {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intelli-git-index-'));
        const indexPath = path.join(tempDir, 'index');
        const tempGit = createQueuedSimpleGit(this._gitRoot).env(
            this.createGitEnv({
                GIT_INDEX_FILE: indexPath,
            })
        );

        try {
            await tempGit.raw(['read-tree', 'HEAD']);
            return await operation(tempGit);
        } finally {
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            } catch {
                // Ignore cleanup errors for temporary index files.
            }
        }
    }

    private createGitEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
        const env: NodeJS.ProcessEnv = {};

        for (const [key, value] of Object.entries(process.env)) {
            if (!SIMPLE_GIT_UNSAFE_ENV_KEYS.has(key.toLowerCase())) {
                env[key] = value;
            }
        }

        return {
            ...env,
            ...overrides,
        };
    }

    private createEditorGit(envOverrides: NodeJS.ProcessEnv): SimpleGit {
        return simpleGit({
            baseDir: this._gitRoot,
            maxConcurrentProcesses: SIMPLE_GIT_MAX_CONCURRENT_PROCESSES,
            unsafe: {
                allowUnsafeEditor: true,
            },
        }).env(this.createGitEnv(envOverrides));
    }

    private async stageFilesInGit(git: SimpleGit, filePaths: string[], status: FileStatus[]): Promise<void> {
        if (!filePaths || filePaths.length === 0) {
            return;
        }

        const statusMap = new Map<string, FileStatus[]>();
        for (const file of status) {
            const entries = statusMap.get(file.path) || [];
            entries.push(file);
            statusMap.set(file.path, entries);
        }
        const filesToCopyFromIndex: string[] = [];
        const filesToDirectAdd: string[] = [];
        const filesToRemove: string[] = [];

        for (const filePath of filePaths) {
            const entries = statusMap.get(filePath) || [];
            const repoPath = this.toRepoPath(filePath);

            if (entries.some((entry) => entry.status === 'C' || entry.status === 'U')) {
                throw new Error(`Resolve conflicts before committing ${filePath}`);
            }

            const stagedEntry = entries.find((entry) => entry.staged && entry.status !== 'D' && entry.status !== '?');
            const worktreeEntry = entries.find((entry) => !entry.staged);

            // Committing a rename also removes the old path, which the HEAD-based index still has.
            for (const entry of entries) {
                if (entry.originalPath) {
                    filesToRemove.push(this.toRepoPath(entry.originalPath));
                }
            }

            if (stagedEntry) {
                filesToCopyFromIndex.push(repoPath);
            }

            if (worktreeEntry?.status === 'D' || (!worktreeEntry && entries.some((entry) => entry.status === 'D'))) {
                filesToRemove.push(repoPath);
            } else if (!stagedEntry || worktreeEntry) {
                filesToDirectAdd.push(repoPath);
            }
        }

        for (const repoPath of filesToCopyFromIndex) {
            const indexEntry = await this.git.raw(['ls-files', '-s', '--', repoPath]);
            const match = indexEntry.match(/^(\d+)\s+([0-9a-f]+)\s+\d+\t(.+)$/m);
            if (match) {
                await git.raw(['update-index', '--add', '--cacheinfo', `${match[1]},${match[2]},${repoPath}`]);
            }
        }

        if (filesToRemove.length > 0) {
            // --force-remove also drops a rename source that was re-created in the worktree.
            await git.raw(['update-index', '--force-remove', '--', ...filesToRemove]);
        }

        if (filesToDirectAdd.length > 0) {
            await git.add(filesToDirectAdd);
        }
    }

    public dispose() {
        this._onDidChange.dispose();
        this._onWillRunGitMutation.dispose();
    }

    public getWorkspaceRoot(): string {
        return this._workspaceRoot;
    }

    public getGitRoot(): string {
        return this._gitRoot;
    }

    public async getLocalChangePreview(sampleLimit: number = 5): Promise<LocalChangePreview> {
        const status = await this.getStatus();
        const trackedFiles = new Map<string, FileStatus>();
        for (const file of status) {
            if (file.status !== '?' && !trackedFiles.has(file.path)) {
                trackedFiles.set(file.path, file);
            }
        }
        const untrackedFiles = status.filter((file) => file.status === '?');

        return {
            trackedCount: trackedFiles.size,
            untrackedCount: untrackedFiles.length,
            sampleFiles: Array.from(trackedFiles.values())
                .slice(0, sampleLimit)
                .map((file) => file.displayPath || file.path),
        };
    }

    public getBlameCommitForLine = async (filePath: string, line: number): Promise<string | null> => {
        const repoPath = this.toRepoPath(filePath);
        const output = await this.git.raw(['blame', '--porcelain', '-L', `${line},${line}`, '--', repoPath]);
        const firstLine = output.split(/\r?\n/, 1)[0]?.trim();
        const hash = firstLine?.split(/\s+/)[0];
        if (!hash || /^0+$/.test(hash)) {
            return null;
        }
        return hash;
    };

    /**
     * Blames a whole file. When `contents` is given it is piped to `git blame --contents -`
     * so line numbers match an unsaved editor buffer. Returns null when the file cannot be blamed
     * (for example untracked files or paths outside the repository).
     */
    public async getFileBlame(
        filePath: string,
        options: {
            contents?: string;
            ignoreWhitespace?: boolean;
            revision?: string;
            pathKind?: 'workspace' | 'repo';
            /** Stops the git process when the result is no longer needed. */
            signal?: AbortSignal;
        } = {}
    ): Promise<FileBlame | null> {
        const repoPath = options.pathKind === 'repo' ? filePath : this.toRepoPath(filePath);
        if (options.revision !== undefined && !/^[0-9a-f]{7,64}$/i.test(options.revision)) {
            return null;
        }
        const args = ['blame', '--porcelain'];
        if (options.ignoreWhitespace) {
            args.push('-w');
        }
        if (fs.existsSync(path.join(this._gitRoot, '.git-blame-ignore-revs'))) {
            args.push('--ignore-revs-file', '.git-blame-ignore-revs');
        }
        if (options.revision !== undefined) {
            args.push(options.revision);
        } else if (options.contents !== undefined) {
            args.push('--contents', '-');
        }
        args.push('--', repoPath);

        try {
            const output = await this.runReadOnlyGit(args, options.contents, options.signal);
            return parseBlamePorcelain(output);
        } catch (error) {
            if (!options.signal?.aborted) {
                logger.debug(`git blame skipped for ${repoPath}: ${formatGitError(error)}`);
            }
            return null;
        }
    }

    /**
     * Reads full commit messages for many commits with a single git call per chunk.
     */
    public async getCommitMessages(hashes: string[]): Promise<Map<string, string>> {
        const messages = new Map<string, string>();
        const unique = Array.from(new Set(hashes.filter((hash) => /^[0-9a-f]{7,64}$/i.test(hash))));
        const chunkSize = 100;
        for (let index = 0; index < unique.length; index += chunkSize) {
            const chunk = unique.slice(index, index + chunkSize);
            try {
                const output = await this.runReadOnlyGit(['show', '-s', '--format=%H%x00%B%x1e', ...chunk, '--']);
                for (const record of output.split('\x1e')) {
                    const separator = record.indexOf('\x00');
                    if (separator < 0) {
                        continue;
                    }
                    const hash = record.substring(0, separator).trim();
                    if (hash) {
                        messages.set(hash, record.substring(separator + 1).trim());
                    }
                }
            } catch (error) {
                logger.debug(`Failed to read commit messages: ${formatGitError(error)}`);
            }
        }
        return messages;
    }

    /**
     * Returns the commit HEAD points to, or null for an unborn branch or a failed lookup.
     */
    public async getHeadCommit(): Promise<string | null> {
        try {
            const output = await this.runReadOnlyGit(['rev-parse', '--verify', '-q', 'HEAD']);
            return output.trim() || null;
        } catch {
            return null;
        }
    }

    /**
     * Returns a cheap fingerprint of the index file (size and timestamps), or null when there is no
     * index. It changes whenever Git rewrites the index, for example after staging.
     */
    public async getIndexSignature(): Promise<string | null> {
        try {
            const gitRoot = this._gitRoot;
            if (this.indexPath?.gitRoot !== gitRoot) {
                const output = await this.runReadOnlyGit(['rev-parse', '--git-path', 'index']);
                this.indexPath = { gitRoot, path: path.resolve(gitRoot, output.trim()) };
            }
            const stat = await fs.promises.stat(this.indexPath.path);
            return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
        } catch {
            return null;
        }
    }

    /**
     * Maps a one-based line of a file in one revision to the matching line of the file in another
     * revision, by walking the zero-context diff between the two. Paths are git-root-relative.
     * Returns the line unchanged when the diff cannot be read.
     */
    public async mapLineBetweenRevisions(
        from: { ref: string; path: string },
        to: { ref: string; path: string },
        line: number
    ): Promise<number> {
        if (![from.ref, to.ref].every((ref) => /^[0-9a-f]{7,64}$/i.test(ref))) {
            return line;
        }
        try {
            const diff = await this.runReadOnlyGit([
                'diff',
                '-U0',
                '--no-color',
                '--no-ext-diff',
                '--no-textconv',
                `${to.ref}:${to.path}`,
                `${from.ref}:${from.path}`,
            ]);
            return mapNewLineToOldLine(parseDiffHunkRanges(diff), line);
        } catch (error) {
            logger.debug(
                `Failed to map line between ${from.ref} and ${to.ref}: ${error instanceof Error ? error.message : String(error)}`
            );
            return line;
        }
    }

    private runReadOnlyGit(args: string[], input?: string, signal?: AbortSignal): Promise<string> {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(new Error('git command aborted'));
                return;
            }
            const child = spawn('git', args, {
                cwd: this._gitRoot,
                env: this.createGitEnv({ GIT_OPTIONAL_LOCKS: '0' }),
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            const onAbort = () => child.kill();
            signal?.addEventListener('abort', onAbort, { once: true });
            const stdout: Buffer[] = [];
            const stderr: Buffer[] = [];
            child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
            child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
            child.on('error', (error) => {
                signal?.removeEventListener('abort', onAbort);
                reject(error);
            });
            child.on('close', (code) => {
                signal?.removeEventListener('abort', onAbort);
                if (signal?.aborted) {
                    reject(new Error('git command aborted'));
                    return;
                }
                if (code === 0) {
                    resolve(Buffer.concat(stdout).toString('utf8'));
                    return;
                }
                reject(new Error(Buffer.concat(stderr).toString('utf8') || `git exited with code ${code}`));
            });
            child.stdin.on('error', () => {
                // The process may exit before consuming stdin; the close handler reports the failure.
            });
            child.stdin.end(input ?? '');
        });
    }

    private isResolvedConflictCandidate(
        stages: Set<number> | undefined,
        resultSnapshot: WorktreeFileSnapshot
    ): boolean {
        if (!stages?.has(2) || !stages.has(3) || resultSnapshot.kind !== 'file') {
            return false;
        }

        if (isBinaryConflictContent(resultSnapshot.content)) {
            return false;
        }

        return !hasConflictMarkerBlocks(resultSnapshot.content.toString('utf8'));
    }

    private async getUnmergedStageNumbers(filePaths: string[]): Promise<Map<string, Set<number>>> {
        if (filePaths.length === 0) {
            return new Map();
        }

        const repoPathspecs = filePaths.map((filePath) => this.toRepoPath(filePath)).map(toLiteralGitPathspec);
        const output = await this.git.raw(['ls-files', '-u', '-z', '--', ...repoPathspecs]);
        const stagesByPath = new Map<string, Set<number>>();

        output.split('\0').forEach((record) => {
            const match = record.match(/^\d+\s+[0-9a-f]+\s+([123])\t([\s\S]+)$/);
            if (!match) {
                return;
            }

            const workspacePath = this.toWorkspacePath(match[2]);
            if (!workspacePath) {
                return;
            }

            const stages = stagesByPath.get(workspacePath) ?? new Set<number>();
            stages.add(Number(match[1]));
            stagesByPath.set(workspacePath, stages);
        });

        return stagesByPath;
    }

    private parseUnmergedStages(output: string): Map<number, ConflictStageEntry> {
        const stages = new Map<number, ConflictStageEntry>();
        output.split('\0').forEach((record) => {
            const match = record.match(/^(\d+)\s+([0-9a-f]+)\s+([123])\t/);
            if (!match) {
                return;
            }

            stages.set(Number(match[3]), {
                mode: match[1],
                objectId: match[2],
            });
        });
        return stages;
    }

    private getConflictStageSignature(stages: Map<number, ConflictStageEntry>): string {
        return [...stages.entries()]
            .sort(([left], [right]) => left - right)
            .map(([stage, entry]) => `${stage}:${entry.mode}:${entry.objectId}`)
            .join('|');
    }

    private async readConflictStages(repoPath: string): Promise<{
        stages: Map<number, ConflictStageEntry>;
        signature: string;
    }> {
        const unmerged = await this.git.raw(['ls-files', '-u', '-z', '--', toLiteralGitPathspec(repoPath)]);
        const stages = this.parseUnmergedStages(unmerged);
        return {
            stages,
            signature: this.getConflictStageSignature(stages),
        };
    }

    private async readConflictSide(stage: ConflictStageEntry | undefined): Promise<{
        content: Buffer;
        side: ConflictSideContent;
    }> {
        if (!stage) {
            return {
                content: Buffer.alloc(0),
                side: { exists: false, content: '' },
            };
        }

        const content = Buffer.from(await this.git.binaryCatFile(['-p', stage.objectId]));
        return {
            content,
            side: {
                exists: true,
                content: content.toString('utf8'),
            },
        };
    }

    private async readConflictChanges(
        filePath: string,
        baseStage: ConflictStageEntry | undefined,
        sideStage: ConflictStageEntry | undefined,
        base: ConflictSideContent,
        side: ConflictSideContent,
        sideName: 'current' | 'incoming'
    ): Promise<ConflictChange[]> {
        if (!baseStage && !sideStage) {
            return [];
        }
        if (!baseStage && sideStage) {
            return [
                {
                    id: `${filePath}:${sideName}:add`,
                    baseStart: 0,
                    baseLineCount: 0,
                    sideStart: 0,
                    sideLineCount: countContentLines(side.content),
                },
            ];
        }
        if (baseStage && !sideStage) {
            return [
                {
                    id: `${filePath}:${sideName}:delete`,
                    baseStart: 0,
                    baseLineCount: countContentLines(base.content),
                    sideStart: 0,
                    sideLineCount: 0,
                },
            ];
        }
        if (baseStage?.objectId === sideStage?.objectId) {
            return [];
        }

        const diff = await this.git.raw([
            'diff',
            '--no-ext-diff',
            '--no-color',
            '--unified=0',
            baseStage!.objectId,
            sideStage!.objectId,
        ]);
        return parseDiffToHunks(diff, filePath, { idPrefix: `conflict-${sideName}` }).map((hunk) => ({
            id: hunk.id,
            baseStart: getDiffRangeStart(hunk.oldStart, hunk.oldLineCount),
            baseLineCount: hunk.oldLineCount,
            sideStart: getDiffRangeStart(hunk.newStart, hunk.newLineCount),
            sideLineCount: hunk.newLineCount,
        }));
    }

    private async assertConflictResolutionSnapshot(
        filePath: string,
        expected: ConflictResolutionSnapshot
    ): Promise<Map<number, ConflictStageEntry>> {
        const repoPath = this.toRepoPath(filePath);
        const currentStages = await this.readConflictStages(repoPath);
        if (!currentStages.signature || currentStages.signature !== expected.stageSignature) {
            throw new Error(i18n.t('extension.conflictStagesChanged'));
        }

        const resultSnapshot = readWorktreeFileSnapshot(resolveSafeConflictWorktreePath(this._workspaceRoot, filePath));
        if (resultSnapshot.fingerprint !== expected.resultFingerprint) {
            throw new Error(i18n.t('extension.conflictResultChanged'));
        }

        return currentStages.stages;
    }

    private async getAbsoluteGitDir(): Promise<string> {
        const gitDir = (await this.git.revparse(['--git-dir'])).trim();
        return path.isAbsolute(gitDir) ? gitDir : path.join(this._gitRoot, gitDir);
    }

    private readGitStateFile(gitDir: string, name: string): string {
        try {
            const filePath = path.join(gitDir, name);
            return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').trim() : '';
        } catch {
            return '';
        }
    }

    private getMergeIncomingLabelFromMessage(message: string): string | undefined {
        const quoted = message.match(/^Merge (?:remote-tracking )?branch ['"]([^'"]+)['"]/i);
        if (quoted?.[1]) {
            return quoted[1];
        }

        const unquoted = message.match(/^Merge (?:remote-tracking )?branch ([^\s]+)(?:\s|$)/i);
        if (unquoted?.[1]) {
            return unquoted[1];
        }

        const pull = message.match(/^Merge branch ['"]([^'"]+)['"] of /i);
        if (pull?.[1]) {
            return pull[1];
        }

        return undefined;
    }

    private async getConflictLabels(): Promise<{ baseLabel: string; currentLabel: string; incomingLabel: string }> {
        let currentLabel = 'ours';
        let incomingLabel = 'theirs';

        try {
            currentLabel = (await this.git.revparse(['--abbrev-ref', 'HEAD'])).trim() || currentLabel;
        } catch {
            // Keep the stable fallback.
        }

        try {
            const gitDir = await this.getAbsoluteGitDir();
            const rebaseDir = ['rebase-merge', 'rebase-apply']
                .map((name) => path.join(gitDir, name))
                .find((candidate) => fs.existsSync(candidate));
            if (rebaseDir) {
                const headName = this.readGitStateFile(rebaseDir, 'head-name');
                const onto = this.readGitStateFile(rebaseDir, 'onto');
                if (headName) {
                    incomingLabel = headName.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\//, '');
                }
                if (onto) {
                    currentLabel =
                        (await this.git.raw(['name-rev', '--name-only', '--exclude=tags/*', onto])).trim() ||
                        currentLabel;
                }
                return { baseLabel: 'base', currentLabel, incomingLabel };
            }

            const mergeMessage = this.readGitStateFile(gitDir, 'MERGE_MSG');
            incomingLabel = this.getMergeIncomingLabelFromMessage(mergeMessage) ?? incomingLabel;

            if (incomingLabel === 'theirs') {
                const mergeHead = this.readGitStateFile(gitDir, 'MERGE_HEAD').split(/\s+/)[0];
                if (mergeHead) {
                    incomingLabel =
                        (await this.git.raw(['name-rev', '--name-only', '--exclude=tags/*', mergeHead])).trim() ||
                        incomingLabel;
                }
            }
        } catch {
            // Keep the stable fallback.
        }

        return {
            baseLabel: 'base',
            currentLabel,
            incomingLabel,
        };
    }

    public async getConflictFileContent(filePath: string): Promise<ConflictFileContent> {
        const repoPath = this.toRepoPath(filePath);
        const { stages, signature } = await this.readConflictStages(repoPath);

        if (stages.size === 0) {
            throw new Error(`No unresolved conflict found for ${filePath}`);
        }

        const absPath = resolveSafeConflictWorktreePath(this._workspaceRoot, filePath);
        const resultSnapshot = readWorktreeFileSnapshot(absPath);
        const result = resultSnapshot.content.toString('utf8');
        const stageNumbers = new Set(stages.keys());
        const labels = await this.getConflictLabels();
        const stageEntries = [...stages.values()];
        const hasUnsupportedMode = stageEntries.some((stage) => !isRegularConflictMode(stage.mode));
        if (hasUnsupportedMode) {
            const kind = stageEntries.every((stage) => stage.mode === '160000') ? 'submodule' : 'unsupported';
            return {
                path: filePath,
                ...labels,
                base: { exists: stages.has(1), content: '', objectId: stages.get(1)?.objectId },
                current: { exists: stages.has(2), content: '', objectId: stages.get(2)?.objectId },
                incoming: { exists: stages.has(3), content: '', objectId: stages.get(3)?.objectId },
                currentChanges: [],
                incomingChanges: [],
                result,
                stageSignature: signature,
                resultFingerprint: resultSnapshot.fingerprint,
                resolvedCandidate: false,
                isBinary: true,
                kind,
            };
        }

        const [baseSide, currentSide, incomingSide] = await Promise.all([
            this.readConflictSide(stages.get(1)),
            this.readConflictSide(stages.get(2)),
            this.readConflictSide(stages.get(3)),
        ]);
        const base = baseSide.side;
        const current = currentSide.side;
        const incoming = incomingSide.side;
        const isBinary =
            (resultSnapshot.kind !== 'file' && resultSnapshot.kind !== 'missing') ||
            isBinaryConflictContent(resultSnapshot.content) ||
            isBinaryConflictContent(baseSide.content) ||
            isBinaryConflictContent(currentSide.content) ||
            isBinaryConflictContent(incomingSide.content);
        const [currentChanges, incomingChanges] = isBinary
            ? [[], []]
            : await Promise.all([
                  this.readConflictChanges(filePath, stages.get(1), stages.get(2), base, current, 'current'),
                  this.readConflictChanges(filePath, stages.get(1), stages.get(3), base, incoming, 'incoming'),
              ]);

        return {
            path: filePath,
            ...labels,
            base,
            current,
            incoming,
            currentChanges,
            incomingChanges,
            result,
            stageSignature: signature,
            resultFingerprint: resultSnapshot.fingerprint,
            resolvedCandidate: this.isResolvedConflictCandidate(stageNumbers, resultSnapshot),
            isBinary,
            kind: isBinary ? 'binary' : 'text',
        };
    }

    private parseNumstatOutput(output: string): Map<string, DiffLineStats> {
        const statsByPath = new Map<string, DiffLineStats>();
        if (!output) {
            return statsByPath;
        }

        for (const entry of output.split('\0')) {
            if (!entry) {
                continue;
            }
            const firstTab = entry.indexOf('\t');
            const secondTab = firstTab === -1 ? -1 : entry.indexOf('\t', firstTab + 1);
            if (firstTab === -1 || secondTab === -1) {
                continue;
            }
            const rawAdditions = entry.slice(0, firstTab);
            const rawDeletions = entry.slice(firstTab + 1, secondTab);
            const repoPath = entry.slice(secondTab + 1);
            if (rawAdditions === '-' || rawDeletions === '-' || !repoPath) {
                continue;
            }

            const additions = Number.parseInt(rawAdditions, 10);
            const deletions = Number.parseInt(rawDeletions, 10);
            if (Number.isNaN(additions) || Number.isNaN(deletions)) {
                continue;
            }

            const wsPath = this.toWorkspacePath(repoPath);
            if (!wsPath) {
                continue;
            }
            statsByPath.set(wsPath, { additions, deletions });
        }

        return statsByPath;
    }

    public getStatus = async (): Promise<FileStatus[]> => this.loadStatus();

    public getStatusForView = async (): Promise<FileStatus[]> => {
        if (this.viewStatusCache) {
            logger.debug('[git-status] view cache hit', {
                ageMs: Date.now() - this.viewStatusCache.loadedAt,
                files: this.viewStatusCache.files.length,
            });
            return this.applyCurrentDiagnostics(this.cloneStatus(this.viewStatusCache.files));
        }

        if (this.viewStatusInFlight) {
            logger.debug('[git-status] joined in-flight view refresh');
            const files = await this.viewStatusInFlight;
            if (!this.viewStatusCache) {
                return this.getStatusForView();
            }
            return this.cloneStatus(files);
        }

        const generation = this.viewStatusGeneration;
        const request = this.loadStatus()
            .then((files) => {
                if (generation === this.viewStatusGeneration) {
                    this.viewStatusCache = {
                        files: this.cloneStatus(files),
                        loadedAt: Date.now(),
                    };
                    this.viewStatusFingerprint = this.createStatusFingerprint(files);
                    this.viewBranchFingerprint = this.latestStatusIdentity;
                }
                return files;
            })
            .finally(() => {
                if (this.viewStatusInFlight === request) {
                    this.viewStatusInFlight = undefined;
                }
            });
        this.viewStatusInFlight = request;
        return this.cloneStatus(await request);
    };

    public refreshStatusCache = async (): Promise<{ commitChanged: boolean; branchChanged: boolean }> => {
        const previousStatusFingerprint = this.viewStatusFingerprint;
        const previousBranchFingerprint = this.viewBranchFingerprint;
        this.invalidateStatusCache();
        const files = await this.getStatusForView();
        // Content edits to untracked or binary files leave the status fingerprint unchanged,
        // but must still clear their reviewed marks in the commit view.
        const reviewedChanged = (await this._reviewedStateService?.prune(files)) ?? false;
        return {
            commitChanged:
                reviewedChanged ||
                previousStatusFingerprint === undefined ||
                previousStatusFingerprint !== this.viewStatusFingerprint,
            branchChanged:
                previousBranchFingerprint === undefined || previousBranchFingerprint !== this.viewBranchFingerprint,
        };
    };

    private loadStatus = async (): Promise<FileStatus[]> => {
        const startedAt = Date.now();
        const workspaceRoot = this.getWorkspaceRoot();
        logger.debug(`Fetching git status at: ${workspaceRoot}`);
        const files: FileStatus[] = [];
        let gitStatusMs = 0;
        let hunkFileCount = 0;

        try {
            const gitStatusStartedAt = Date.now();
            const status: StatusResult = await this.git.status();
            gitStatusMs = Date.now() - gitStatusStartedAt;
            this.latestStatusIdentity = JSON.stringify({
                current: status.current,
                tracking: status.tracking,
                ahead: status.ahead,
                behind: status.behind,
                detached: status.detached,
            });

            status.files.forEach((file) => {
                const wsPath = this.toWorkspacePath(file.path);
                if (!wsPath) return;

                // 1. Conflict check first
                const isConflicted = status.conflicted.includes(file.path);
                if (isConflicted) {
                    files.push({
                        path: wsPath,
                        status: 'C',
                        staged: true,
                    });
                    return;
                }

                // 2. Staged part (Index)
                if (file.index !== ' ' && file.index !== '?') {
                    const originalPath = file.index === 'R' && file.from ? this.toWorkspacePath(file.from) : null;
                    files.push({
                        path: wsPath,
                        status: file.index as GitStatusCode,
                        staged: true,
                        ...(originalPath ? { originalPath } : {}),
                    });
                }

                // 3. Unstaged part (Working Directory)
                if (file.working_dir !== ' ' && file.working_dir !== '?') {
                    const statusCode = (file.working_dir === 'R' ? 'M' : file.working_dir) as GitStatusCode;
                    files.push({
                        path: wsPath,
                        status: statusCode,
                        staged: false,
                    });
                } else if (file.index === '?' && file.working_dir === '?') {
                    // Untracked file
                    files.push({
                        path: wsPath,
                        status: '?',
                        staged: false,
                    });
                }
            });
        } catch (e) {
            logger.error('Error getting status:', e);
        }

        // 4. Resolve change blocks in bulk with one HEAD-relative diff. Each change has exactly one
        // identity whether it is staged or not, which keeps changelist assignments stable across
        // staging. The blocks are attached to the first status entry of each path only.
        const diffStartedAt = Date.now();
        const shouldResolveGitHunks = (file: FileStatus) =>
            file.status === 'M' || file.status === 'A' || file.status === 'D' || file.status === 'R';

        try {
            const headHunks = files.some(shouldResolveGitHunks)
                ? // Rename detection would give change blocks a rename header that reverse-applies to the
                  // old path, so a renamed file is identified by its new path as a whole-file addition.
                  await this.parseWorkspaceDiff(['--no-renames', 'HEAD', ...this.getWorkspacePathspecArgs()], 'head')
                : new Map<string, GitHunk[]>();
            const resolvedPaths = new Set<string>();

            for (const file of files) {
                if (!shouldResolveGitHunks(file) || resolvedPaths.has(file.path)) {
                    continue;
                }

                const hunks = headHunks.get(file.path);
                if (hunks) {
                    file.hunks = hunks;
                    resolvedPaths.add(file.path);
                    hunkFileCount++;
                }
            }
        } catch (e) {
            logger.error('Error parsing git hunks:', e);
        }

        // 4b. Compute per-entry line stats (index vs HEAD for staged entries; worktree vs index
        // for unstaged tracked entries) so staged and unstaged groups stay accurate even with
        // partial staging. Untracked file contents are intentionally not opened during status refresh.
        const hasStagedFiles = files.some((file) => file.staged && file.status !== 'C' && file.status !== 'U');
        const hasUnstagedTrackedFiles = files.some(
            (file) => !file.staged && file.status !== '?' && file.status !== 'C' && file.status !== 'U'
        );
        if (hasStagedFiles || hasUnstagedTrackedFiles) {
            const pathspecArgs = this.getWorkspacePathspecArgs();
            const [stagedStatsByPath, unstagedStatsByPath] = await Promise.all([
                hasStagedFiles
                    ? this.git
                          .diff(['--cached', '--numstat', '-z', '--no-renames', ...pathspecArgs])
                          .then((output) => this.parseNumstatOutput(output))
                          .catch((e) => {
                              logger.error('Error parsing staged diff numstat:', e);
                              return new Map<string, DiffLineStats>();
                          })
                    : Promise.resolve(new Map<string, DiffLineStats>()),
                hasUnstagedTrackedFiles
                    ? this.git
                          .diff(['--numstat', '-z', '--no-renames', ...pathspecArgs])
                          .then((output) => this.parseNumstatOutput(output))
                          .catch((e) => {
                              logger.error('Error parsing unstaged diff numstat:', e);
                              return new Map<string, DiffLineStats>();
                          })
                    : Promise.resolve(new Map<string, DiffLineStats>()),
            ]);

            for (const file of files) {
                if (file.status === 'C' || file.status === 'U' || file.status === '?') {
                    continue;
                }
                const stats = file.staged
                    ? stagedStatsByPath.get(file.path)
                    : unstagedStatsByPath.get(file.path);
                if (stats) {
                    file.lineStats = stats;
                }
            }
        }
        const diffMs = Date.now() - diffStartedAt;

        // Check for diagnostics errors
        const diagnosticsStartedAt = Date.now();
        const conflictFilePaths = files
            .filter((file) => file.status === 'C' || file.status === 'U')
            .map((file) => file.path);
        const unmergedStagesByPath = await this.getUnmergedStageNumbers(conflictFilePaths);
        files.forEach((file) => {
            try {
                if (file.status === 'C' || file.status === 'U') {
                    const resultSnapshot = readWorktreeFileSnapshot(
                        resolveSafeConflictWorktreePath(this._workspaceRoot, file.path)
                    );
                    file.resolvedCandidate = this.isResolvedConflictCandidate(
                        unmergedStagesByPath.get(file.path),
                        resultSnapshot
                    );
                }

                // file.path is workspace relative
                const absPath = path.join(this._workspaceRoot, file.path);
                const uri = vscode.Uri.file(absPath);
                const diagnostics = vscode.languages.getDiagnostics(uri);
                const hasError = diagnostics.some((d) => d.severity === vscode.DiagnosticSeverity.Error);
                if (hasError) {
                    file.error = true;
                }
            } catch {
                // Ignore errors checking diagnostics
            }
        });
        const diagnosticsMs = Date.now() - diagnosticsStartedAt;

        const metrics = {
            elapsedMs: Date.now() - startedAt,
            gitStatusMs,
            diffMs,
            diagnosticsMs,
            files: files.length,
            hunkFiles: hunkFileCount,
        };
        if (metrics.elapsedMs >= 250) {
            logger.info('[git-status] slow load', metrics);
        } else {
            logger.debug('[git-status] loaded', metrics);
        }

        return files.sort((a, b) => a.path.localeCompare(b.path));
    };

    public async stageFile(filePath: string): Promise<void> {
        return this.runGitMutation(async () => {
            await this._stageFilesWithSupport([filePath]);
            this.fireChange();
        });
    }

    public async stageFiles(filePaths: string[]): Promise<void> {
        return this.runGitMutation(async () => {
            if (!filePaths || filePaths.length === 0) {
                return;
            }
            await this._stageFilesWithSupport(filePaths);
            this.fireChange();
        });
    }

    private async _stageFilesWithSupport(filePaths: string[]): Promise<void> {
        if (!filePaths || filePaths.length === 0) {
            return;
        }

        const currentStatus = await this.getStatus();
        const statusMap = new Map(currentStatus.map((f) => [f.path, f]));

        const filesToDirectAdd: string[] = [];
        const filesToUpdate: string[] = [];

        for (const filePath of filePaths) {
            const fileStatus = statusMap.get(filePath);
            if (!fileStatus) {
                filesToDirectAdd.push(this.toRepoPath(filePath));
                continue;
            }

            // A deleted file may already be fully staged in the index.
            // Re-staging that path will fail because it no longer exists in the working tree.
            if (fileStatus.staged && fileStatus.status === 'D') {
                continue;
            }

            if (fileStatus.status === 'D') {
                filesToUpdate.push(this.toRepoPath(filePath));
            } else {
                filesToDirectAdd.push(this.toRepoPath(filePath));
            }
        }

        // Execute direct adds in batch
        if (filesToDirectAdd.length > 0) {
            await this.git.add(filesToDirectAdd);
        }

        if (filesToUpdate.length > 0) {
            await this.git.raw(['add', '-u', '--', ...filesToUpdate]);
        }
    }

    public async unstageFile(filePath: string): Promise<void> {
        return this.runGitMutation(async () => {
            await this.git.reset(['HEAD', '--', this.toRepoPath(filePath)]);
            this.fireChange();
        });
    }

    public async unstageFiles(filePaths: string[]): Promise<void> {
        return this.runGitMutation(async () => {
            if (!filePaths || filePaths.length === 0) {
                return;
            }

            await this.git.reset(['HEAD', '--', ...filePaths.map((filePath) => this.toRepoPath(filePath))]);
            this.fireChange();
        });
    }

    public async resolveConflict(
        filePath: string,
        side: 'ours' | 'theirs',
        expected?: ConflictResolutionSnapshot
    ): Promise<void> {
        return this.runGitMutation(async () => {
            const repoPath = this.toRepoPath(filePath);
            const pathspec = toLiteralGitPathspec(repoPath);
            const stages = expected
                ? await this.assertConflictResolutionSnapshot(filePath, expected)
                : (await this.readConflictStages(repoPath)).stages;
            if (stages.size === 0) {
                throw new Error(`No unresolved conflict found for ${filePath}`);
            }
            if ([...stages.values()].some((stage) => !isRegularConflictMode(stage.mode))) {
                throw new Error(i18n.t('extension.unsupportedConflictFile'));
            }

            const selectedStage = side === 'ours' ? 2 : 3;
            const keepDeleted = !stages.has(selectedStage);
            if (keepDeleted) {
                await this.git.raw(['rm', '--', pathspec]);
                this.fireChange();
                return;
            }

            await this.git.raw(['checkout', `--${side}`, '--', pathspec]);
            await this.git.raw(['add', '--', pathspec]);
            this.fireChange();
        });
    }

    public async saveConflictResolution(
        filePath: string,
        content: string,
        expected: ConflictResolutionSnapshot,
        resultExists = true
    ): Promise<void> {
        return this.runGitMutation(async () => {
            if (hasConflictMarkerBlocks(content)) {
                throw new Error('The final result still contains conflict markers.');
            }
            if (!resultExists && content.length > 0) {
                throw new Error('A deleted merge result cannot contain text.');
            }

            const stages = await this.assertConflictResolutionSnapshot(filePath, expected);
            if ([...stages.values()].some((stage) => !isRegularConflictMode(stage.mode))) {
                throw new Error(i18n.t('extension.unsupportedConflictFile'));
            }

            const absPath = resolveSafeConflictWorktreePath(this._workspaceRoot, filePath);
            const currentResultSnapshot = readWorktreeFileSnapshot(absPath);
            if (currentResultSnapshot.fingerprint !== expected.resultFingerprint) {
                throw new Error(i18n.t('extension.conflictResultChanged'));
            }
            if (currentResultSnapshot.kind !== 'file' && currentResultSnapshot.kind !== 'missing') {
                throw new Error(i18n.t('extension.unsupportedConflictFile'));
            }

            const repoPath = this.toRepoPath(filePath);
            const pathspec = toLiteralGitPathspec(repoPath);
            if (!resultExists) {
                await this.git.raw(['rm', '--', pathspec]);
                this.fireChange();
                return;
            }

            fs.mkdirSync(path.dirname(absPath), { recursive: true });
            fs.writeFileSync(absPath, content, 'utf8');
            await this.git.raw(['add', '--', pathspec]);
            this.fireChange();
        });
    }

    public async stageAll(): Promise<void> {
        return this.runGitMutation(async () => {
            const currentStatus = await this.getStatus();
            const filesToStage = currentStatus.filter((f) => !f.staged).map((f) => f.path);

            if (filesToStage.length > 0) {
                await this._stageFilesWithSupport(filesToStage);
                this.fireChange();
            }
        });
    }

    public async stageTracked(): Promise<void> {
        return this.runGitMutation(async () => {
            const currentStatus = await this.getStatus();
            const filesToStage = currentStatus.filter((f) => !f.staged && f.status !== '?').map((f) => f.path);

            if (filesToStage.length > 0) {
                await this._stageFilesWithSupport(filesToStage);
                this.fireChange();
            }
        });
    }

    public async unstageAll(): Promise<void> {
        return this.runGitMutation(async () => {
            if (this._gitRoot === this._workspaceRoot) {
                await this.git.reset(['HEAD']);
            } else {
                const rel = path.relative(this._gitRoot, this._workspaceRoot);
                await this.git.reset(['HEAD', '--', rel]);
            }
            this.fireChange();
        });
    }

    public async stash(
        message?: string,
        files?: string[],
        includeUntracked: boolean = false,
        stagedOnly: boolean = false
    ): Promise<void> {
        return this.runGitMutation(async () => {
            const args = ['push'];
            if (stagedOnly) {
                args.push('--staged');
            }
            if (includeUntracked) {
                args.push('-u');
            }
            if (message) {
                args.push('-m', message);
            }
            if (files && files.length > 0) {
                args.push('--', ...files.map((f) => this.toRepoPath(f)));
            } else if (this._gitRoot !== this._workspaceRoot) {
                // Scope stash to workspace if possible, or just stash all
                // git stash push pathspec
                const rel = path.relative(this._gitRoot, this._workspaceRoot);
                args.push('--', rel);
            }
            await this.git.stash(args);
            this.fireChange();
        });
    }

    public async rollbackFiles(files: string[]): Promise<void> {
        return this.runGitMutation(async () => {
            if (!files || files.length === 0) {
                return;
            }

            try {
                // We need to know the status of these files to decide how to rollback
                // getStatus returns workspace-relative paths
                const allFiles = await this.getStatus();

                // Group files by action needed
                const toCheckout: string[] = []; // Modified, Deleted
                const toClean: string[] = []; // Untracked
                const toReset: string[] = []; // Added (Staged new files) -> just unstage

                for (const filePath of files) {
                    const fileStatus = allFiles.find((f) => f.path === filePath);
                    if (!fileStatus) continue;

                    if (fileStatus.status === '?') {
                        // Untracked -> Clean (delete)
                        toClean.push(filePath);
                    } else if (fileStatus.status === 'A') {
                        // Added -> Reset (unstage) only, keep as untracked
                        toReset.push(filePath);
                    } else {
                        // Modified (M) or Deleted (D) -> Checkout HEAD
                        toCheckout.push(filePath);
                    }
                }

                // Execute actions using repo paths
                if (toCheckout.length > 0) {
                    await this.git.checkout(['HEAD', '--', ...toCheckout.map((f) => this.toRepoPath(f))]);
                }

                if (toReset.length > 0) {
                    // Just unstage, keep the file as untracked
                    await this.git.reset(['HEAD', '--', ...toReset.map((f) => this.toRepoPath(f))]);
                }

                if (toClean.length > 0) {
                    // Remove untracked files
                    await this.git.clean('f', ['-d', '--', ...toClean.map((f) => this.toRepoPath(f))]);
                }
                this.fireChange();
            } catch (e) {
                console.error('Rollback failed:', e);
                throw e;
            }
        });
    }

    public getStashList = async (): Promise<Array<{ index: number; message: string; branch: string }>> => {
        try {
            const result = await this.git.stashList();
            logger.info('simple-git stashList result:', JSON.stringify(result));
            return result.all.map((item, index) => {
                // Parse branch from message: "On <branch>: <message>" or "WIP on <branch>: ..."
                const match = item.message?.match(/^(?:WIP )?[oO]n ([^:]+):/);
                const branch = match ? match[1] : '';
                const msg = item.message?.replace(/^(?:WIP )?[oO]n [^:]+:\s*/, '') || `stash@{${index}}`;
                return {
                    index,
                    message: msg,
                    branch,
                };
            });
        } catch (e) {
            console.error('getStashList error:', e);
            return [];
        }
    };

    public getStashFiles = async (index: number): Promise<CommitFile[]> => {
        try {
            const result = await this.git.raw(['stash', 'show', '--name-status', `stash@{${index}}`]);
            const files: CommitFile[] = [];
            for (const line of result.split('\n')) {
                if (!line.trim()) continue;
                const parts = line.split('\t');
                if (parts.length >= 2) {
                    const repoPath = parts[1];
                    const wsPath = this.toWorkspacePath(repoPath);
                    files.push({
                        status: parts[0] as GitStatusCode,
                        path: repoPath,
                        displayPath: wsPath || repoPath,
                    });
                }
            }
            return files;
        } catch {
            return [];
        }
    };

    public async getStashFileDiff(index: number, filePath: string): Promise<string> {
        try {
            // Use git diff stash@{n}^1..stash@{n} -- <path> to get the diff of the stash against its parent
            // This avoids "Too many revisions specified" error with git stash show
            return await this.git.raw(['diff', `stash@{${index}}^1..stash@{${index}}`, '--', filePath]);
        } catch (e) {
            console.error('getStashFileDiff error:', e);
            return '';
        }
    }

    public async getFileContentBuffer(ref: string, repoPath: string): Promise<Buffer | null> {
        try {
            return await this.git.showBuffer([`${ref}:${repoPath}`]);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (/does not exist|exists on disk|path .* not in|invalid object name 'HEAD'/.test(message)) {
                return null;
            }
            throw error;
        }
    }

    public async getFileDiff(ref: string, repoPath: string): Promise<string> {
        try {
            // Get the diff of the file in the specific commit (ref^..ref)
            return await this.git.raw(['diff', `${ref}^..${ref}`, '--', repoPath]);
        } catch (e) {
            console.error('getFileDiff error:', e);
            return '';
        }
    }

    public async applyPatch(patch: string, reverse: boolean = false, cached: boolean = false): Promise<void> {
        return this.runGitMutation(async () => {
            await this.applyPatchWithGit(this.git, patch, reverse, cached);
            this.fireChange();
        });
    }

    private async applyPatchWithGit(
        git: SimpleGit,
        patch: string,
        reverse: boolean = false,
        cached: boolean = false
    ): Promise<void> {
        const tempPatchFile = path.join(os.tmpdir(), `intelli-git-patch-${Date.now()}.patch`);
        fs.writeFileSync(tempPatchFile, patch);
        try {
            const args = ['apply', '--3way'];
            if (reverse) {
                args.push('--reverse');
            }
            if (cached) {
                args.push('--cached');
            }
            args.push(tempPatchFile);
            await git.raw(args);
        } finally {
            try {
                fs.unlinkSync(tempPatchFile);
            } catch {
                /* ignore */
            }
        }
    }

    public buildPatchFromHunks(hunks: Array<{ fileHeader: string; content: string }>): string {
        if (!hunks || hunks.length === 0) {
            return '';
        }

        return `${hunks[0].fileHeader}\n${hunks.map((h) => h.content).join('\n')}\n`;
    }

    public async applyStash(index: number): Promise<void> {
        return this.runGitMutation(async () => {
            await this.git.stash(['apply', `stash@{${index}}`]);
            this.fireChange();
        });
    }

    public async popStash(index: number): Promise<void> {
        return this.runGitMutation(async () => {
            await this.git.stash(['pop', `stash@{${index}}`]);
            this.fireChange();
        });
    }
    public async dropStash(index: number): Promise<void> {
        return this.runGitMutation(async () => {
            await this.git.stash(['drop', `stash@{${index}}`]);
            this.fireChange();
        });
    }

    public async popLatestStash(): Promise<void> {
        return this.runGitMutation(async () => {
            await this.git.stash(['pop']);
            this.fireChange();
        });
    }

    public async discardAllChanges(): Promise<void> {
        return this.runGitMutation(async () => {
            await this.git.reset(['--hard']);
            await this.git.clean('f', ['-d']);
            this.fireChange();
        });
    }

    public async commit(message: string, files?: string[]): Promise<void> {
        return this.runGitMutation(async () => {
            if (files && files.length > 0) {
                const currentStatus = await this.getStatus();
                const statusMap = new Map(currentStatus.map((f) => [f.path, f]));
                const filesToCommit = files.filter((f) => statusMap.has(f));

                if (filesToCommit.length === 0) {
                    throw new Error('No valid files to commit');
                }

                await this._stageFilesWithSupport(filesToCommit);
            }
            await this.git.commit(message);
            this.fireChange();
        });
    }

    public async commitChangelistPlan(
        message: string,
        amend: boolean,
        plan: CommitPlan,
        status: FileStatus[]
    ): Promise<void> {
        return this.runGitMutation(async () => {
            if (!plan.files || plan.files.length === 0) {
                throw new Error('No active changelist changes to commit');
            }

            await this.withTemporaryIndex(async (tempGit) => {
                await this.applyCommitPlanToIndex(tempGit, plan, status);

                const args = amend ? ['commit', '--amend'] : ['commit'];
                if (message) {
                    args.push('-m', message);
                } else if (amend) {
                    args.push('--no-edit');
                }

                await tempGit.raw(args);
            });

            const committedPaths = new Set(plan.files);
            for (const file of status) {
                if (file.originalPath && committedPaths.has(file.path)) {
                    committedPaths.add(file.originalPath);
                }
            }
            await this.git.reset([
                '-q',
                'HEAD',
                '--',
                ...Array.from(committedPaths, (filePath) => this.toRepoPath(filePath)),
            ]);
            this.fireChange();
        });
    }

    public async getDiffForChangelistPlan(plan: CommitPlan, status: FileStatus[]): Promise<string> {
        if (!plan.files || plan.files.length === 0) {
            return '';
        }

        return this.withTemporaryIndex(async (tempGit) => {
            await this.applyCommitPlanToIndex(tempGit, plan, status);
            return tempGit.diff(['--cached']);
        });
    }

    private async applyCommitPlanToIndex(git: SimpleGit, plan: CommitPlan, status: FileStatus[]): Promise<void> {
        await this.stageFilesInGit(git, plan.files, status);
        const stagedPlanFiles = new Set(plan.files);

        for (const [filePath, hunkIds] of Object.entries(plan.excludedHunkIdsByPath)) {
            if (hunkIds.length === 0 || !stagedPlanFiles.has(filePath)) {
                continue;
            }

            const hunks = status
                .filter((file) => file.path === filePath)
                .flatMap((file) => file.hunks || [])
                .filter((hunk) => hunkIds.includes(hunk.id));

            if (hunks.length > 0) {
                await this.applyPatchWithGit(git, this.buildPatchFromHunks(hunks), true, true);
            }
        }
    }

    public async commitAmend(message?: string, files?: string[]): Promise<void> {
        return this.runGitMutation(async () => {
            if (files && files.length > 0) {
                const currentStatus = await this.getStatus();
                const statusMap = new Map(currentStatus.map((f) => [f.path, f]));
                const validFiles = files.filter((f) => statusMap.has(f));

                // Only add files that are not yet staged
                const filesToAdd = validFiles.filter((f) => {
                    const status = statusMap.get(f);
                    // Keep staged modified files eligible here, but skip staged deletions
                    // because re-adding a removed path triggers a Git pathspec error.
                    return status && !(status.staged && status.status === 'D');
                });

                if (filesToAdd.length > 0) {
                    const filesToDirectAdd = filesToAdd
                        .filter((f) => statusMap.get(f)?.status !== 'D')
                        .map((f) => this.toRepoPath(f));
                    const filesToUpdate = filesToAdd
                        .filter((f) => statusMap.get(f)?.status === 'D')
                        .map((f) => this.toRepoPath(f));

                    if (filesToDirectAdd.length > 0) {
                        await this.git.add(filesToDirectAdd);
                    }

                    if (filesToUpdate.length > 0) {
                        await this.git.raw(['add', '-u', '--', ...filesToUpdate]);
                    }
                }
            }

            const args: string[] = ['commit', '--amend'];

            if (files && files.length === 0) {
                args.push('--only');
            }

            if (message) {
                args.push('-m', message);
            } else {
                args.push('--no-edit');
            }

            await this.git.raw(args);
            this.fireChange();
        });
    }

    public async getLastCommitMessage(): Promise<string> {
        try {
            return this.getCommitMessage('HEAD');
        } catch {
            return '';
        }
    }

    public async getLastCommitInfo(): Promise<{
        hash: string;
        shortHash: string;
        subject: string;
        message: string;
        files: CommitFile[];
    } | null> {
        try {
            const log = await this.git.log({ maxCount: 1 });
            if (!log.latest) return null;

            const hash = log.latest.hash;
            const files = await this.log.getCommitFiles(hash);
            const message = await this.getCommitMessage(hash);

            return {
                hash,
                shortHash: hash.substring(0, 7),
                subject: message.split('\n')[0],
                message,
                files,
            };
        } catch {
            return null;
        }
    }

    /**
     * Get the commit message for a specific commit.
     */
    public async getCommitMessage(hash: string): Promise<string> {
        try {
            const result = await this.git.raw(['log', '-1', '--format=%B', hash]);
            return result.trim();
        } catch {
            return '';
        }
    }

    /**
     * Reword a commit message.
     * For HEAD: uses --amend
     * For others: uses interactive rebase with automated editor scripts
     */
    public async rewordCommit(hash: string, newMessage: string): Promise<void> {
        return this.runGitMutation(async () => {
            const headHash = await this.git.revparse(['HEAD']);

            // For HEAD commit, use --amend
            if (headHash.trim() === hash) {
                await this.git.raw(['commit', '--amend', '--only', '-m', newMessage]);
                this.fireChange();
                return;
            }

            // For other commits, use interactive rebase
            const shortHash = hash.substring(0, 7);
            const fs = await import('fs');
            const os = await import('os');
            const path = await import('path');

            // Create temp file for the new message
            const tempDir = os.tmpdir();
            const msgFile = path.join(tempDir, `git-reword-msg-${Date.now()}.txt`);
            fs.writeFileSync(msgFile, newMessage);

            try {
                // GIT_SEQUENCE_EDITOR: change 'pick <hash>' to 'reword <hash>'
                // GIT_EDITOR: cat the new message file to replace the commit message
                const rebaseGit = this.createEditorGit({
                    GIT_SEQUENCE_EDITOR: `sed -i '' 's/^pick ${shortHash}/reword ${shortHash}/'`,
                    GIT_EDITOR: `cp "${msgFile}"`,
                });

                await rebaseGit.raw(['rebase', '-i', `${hash}^`, '--autostash']);
                this.fireChange();
            } finally {
                // Clean up temp file
                try {
                    fs.unlinkSync(msgFile);
                } catch {
                    // Ignore cleanup errors
                }
            }
        });
    }

    public async getStagedDiff(): Promise<string> {
        try {
            return await this.git.diff(['--cached']);
        } catch {
            return '';
        }
    }

    public async getStagedDiffForFiles(files: string[]): Promise<string> {
        if (!files || files.length === 0) {
            return '';
        }

        try {
            const repoFiles = files.map((f) => this.toRepoPath(f));
            return await this.git.diff(['--cached', '--', ...repoFiles]);
        } catch {
            return '';
        }
    }

    public async getUnstagedDiffForFiles(files: string[]): Promise<string> {
        if (!files || files.length === 0) {
            return '';
        }

        try {
            const status = await this.getStatus();
            const trackedFiles: string[] = [];
            const untrackedFiles: string[] = [];

            for (const file of files) {
                const fileStatus = status.find((f) => f.path === file);
                if (fileStatus && fileStatus.status === '?') {
                    untrackedFiles.push(file);
                } else {
                    trackedFiles.push(file);
                }
            }

            let diffOutput = '';

            if (trackedFiles.length > 0) {
                try {
                    const repoFiles = trackedFiles.map((f) => this.toRepoPath(f));
                    diffOutput += await this.git.diff(['--', ...repoFiles]);
                } catch (e) {
                    console.error('Error getting unstaged diff for tracked files:', e);
                }
            }

            diffOutput += await this.getUntrackedFilesDiff(untrackedFiles);

            return diffOutput;
        } catch (e) {
            console.error('Error getting unstaged diff for files:', e);
            return '';
        }
    }

    /**
     * Get diff for specific files.
     * Uses `git diff HEAD -- <files>` to get changes relative to HEAD for modified/deleted files.
     * For untracked files, reads the file content directly.
     */
    public async getDiffForFiles(files: string[]): Promise<string> {
        if (!files || files.length === 0) {
            return '';
        }

        try {
            // we need to distinguish between tracked (modified/deleted/staged) and untracked files
            const status = await this.getStatus();
            const trackedFiles: string[] = [];
            const untrackedFiles: string[] = [];

            for (const file of files) {
                const fileStatus = status.find((f) => f.path === file);
                if (fileStatus && fileStatus.status === '?') {
                    untrackedFiles.push(file);
                } else {
                    trackedFiles.push(file);
                }
            }

            let diffOutput = '';

            // 1. Get diff for tracked files against HEAD
            if (trackedFiles.length > 0) {
                // git diff HEAD -- files...
                // This shows changes in working directory (and index) vs HEAD
                try {
                    const repoFiles = trackedFiles.map((f) => this.toRepoPath(f));
                    const trackedDiff = await this.git.diff(['HEAD', '--', ...repoFiles]);
                    diffOutput += trackedDiff;
                } catch (e) {
                    console.error('Error getting diff for tracked files:', e);
                }
            }

            // 2. Read content for untracked files (simulate "new file" diff)
            diffOutput += await this.getUntrackedFilesDiff(untrackedFiles);

            return diffOutput;
        } catch (e) {
            console.error('Error getting diff for files:', e);
            return '';
        }
    }

    private async getUntrackedFilesDiff(files: string[]): Promise<string> {
        if (files.length === 0) {
            return '';
        }

        let diffOutput = '';
        for (const file of files) {
            try {
                const fullPath = path.join(this._workspaceRoot, file);
                if (fs.existsSync(fullPath)) {
                    const content = await fs.promises.readFile(fullPath, 'utf8');
                    diffOutput += `\ndiff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${content.split('\n').length} @@\n+${content.replace(/\n/g, '\n+')}\n`;
                }
            } catch (e) {
                console.error(`Error reading untracked file ${file}:`, e);
            }
        }

        return diffOutput;
    }

    public getStashFilesAsCommitFiles = async (index: number): Promise<CommitFile[]> => {
        const files = await this.getStashFiles(index);
        return files.map((f) => ({ path: f.path, status: f.status as GitStatusCode }));
    };
}
export { FileStatus };
