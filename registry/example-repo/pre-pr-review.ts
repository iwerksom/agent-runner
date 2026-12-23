/**
 * Purpose: manifest overlay for the `/pre-pr-review` command in example-repo.
 * Reviews the current branch's diff as Copilot would and fixes the substantive
 * findings before a PR is opened.
 *
 * The first agent registered here that changes code. Its ceiling is
 * `working-tree`: the prompt is explicit that it does not push or open the PR
 * unless asked, so the executor must not mount a push credential for it. In a
 * leased worktree that makes it about as safe as a mutating agent gets, since
 * the edits live and die with a disposable checkout.
 */

import type { AgentManifest } from "@arnold/core";
import { exampleRepoValues } from "./values.js";

export const manifest: AgentManifest = {
	id: "pre-pr-review",
	name: "Pre-PR Review",
	description:
		"Reviews the branch diff against the repo's conventions and adversarial checklist, fixes the substantive issues in the working tree, and leaves the branch ready. Never pushes.",
	kind: "command",
	prompt: { kind: "console", path: "prompts/pre-pr-review.md" },

	repos: ["example-repo"],

	// Fills the {{...}} placeholders this prompt reads. Rendering fails if one is missing.
	values: {
		defaultBranch: exampleRepoValues.defaultBranch,
	},
	invocable: "direct",

	// No `disabled` here: the hold on a working-tree agent is computed from the
	// environment (packages/core/src/hold.ts). Solo mode with the Docker sandbox
	// releases it; otherwise it stays held. The leased worktree carries the target
	// repo's own .claude/settings.local.json, which pre-approves git write commands,
	// so "working-tree" is narrower in the manifest than in the environment the run
	// would get without the sandbox, which is why it must not run without it.

	args: [
		{
			name: "baseBranch",
			slot: "${1:-main}",
			type: "string",
			required: false,
			default: "main",
			description: "Branch to diff against. The prompt itself defaults to main.",
		},
	],

	tools: {
		allowedTools: [
			"Read",
			"Grep",
			"Glob",
			"Edit",
			"MultiEdit",
			"Write",
			"Bash(git fetch*)",
			"Bash(git diff*)",
			"Bash(git status)",
			"Bash(git log*)",
			"Bash(npx tsc --noEmit)",
			"Bash(npx vitest run*)",
			"Bash(npx eslint*)",
			"Bash(npx prettier*)",
			"Bash(npm run knip:production)",
		],
		permissionMode: "default",
	},
	// No git write commands in the allow-list, so the ceiling is enforced twice:
	// the tool policy refuses the command and the executor mounts no credential.
	writeScope: "working-tree",
	scopeEnforcement: "manifest",
	execution: "unattended",

	// It writes no files of its own; the value is the diff it leaves behind and
	// the printed summary of what it deliberately did not change.
	artifactGlobs: [],
	statePaths: [
		{
			path: ".github/copilot-instructions.md",
			source: "repo",
			required: false,
			missingHint:
				"No copilot-instructions.md in this checkout. The review still runs, but it loses the bar it is meant to review against.",
		},
	],

	outcome: { kind: "json-block" },
	reasonCodes: [
		"correctness",
		"security",
		"error-handling",
		"types",
		"contract",
		"missing-tests",
		"conventions",
		"structure",
		"doc-drift",
		"failing-check",
		"mixed",
		"none",
	],

	budget: { dailyCostCapUsd: 4, maxTurns: 40, maxWallClockMinutes: 25 },

	notes: [
		"Does not push or open the PR. That is the prompt's rule and the manifest's: no git write command is in the allow-list.",
		"Runs the full verification chain (tsc, vitest, eslint, prettier, knip:production), so give it wall-clock room.",
		"Produces no artifact. Its outcome is the json block that ends its summary: clean, fixed or issues-left, with the class of what it found.",
	],
};
