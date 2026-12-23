/**
 * Purpose: the guarded push (ROADMAP feature 3.1, DECISIONS #37). An agent with a
 * `mainBookkeeping` grant writes its own state files (`.week-plan/**`) and leaves
 * them uncommitted; after a run that succeeded, Arnold commits the granted paths on
 * top of the default branch and pushes them, on the host and with its own token.
 *
 * The agent takes no part in it. It used to: the gate in writeScope.ts vetted the
 * agent's own `git commit` and `git push origin main`. A gate that reads a command
 * before it runs cannot know what the command will push once its other half has
 * run, and an `artifacts` sandbox has no git write and no token to push with.
 *
 * What makes the push safe is how the commit is built, not a check afterwards:
 *
 *   - It starts from the remote's own tip and takes only changed files that match
 *     the grant, so nothing else can be in it, whatever else the run left behind.
 *   - A file that also changed on the remote since the run started is a conflict,
 *     and then nothing is pushed. Arnold never merges a file.
 *   - It is an ordinary push of one commit onto the tip it was built on. Never
 *     forced: if the branch moves first, git refuses and the commit is rebuilt.
 *
 * All git work happens in a throwaway bare repository. The worktree's own git
 * configuration was writable by the agent at the push tiers, and git configuration
 * can name programs to run, so it is never loaded here.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { GLOBAL_DENIED_WRITE_GLOBS } from "./agents.js";
import type { CommitIdentity } from "./changes.js";
import type { PushTarget } from "./sandbox.js";
import { globToRegExp } from "./writeScope.js";

const execFileAsync = promisify(execFile);

/** How often to rebuild the commit when the branch moves between fetch and push. */
const PUSH_ATTEMPTS = 3;

export type BookkeepingResult = {
	/** False when nothing reached the remote; `note` says why. */
	pushed: boolean;
	files: string[];
	commitSha?: string;
	note?: string;
};

export type BookkeepingInput = {
	workspacePath: string;
	/** The mirror the worktree came from; it holds `baseSha`. */
	mirrorPath: string;
	/** The commit the run started from: only what changed since is the run's. */
	baseSha: string;
	/** The manifest's `mainBookkeeping.paths`. */
	grantedPaths: string[];
	target: PushTarget;
	/** Needed for an https target. Never put in an argument or a message. */
	token: string | undefined;
	defaultBranch: string;
	message: string;
	identity: CommitIdentity;
};

/** Arnold's message for a bookkeeping commit. `[skip ci]`: state files need no pipeline. */
export function bookkeepingMessage(agentId: string, runId: string): string {
	return [
		`chore(${agentId}): record run ${runId} [skip ci]`,
		"",
		"Committed by Arnold after the run. The agent did not write this message.",
	].join("\n");
}

type GitCall = (
	args: string[],
	options?: { env?: Record<string, string>; stdin?: string },
) => Promise<string>;

/** One changed file, as `git diff-index --raw` reports it. */
type ChangedFile = { file: string; mode: string; blob: string; baseBlob: string };

const NO_BLOB = /^0+$/;

function parseRawDiff(raw: string): ChangedFile[] {
	const fields = raw.split("\0");
	const changed: ChangedFile[] = [];
	for (let i = 0; i + 1 < fields.length; i += 2) {
		// ":<old mode> <new mode> <old blob> <new blob> <status>"
		const [, mode, baseBlob, blob] = (fields[i] ?? "").split(" ");
		const file = fields[i + 1];
		if (mode === undefined || baseBlob === undefined || blob === undefined || !file) {
			throw new Error("git diff-index printed something unreadable");
		}
		changed.push({ file, mode, blob, baseBlob });
	}
	return changed;
}

/**
 * Commit the run's granted changes onto the default branch and push them. Returns
 * undefined when the run changed none of the granted paths. Never throws: it runs
 * on the way out of a finished run, and a push that failed is a fact about the
 * bookkeeping, not about the work.
 */
export async function pushBookkeeping(
	input: BookkeepingInput,
): Promise<BookkeepingResult | undefined> {
	const { target, token } = input;
	let scratch: string | undefined;
	let files: string[] = [];
	try {
		scratch = await mkdtemp(path.join(os.tmpdir(), "arnold-bookkeeping-"));
		const repository = path.join(scratch, "repo.git");
		const baseEnv: NodeJS.ProcessEnv = { ...process.env };
		// A GIT_DIR inherited from the console's own shell would redirect all of this.
		for (const key of Object.keys(baseEnv)) if (key.startsWith("GIT_")) delete baseEnv[key];
		const git: GitCall = async (args, options = {}) => {
			try {
				const pending = execFileAsync(
					"git",
					["--git-dir", repository, "-c", "core.hooksPath=/dev/null", ...args],
					{
						maxBuffer: 64 * 1024 * 1024,
						timeout: 120_000,
						env: { ...baseEnv, GIT_TERMINAL_PROMPT: "0", ...options.env },
					},
				);
				pending.child.stdin?.on("error", () => undefined);
				pending.child.stdin?.end(options.stdin ?? "");
				return (await pending).stdout.toString();
			} catch (caught: unknown) {
				const stderr = String((caught as { stderr?: unknown }).stderr ?? "").trim();
				// The subcommand only: the first plain word after any -c and -C values.
				const subcommand = args.find((arg) => /^[a-z][a-z-]*$/.test(arg));
				throw new Error(`git ${subcommand} failed: ${stderr || "no output"}`);
			}
		};
		await execFileAsync("git", ["init", "-q", "--bare", "--template=", repository], {
			env: baseEnv,
		});

		// The token reaches git through the environment and a helper that echoes it, so
		// it is in no argument list and on no disk. The empty helper first drops the
		// operator's own, or their credentials would answer instead.
		const remote = target.kind === "https" ? target.url : pathToFileURL(target.path).href;
		const auth =
			target.kind === "https"
				? [
						"-c",
						"credential.helper=",
						"-c",
						'credential.helper=!f() { test "$1" = get && echo username=x-access-token && echo "password=$ARNOLD_BOOKKEEPING_TOKEN"; }; f',
					]
				: [];
		const authEnv: Record<string, string> =
			token === undefined ? {} : { ARNOLD_BOOKKEEPING_TOKEN: token };

		await git([
			"fetch",
			"--quiet",
			"--no-tags",
			"--depth=1",
			pathToFileURL(input.mirrorPath).href,
			input.baseSha,
		]);

		// The run's changes, read from its files with an index that starts at the base.
		const runEnv = {
			GIT_WORK_TREE: input.workspacePath,
			GIT_INDEX_FILE: path.join(scratch, "run-index"),
		};
		await git(["read-tree", input.baseSha], { env: runEnv });
		// `ls-files` and `update-index` work from the top of the tree only when told where it is.
		const pathspecs = input.grantedPaths.map((glob) => `:(top,glob)${glob}`);
		const inWorktree = ["-C", input.workspacePath];
		const listed = await git(
			[
				...inWorktree,
				"ls-files",
				"-z",
				"--cached",
				"--others",
				"--exclude-standard",
				"--",
				...pathspecs,
			],
			{ env: runEnv },
		);
		if (listed === "") return undefined;
		await git([...inWorktree, "update-index", "-z", "--add", "--remove", "--stdin"], {
			env: runEnv,
			stdin: listed,
		});
		const changed = parseRawDiff(
			await git(
				[
					"diff-index",
					"--cached",
					"--raw",
					"-z",
					"--no-renames",
					"--no-abbrev",
					input.baseSha,
				],
				{ env: runEnv },
			),
		);
		if (changed.length === 0) return undefined;
		files = changed.map(({ file }) => file);

		const granted = input.grantedPaths.map(globToRegExp);
		const denied = GLOBAL_DENIED_WRITE_GLOBS.map(globToRegExp);
		for (const { file, mode } of changed) {
			// The pathspecs already selected these. Arnold's own matcher has to agree,
			// because it is the one the rest of the tool policy is written in.
			if (!granted.some((re) => re.test(file)) || denied.some((re) => re.test(file))) {
				return { pushed: false, files, note: `${file} is outside the granted paths` };
			}
			// Deleted, or a plain file. A symlink or a nested repository is not a state file.
			if (mode !== "000000" && mode !== "100644") {
				return { pushed: false, files, note: `${file} is not a plain file (mode ${mode})` };
			}
		}

		if (target.kind === "https" && token === undefined) {
			return {
				pushed: false,
				files,
				note: "no forge token: set ARNOLD_GH_PUSH_TOKEN, or ARNOLD_GH_PUSH_TOKEN_<SLUG> for this repo only",
			};
		}
		const branchRef = `refs/heads/${input.defaultBranch}`;
		for (let attempt = 1; ; attempt += 1) {
			await git(
				[
					...auth,
					"fetch",
					"--quiet",
					"--no-tags",
					"--depth=1",
					remote,
					`+${branchRef}:refs/arnold/tip`,
				],
				{ env: authEnv },
			);
			const tip = (await git(["rev-parse", "refs/arnold/tip"])).trim();
			const toLand: ChangedFile[] = [];
			for (const change of changed) {
				const entry = await git(["ls-tree", "-z", tip, "--", `:(literal)${change.file}`]);
				const tipBlob = /^\d+ \w+ ([0-9a-f]+)\t/.exec(entry)?.[1] ?? "0";
				const same = (a: string, b: string) =>
					a === b || (NO_BLOB.test(a) && NO_BLOB.test(b));
				if (same(tipBlob, change.blob)) continue;
				if (!same(tipBlob, change.baseBlob)) {
					return {
						pushed: false,
						files,
						note: `${change.file} changed on ${input.defaultBranch} while the run was working`,
					};
				}
				toLand.push(change);
			}
			if (toLand.length === 0) {
				return { pushed: false, files, note: `already on ${input.defaultBranch}` };
			}

			const landEnv = { GIT_INDEX_FILE: path.join(scratch, `land-index-${attempt}`) };
			await git(["read-tree", tip], { env: landEnv });
			await git(["update-index", "-z", "--index-info"], {
				env: landEnv,
				stdin: toLand.map(({ mode, blob, file }) => `${mode} ${blob}\t${file}\0`).join(""),
			});
			const tree = (await git(["write-tree"], { env: landEnv })).trim();
			const commitSha = (
				await git(["commit-tree", tree, "-p", tip, "-m", input.message], {
					env: {
						GIT_AUTHOR_NAME: input.identity.name,
						GIT_AUTHOR_EMAIL: input.identity.email,
						GIT_COMMITTER_NAME: input.identity.name,
						GIT_COMMITTER_EMAIL: input.identity.email,
					},
				})
			).trim();
			try {
				await git([...auth, "push", "--quiet", remote, `${commitSha}:${branchRef}`], {
					env: authEnv,
				});
				return { pushed: true, files: toLand.map(({ file }) => file), commitSha };
			} catch (caught: unknown) {
				const moved = /fetch first|non-fast-forward|cannot lock ref/.test(String(caught));
				if (!moved || attempt >= PUSH_ATTEMPTS) throw caught;
			}
		}
	} catch (caught: unknown) {
		const reason = (caught instanceof Error ? caught.message : String(caught)).slice(0, 500);
		return { pushed: false, files, note: reason };
	} finally {
		if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
	}
}
