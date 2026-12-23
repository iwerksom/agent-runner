/**
 * Purpose: the agent manifest contract. This is the single description of what
 * an agent is, and every other module in Arnold reads from it: the Dispatcher
 * validates arguments against `args`, the Runner enforces `tools` and
 * `writeScope`, the Notary records provenance, the Ledger caps spend per
 * `budget`, and the web tier renders badges from `writeScope` / `execution`.
 *
 * Prompt bodies are NOT here. They live in the target repo under
 * `.claude/commands/` and `.claude/agents/`, and a manifest only points at them.
 * The repo stays the source of truth for what an agent does; the manifest adds
 * the metadata those files do not carry.
 *
 * See docs/architecture.md sections 4 to 7, and docs/reference-agents.md for worked examples.
 */

/** Slash command, subagent, fan-out script, or a prompt Arnold owns itself. */
export type AgentKind = "command" | "subagent" | "harness" | "native";

/** Where the prompt body comes from. Repo-sourced is the default. */
export type PromptSource =
	| { kind: "repo"; path: string } // ".claude/commands/pre-pr-review.md"
	| { kind: "console"; path: string } // "prompts/<id>.md", relative to the registry
	| { kind: "script"; command: string }; // harness entrypoint

/**
 * What an agent is permitted to change. Determines the workspace policy, which
 * credentials are mounted, and the minimum role required to trigger.
 * Ordered least to most privileged; the order is load-bearing (see `atLeast`).
 */
export const WRITE_SCOPES = [
	"read-only", // no writes at all
	"artifacts", // writes only inside artifactGlobs
	"working-tree", // edits product code, no VCS operations
	"branch-push", // creates a branch, commits, pushes
	"draft-pr", // also opens draft PRs
	"external-writes", // Jira issues, PR comments, thread resolution
] as const;
export type WriteScope = (typeof WRITE_SCOPES)[number];

/** True when `scope` is at least as privileged as `floor`. */
export function atLeast(scope: WriteScope, floor: WriteScope): boolean {
	return WRITE_SCOPES.indexOf(scope) >= WRITE_SCOPES.indexOf(floor);
}

/**
 * Granted separately from the write-scope tier, because two agents need it at
 * different tiers: `plan-week` sits at `artifacts` and `work-queue` at
 * `draft-pr`, yet both commit their own state files straight to the default
 * branch. The agent never makes that push: it leaves the files uncommitted, and
 * after a run that succeeded Arnold commits the changed ones that match `paths`,
 * with `[skip ci]`, and pushes them (bookkeeping.ts, DECISIONS #37). Orthogonal to
 * the tier on purpose, since neither tier says anything about these files.
 */
export type MainBookkeeping = { paths: string[] };

/**
 * How the declared scope is actually enforced. Every agent in
 * example-repo starts at "prompt-only": command files carry no `tools:`
 * frontmatter at all, and the two subagents declare unrestricted `Bash`. So
 * "read-only" is a sentence in a prompt until a manifest makes it real.
 * This field is a to-do list, not a description.
 */
export type ScopeEnforcement = "prompt-only" | "manifest" | "credential";

/** Whether the agent can run in a headless executor at all. */
export type ExecutionMode =
	| "unattended" // safe in a headless worker
	| "needs-human" // may block mid-run waiting on a decision
	| "needs-local-session"; // needs a tool only reachable from a local machine

export type ToolPolicy = {
	/**
	 * Allow-list of tool patterns, e.g. ["Read", "Grep", "Bash(npx tsc --noEmit)"].
	 * A bare "Bash" here means the declared write scope is fiction. Narrow it.
	 */
	allowedTools: string[];
	permissionMode: "default" | "acceptEdits" | "plan" | "bypassPermissions";
	/** MCP servers the agent needs, e.g. ["atlassian"]. Pre-flighted before a run. */
	mcpServers?: string[];
	/** Extra deny patterns applied on top of the global denials. */
	deniedPaths?: string[];
	/**
	 * Tool names removed from the model's tool list entirely, e.g. ["Agent", "Task"]
	 * for a review agent that must not fan out into subagents (#75). Passed to the
	 * SDK as `disallowedTools`, so the model never sees the tool and never spends a
	 * turn on a call the gate would refuse anyway; `canUseTool` denies them too.
	 */
	disallowedTools?: string[];
	/**
	 * Absolute paths inside the sandbox image that Read, Grep and Glob may open in
	 * addition to the worktree, e.g. ["/opt/reference"] for the source of a library
	 * the repo depends on (#75: a review could not tell that a replacement library
	 * scales its scores differently, because it could not read either one).
	 *
	 * Read-only by construction: writes are still confined to the worktree, and the
	 * image's root is mounted read-only. Honoured only in the sandbox, where the
	 * path names the image's own files; on the host the same path would be the
	 * operator's machine, so an unsandboxed run ignores this list.
	 */
	readRoots?: string[];
};

/** Reasoning effort, passed straight to the SDK's `effort` option. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/**
 * One deterministic check Arnold runs before the model starts (#75). `command` is
 * an argv, never a shell line: it is executed without a shell, in the same
 * sandbox the agent would get, with the worktree as its cwd.
 */
export type PrepareCheck = {
	/** Shown as the heading of this check's output in the prompt. */
	name: string;
	command: string[];
	/** Seconds before the check is killed and reported as timed out. Default 120. */
	timeoutSeconds?: number;
};

/**
 * Context Arnold computes before the run and hands the agent in its prompt, so it
 * starts with what it would otherwise spend turns discovering (#75): every turn
 * re-reads the whole conversation, so 20 tool calls to find a diff cost far more
 * than the diff itself.
 *
 * Everything here is read or run by Arnold, not the model. The diff and the files
 * are read with git and the file system on the host; the checks run in the
 * agent's own sandbox profile, so a check can reach exactly what the agent could.
 */
export type PrepareSpec = {
	/**
	 * Render `git diff <base>...HEAD`, the changed-file list and a diffstat. `baseArg`
	 * names the argument holding the base branch (its default applies); without one,
	 * the repo's default branch is the base.
	 */
	diff?: { baseArg?: string };
	/** Repo files to inline, relative to the worktree root. A missing file is noted, not fatal. */
	files?: string[];
	/** Checks to run before the model starts. Output and exit codes go into the prompt. */
	checks?: PrepareCheck[];
	/** Cap per section, in characters, so one huge diff cannot become the cost. Default 60000. */
	maxCharsPerSection?: number;
};

/**
 * A second, stronger pass over a cheap first one (#75). The first pass runs on the
 * manifest's own `model`; when a trigger fires, Arnold starts one more query in
 * the same worktree on `model` below, with only `focus` as its job, the first
 * pass's report and the diff, so it does not repeat the review.
 *
 * Triggers are Arnold's, not the model's, because a cheap model that misses a
 * finding is not unsure about it: sonnet at medium read "takes the query's tokens
 * and scores every document, as before" and passed it, against a library swap. So
 * a trigger can also be a property of the diff.
 */
export type EscalateSpec = {
	/** Model for the second pass, e.g. "opus". */
	model: string;
	effort?: EffortLevel;
	/** Turns for the second pass alone. */
	maxTurns: number;
	/** What the second pass is for. The first pass's whole review is not its job. */
	focus: string;
	when: {
		/** The first pass ends with a fenced json block `{"escalate":[{"file","reason"}]}`. */
		agentFlags?: boolean;
		/** The diff changes a file matching one of these globs (`*` stays inside a directory). */
		changedPaths?: string[];
		/** The diff changes at least this many lines (added plus removed). */
		diffLines?: number;
	};
};

/**
 * How a `working-tree` run's changes reach the repo's checkout (feature 3.2).
 * Arnold delivers them after the run, on the host; the agent never holds a git
 * write for it. Ordered least to most intrusive:
 *
 *   patch   stored as `changes.patch`, applied from the run page on a click
 *   branch  committed on `arnold/<agent>/<run>` and fetched into the checkout as
 *           a ref; the checkout's own branch is untouched
 *   commit  as `branch`, then the checkout's branch is fast-forwarded, only when
 *           it is still exactly where the run started
 *
 * Pushing is not a mode here: it needs a token, and stays the `branch-push`
 * write scope (DECISIONS #35).
 */
export const ON_CHANGES_MODES = ["patch", "branch", "commit"] as const;
export type OnChanges = (typeof ON_CHANGES_MODES)[number];

/**
 * One argument, mapped to the slot the prompt body actually reads. Getting
 * `slot` wrong is the most likely silent breakage, because the prompt reads
 * positionals and will happily run with the wrong value substituted.
 */
export type ArgSpec = {
	name: string; // "prNumber"
	slot: string; // "$1" | "${1:-main}" | "--windows="
	type: "string" | "number" | "boolean";
	required?: boolean;
	default?: string;
	description: string;
};

/** How to find the structured result of a run. Without one, a run cannot be charted. */
export type OutcomeSpec =
	| { kind: "json-block" } // last fenced ```json block in the final message
	| { kind: "jsonl"; path: string; outcomeKey: string; reasonKey?: string }
	| {
			kind: "report";
			pathGlob: string;
			verdictPattern: string;
			/**
			 * Outcome to record when the run succeeded but the verdict pattern did
			 * not match. Needed because some agents only announce the negative
			 * case: work-order-scoper prints `REJECT: <code>` on refusal and
			 * otherwise just returns the work order. Without this, every accepted
			 * work order charts as "unparsed" and the reject rate reads as 100%.
			 */
			fallbackOutcome?: string;
	  };

/** A state path the agent reads across runs, and where that state comes from. */
export type StatePath = {
	path: string;
	source: "repo" | "artifact-store";
	/** Fail the run before starting if this path is missing. */
	required: boolean;
	/** Shown to the operator when it is missing. */
	missingHint?: string;
};

export type AgentManifest = {
	id: string; // matches the repo filename, e.g. "pre-pr-review"
	name: string;
	description: string;
	kind: AgentKind;
	prompt: PromptSource;
	/**
	 * Appended to the prompt body, with {{argName}} placeholders filled from the
	 * submitted arguments. Subagent files have no argument-hint and no
	 * positional slots: their caller hands them a block of context in prose. To
	 * run one directly, Arnold has to reproduce that block, so this is where the
	 * shape of it is declared.
	 */
	contextTemplate?: string;
	/**
	 * Constants for the `{{name}}` placeholders in the prompt BODY: the repo's
	 * default branch, its tracker key, a timezone. Not arguments — nobody types
	 * these per run, they are facts about the repo this manifest binds the agent
	 * to, and `registry/<slug>/` is already per-repo, so this map is the binding.
	 *
	 * Genericizing the prompts replaced every hard-coded per-repo value with a
	 * placeholder and left nothing to fill them, so `plan-week` would have handed
	 * the model a literal `{{defaultBranch}}`. Rendering now fails loudly on an
	 * unfilled one rather than blanking it: `git diff {{defaultBranch}}...HEAD`
	 * with the placeholder stripped becomes `git diff ...HEAD`, which runs, means
	 * something else, and costs a full run to discover.
	 */
	values?: Record<string, string>;
	/** Repo slugs this agent applies to, or ["*"]. */
	repos: string[];
	invocable: "direct" | "child";
	/**
	 * Registered but deliberately not runnable, with the reason shown wherever the
	 * Run button would be. Distinct from `invocable: "child"`, which is a statement
	 * about how the agent is called; this is a statement that it must not be called
	 * yet at all.
	 *
	 * Declared in the manifest rather than flipped on the Agent row because
	 * syncRegistry rewrites `state` on every upsert, so a row edited by hand goes
	 * back to "active" the next time anyone presses Sync registry.
	 */
	disabled?: { reason: string };
	args: ArgSpec[];
	/**
	 * Model alias or id, e.g. "sonnet". Unset means the SDK default, which is the
	 * top model with a 1M context: the reason the first ledtraad review cost $2.61.
	 * Set it on every agent; reach for a deeper model only where depth is needed.
	 */
	model?: string;
	/** Reasoning effort. Unset means the SDK default ("high"). Thinking is output, the dearest token class. */
	effort?: EffortLevel;
	/** Context Arnold computes before the run instead of letting the agent discover it. */
	prepare?: PrepareSpec;
	/** A stronger second pass for what the cheap first one cannot judge. */
	escalate?: EscalateSpec;
	tools: ToolPolicy;
	writeScope: WriteScope;
	/** `working-tree` only. Unset means "patch": nothing reaches the checkout without a click. */
	onChanges?: OnChanges;
	mainBookkeeping?: MainBookkeeping;
	scopeEnforcement: ScopeEnforcement;
	execution: ExecutionMode;
	/** Arg names whose presence downgrades `execution` to "unattended". */
	unattendedIfArgs?: string[];
	/** Globs, relative to the workspace root, for files worth keeping. */
	artifactGlobs: string[];
	statePaths: StatePath[];
	outcome?: OutcomeSpec;
	/**
	 * Outcome and reason codes this agent may emit. Kept per agent on purpose:
	 * plan-week emits "too-large-to-split" and work-order-scoper emits
	 * "too-large". Merging the vocabularies would split one concept across two
	 * labels in every chart.
	 */
	reasonCodes?: string[];
	/**
	 * The agent reports findings that Arnold keeps as rows. Each run is handed the
	 * repo's open findings and must re-check them (`recheck` in its outcome JSON),
	 * because a finding is closed by a re-measurement, never by being left out of
	 * a later report. See packages/core/src/findings.ts.
	 */
	trackFindings?: boolean;
	budget: {
		dailyCostCapUsd: number;
		maxTurns: number;
		maxWallClockMinutes: number;
	};
	/** True when the agent reads text from outside the repo. That text is data, never instruction. */
	ingestsUntrustedInput?: boolean;
	spawnsSubagents?: string[];
	defaultSchedule?: string; // cron
	/** Notes the UI shows on the agent card. Use for known caveats. */
	notes?: string[];
};

/** Registry state, reconciled against the repo's .claude directory. */
export type AgentState =
	| "active"
	| "unregistered" // prompt file exists, no manifest overlay yet
	| "orphaned" // manifest exists, prompt file is gone
	| "disabled";

/**
 * Exported as a runtime array, not just a union, so the API layer can build a
 * zod enum and the UI can build a filter without restating the list. A second
 * copy of these strings is a bug waiting for a new status to be added.
 */
export const RUN_STATUSES = [
	"queued",
	"running",
	"awaiting_input",
	"succeeded",
	"failed",
	"cancelled",
	"budget_stopped",
	"timed_out",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const TERMINAL_STATUSES: readonly RunStatus[] = [
	"succeeded",
	"failed",
	"cancelled",
	"budget_stopped",
	"timed_out",
];

export function isTerminalStatus(status: string): boolean {
	return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

/**
 * Paths no agent may write, at any write scope, on any repo.
 *
 * `.claude/` matters most: the worker mounts a real checkout, so an agent
 * editing `.claude/` would be rewriting the registry source that defines its
 * own permissions. work-queue already forbids this in prose; here it is
 * structural.
 */
export const GLOBAL_DENIED_WRITE_GLOBS = [
	".claude/**",
	".env",
	".env.*",
	".github/workflows/**",
	".releaserc.json",
] as const;

/**
 * Tools no manifest may grant, at any write scope, on any repo.
 *
 * `PowerShell` is here because every allow-list in `registry/` is written in
 * Bash, and `matchesToolPattern` compares the tool name literally: a PowerShell
 * call cannot match `Bash(git status*)` however harmless the command is. On a
 * Windows host the model reaches for PowerShell first and gets back "not
 * permitted for scope <scope>", which reads as a scope problem and sends whoever
 * is debugging it into this file instead of into the shell choice. Denying it by
 * name makes the transcript say what actually happened.
 *
 * Adding a `PowerShell(...)` twin to every manifest pattern was the alternative,
 * and it doubles the audit surface of the one file standing between a read-only
 * agent and a `git push`. One shell is cheaper to reason about than two.
 */
export const GLOBAL_DENIED_TOOLS = ["PowerShell"] as const;

/**
 * What is wrong with a manifest's `onChanges`, or undefined when it is fine.
 * TypeScript checks a manifest written in `registry/`; this checks the same
 * thing for one read back from the Agent row's JSON, and adds the rule the type
 * cannot express: only a `working-tree` agent has changes for Arnold to deliver.
 * Below it nothing is edited, and above it the agent commits for itself.
 */
export function onChangesProblem(
	manifest: Pick<AgentManifest, "id" | "writeScope"> & { onChanges?: unknown },
): string | undefined {
	const value = manifest.onChanges;
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !(ON_CHANGES_MODES as readonly string[]).includes(value)) {
		return `${manifest.id}: onChanges must be one of ${ON_CHANGES_MODES.join(", ")}, not ${JSON.stringify(value)}`;
	}
	if (value !== "patch" && manifest.writeScope !== "working-tree") {
		return `${manifest.id}: onChanges "${value}" applies to working-tree agents only, and this one is ${manifest.writeScope}`;
	}
	return undefined;
}

/**
 * The delivery mode a run uses. Anything that fails `onChangesProblem` is
 * "patch", the mode that changes nothing on its own, so a bad value read from
 * the database can never move a branch.
 */
export function onChangesOf(
	manifest: Pick<AgentManifest, "id" | "writeScope"> & { onChanges?: unknown },
): OnChanges {
	if (manifest.writeScope !== "working-tree") return "patch";
	if (onChangesProblem(manifest) !== undefined) return "patch";
	return (manifest.onChanges as OnChanges | undefined) ?? "patch";
}

/** Minimum role required to trigger an agent at a given write scope. */
export function minimumRoleFor(scope: WriteScope): "viewer" | "operator" | "admin" {
	if (scope === "read-only") return "viewer";
	if (scope === "external-writes") return "admin";
	return "operator";
}

/**
 * Resolve the effective execution mode for a set of submitted arguments.
 * `plan-week` is declared "needs-local-session" because capacity source 0 reads
 * Google Calendar through the Chrome extension, but passing --windows= or
 * --hours=N removes that dependency entirely.
 */
export function effectiveExecution(
	manifest: Pick<AgentManifest, "execution" | "unattendedIfArgs">,
	args: Record<string, string | undefined>,
): ExecutionMode {
	if (manifest.execution === "unattended") return "unattended";
	const relaxers = manifest.unattendedIfArgs ?? [];
	const satisfied = relaxers.some((name) => {
		const value = args[name];
		return value !== undefined && value !== "";
	});
	return satisfied ? "unattended" : manifest.execution;
}
