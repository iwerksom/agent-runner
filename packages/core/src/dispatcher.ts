/**
 * Purpose: the gate every run goes through. Validates that this agent can run,
 * with these arguments, on this repo, within budget — then creates the Run row
 * and starts it.
 *
 * Everything expensive is refused here rather than inside the Runner, because a
 * refusal the operator can act on ("pass --windows= to run headless") is worth
 * more than a failed run with the same message in its transcript.
 */

import type { Repo } from "@prisma/client";
import { effectiveExecution, type AgentManifest } from "./agents.js";
import { publishRunStatus } from "./bus.js";
import { prisma } from "./db.js";
import { BudgetError, ExecutionModeError, NotFoundError, ValidationError } from "./errors.js";
import { requiresSandbox, tierHold } from "./hold.js";
import { stringifyJsonColumn } from "./json.js";
import { checkBudget } from "./ledger.js";
import { preflightPromptValues, validateArgs } from "./prompt.js";
import { MAX_ANSWER_CHARS, readParkedState } from "./question.js";
import { getAgentWithManifest } from "./registry.js";
import { runAgent } from "./runner.js";
import { ensureSandboxSelfTest } from "./selftest.js";
import { checkRepoRef, isSafeGitRef } from "./workspace.js";

export type DispatchRunInput = {
	agentId: string;
	repoSlug: string;
	args: Record<string, string | undefined>;
	triggeredById?: string;
	/**
	 * Branch, tag or SHA to run against. Defaults to the repo's default branch.
	 *
	 * The Runner has always honoured `run.baseRef`; only this function hardcoded
	 * it, so every run was pinned to the default branch and there was no way to
	 * audit a branch before merging it — which is most of what a review agent is
	 * for.
	 */
	baseRef?: string;
};

export type DispatchRunResult = { runId: string };

/**
 * Settle which ref this run executes against, refusing a bad one here rather
 * than inside the workspace lease.
 *
 * Two gates. The shape check is a safety boundary: git reads a leading `-` in a
 * ref position as an option, and `--upload-pack=` there executes a command, so
 * an unchecked ref is not merely a typo risk. The existence check is a
 * usability one — a mistyped branch should cost a 400 and name the branches that
 * do exist, not a leased worktree and a failed run.
 *
 * An unverifiable ref is allowed through. When the mirror cannot be synced — the
 * source is offline, or was never reachable — refusing a ref that is probably
 * fine is worse than letting the lease surface git's own message.
 */
async function resolveBaseRef(repoRow: Repo, requested: string | undefined): Promise<string> {
	const trimmed = requested?.trim();
	if (trimmed === undefined || trimmed === "") return repoRow.defaultBranch;
	if (trimmed === repoRow.defaultBranch) return trimmed;

	if (!isSafeGitRef(trimmed)) {
		throw new ValidationError(
			`"${trimmed}" is not a usable git ref. Use a branch, tag or commit SHA — letters, digits, dot, dash, underscore and slash, starting with a letter or digit.`,
			{ baseRef: trimmed },
		);
	}

	const check = await checkRepoRef(repoRow, trimmed);
	if (check.refState === "unknown") {
		const known =
			check.candidates.length > 0
				? ` Branches in this repo: ${check.candidates.join(", ")}.`
				: "";
		throw new ValidationError(`repo "${repoRow.slug}" has no ref "${trimmed}".${known}`, {
			baseRef: trimmed,
			repoSlug: repoRow.slug,
			candidates: check.candidates,
		});
	}
	return trimmed;
}

/** What the operator has to do to make a non-unattended agent runnable. */
function executionModeAdvice(manifest: AgentManifest): string {
	const relaxers = manifest.unattendedIfArgs ?? [];
	const relaxerAdvice =
		relaxers.length === 0
			? "There is no argument that removes the dependency, so it cannot run from the console."
			: `Pass one of ${relaxers.map((name) => `--${name}=`).join(" or ")} to run headless.`;
	return `${manifest.name} needs a tool only reachable from your machine (for example the Chrome extension). ${relaxerAdvice}`;
}

/**
 * Validate, create the Run row, and start it. Returns as soon as the row exists,
 * so the caller can redirect straight to the run page.
 */
export async function dispatchRun(input: DispatchRunInput): Promise<DispatchRunResult> {
	const { agentId, repoSlug, args, triggeredById } = input;

	const { agentRow, agentManifest } = await getAgentWithManifest(agentId);
	if (agentManifest === undefined) {
		throw new NotFoundError(
			`agent "${agentId}" has no manifest, so it is not runnable. Add a registry entry for it.`,
			{ agentId, agentState: agentRow.state },
		);
	}
	if (agentRow.state !== "active") {
		throw new NotFoundError(
			`agent "${agentId}" is ${agentRow.state}, not active, so it cannot be run.`,
			{ agentId, agentState: agentRow.state },
		);
	}
	if (agentManifest.invocable === "child") {
		throw new ValidationError(
			`agent "${agentId}" is invocable only as a child of another agent; it cannot be dispatched directly.`,
			{ agentId },
		);
	}

	const repoRow = await prisma.repo.findUnique({ where: { slug: repoSlug } });
	if (repoRow === null) {
		throw new NotFoundError(`no repo "${repoSlug}"`, { repoSlug });
	}
	// Archiving a repo has to mean something here, not only in the switcher that
	// stops offering it. This route is reachable directly, and a schedule or an
	// API caller never sees the UI at all — so the refusal belongs at the one
	// boundary every dispatch passes through.
	if (repoRow.archivedAt !== null) {
		throw new ValidationError(
			`repo "${repoSlug}" is archived, so no new run can be dispatched against it. Restore it from the repos page first.`,
			{ repoSlug, archivedAt: repoRow.archivedAt.toISOString() },
		);
	}

	const baseRef = await resolveBaseRef(repoRow, input.baseRef);

	// Throws ValidationError listing what is missing or mistyped.
	const resolvedArgs = validateArgs(agentManifest, args);

	// Throws ValidationError naming any {{placeholder}} the manifest leaves
	// unfilled, before a Run row or a workspace exists.
	await preflightPromptValues(agentManifest);

	// `needs-human` runs here: it parks on a question and `answerRun` carries it on.
	// A tool that only the operator's machine has is still out of reach.
	const execution = effectiveExecution(agentManifest, resolvedArgs);
	if (execution === "needs-local-session") {
		throw new ExecutionModeError(executionModeAdvice(agentManifest), {
			agentId,
			execution,
			unattendedIfArgs: agentManifest.unattendedIfArgs ?? [],
		});
	}

	await assertMayExecute(agentManifest, repoRow.slug);

	const runRow = await prisma.run.create({
		data: {
			agentId,
			repoId: repoRow.id,
			status: "queued",
			trigger: "ui",
			args: stringifyJsonColumn(resolvedArgs),
			baseRef,
			...(triggeredById === undefined ? {} : { triggeredById }),
		},
	});

	startRun(runRow.id);

	return { runId: runRow.id };
}

/**
 * The refusals that apply to starting a pass, first or resumed. A tier that can
 * change a repo is held unless solo mode and the sandbox release it (hold.ts), and
 * even then only once a real container has proved the sandbox holds; then the
 * day's budget.
 */
async function assertMayExecute(manifest: AgentManifest, repoSlug: string): Promise<void> {
	const agentId = manifest.id;
	const hold = tierHold(manifest);
	if (hold !== undefined) {
		throw new ExecutionModeError(hold, { agentId, writeScope: manifest.writeScope });
	}
	if (requiresSandbox(manifest.writeScope)) {
		const selfTest = await ensureSandboxSelfTest(manifest.writeScope, repoSlug);
		if (!selfTest.ok) {
			throw new ExecutionModeError(
				`the sandbox self-test failed for ${manifest.writeScope}, so it stays held: ${selfTest.failures.join("; ")}`,
				{ agentId, writeScope: manifest.writeScope, failures: selfTest.failures },
			);
		}
	}
	const budgetCheck = await checkBudget(["global", `agent:${agentId}`], manifest.budget);
	if (!budgetCheck.ok) {
		throw new BudgetError(budgetCheck.reason, { agentId });
	}
}

function startRun(runId: string): void {
	// Phase 5 swap point: replace this with a queue enqueue. Nothing else about
	// the Dispatcher changes — the Runner already takes only a runId, so the
	// worker calls the same function. Until then the run executes in the web
	// process, and the rejection is swallowed here because runAgent already
	// writes a terminal status for every failure it can see.
	void runAgent(runId).catch((caught: unknown) => {
		console.error(`[arnold] run ${runId} escaped runAgent's own error handling`, caught);
	});
}

/**
 * Answer the question a run is parked on, and carry it on. A refusal (held tier,
 * spent budget, agent no longer active) leaves the run parked with its question,
 * so it can be answered once the reason is gone.
 */
export async function answerRun(
	runId: string,
	answer: string,
	{ start = startRun }: { start?: (runId: string) => void } = {},
): Promise<void> {
	const text = answer.trim();
	if (text === "" || text.length > MAX_ANSWER_CHARS) {
		throw new ValidationError(`an answer must be 1 to ${MAX_ANSWER_CHARS} characters`, {
			runId,
		});
	}
	const run = await prisma.run.findUnique({ where: { id: runId }, include: { repo: true } });
	if (run === null) throw new NotFoundError(`no run "${runId}"`, { runId });
	const state = readParkedState(run.parkedState);
	const open = state?.exchanges.at(-1);
	if (run.status !== "awaiting_input" || state === undefined || open === undefined) {
		throw new ValidationError(
			`run ${runId} is ${run.status}, so it has no question to answer`,
			{
				runId,
			},
		);
	}
	const { agentRow, agentManifest } = await getAgentWithManifest(run.agentId);
	if (agentManifest === undefined || agentRow.state !== "active" || run.repo === null) {
		throw new ValidationError(
			`run ${runId} cannot be carried on: its agent or repo is no longer runnable. Cancel it.`,
			{ runId },
		);
	}
	await assertMayExecute(agentManifest, run.repo.slug);

	open.answer = text;
	// Claimed on the status, so two answers, or an answer racing a cancel, start
	// at most one pass.
	const claimed = await prisma.run.updateMany({
		where: { id: runId, status: "awaiting_input" },
		data: { status: "queued", pendingQuestion: null, parkedState: stringifyJsonColumn(state) },
	});
	if (claimed.count !== 1) {
		throw new ValidationError(`run ${runId} was answered or cancelled a moment ago`, { runId });
	}
	try {
		const lastEvent = await prisma.runEvent.findFirst({
			where: { runId },
			orderBy: { seq: "desc" },
			select: { seq: true },
		});
		await prisma.runEvent.create({
			data: {
				runId,
				seq: (lastEvent?.seq ?? 0) + 1,
				type: "log",
				payload: stringifyJsonColumn({ message: `answered: ${text}` }),
			},
		});
		publishRunStatus(runId, "queued");
		start(runId);
	} catch (failure: unknown) {
		// Nothing started, so give the question back rather than strand the run at
		// queued with its answer box gone.
		await prisma.run.updateMany({
			where: { id: runId, status: "queued" },
			data: {
				status: "awaiting_input",
				pendingQuestion: open.question,
				parkedState: run.parkedState,
			},
		});
		throw failure;
	}
}
