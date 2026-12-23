/**
 * Purpose: run one agent, end to end. Loads the Run, leases a worktree, renders
 * the prompt, drives the SDK query loop, persists every message as a RunEvent,
 * then collects artifacts, parses the outcome, records provenance and spend, and
 * releases the workspace.
 *
 * The one invariant this file exists to hold: a run never stays in "running".
 * Every exit path — success, throw, timeout, cancellation — writes a terminal
 * status, because a run stuck in "running" is invisible to the budget check and
 * pins its workspace forever. The one exit that is not terminal is a question:
 * the run parks at "awaiting_input", keeps its workspace on purpose, and is
 * started again by `answerRun` (dispatcher.ts) or ended by `cancelRun`.
 */

import { existsSync } from "node:fs";
import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Agent, Repo, Run } from "@prisma/client";
import { effectiveExecution, isTerminalStatus, onChangesOf, type AgentManifest } from "./agents.js";
import { publishRunEvent, publishRunStatus } from "./bus.js";
import { bookkeepingMessage, pushBookkeeping } from "./bookkeeping.js";
import { arnoldCommitIdentity, capturePatch, deliverRunChanges } from "./changes.js";
import { collectArtifacts, parseOutcome, snapshotArtifacts } from "./collect.js";
import { knownFindingsContext, recordFindings } from "./findings.js";
import { requiresSandbox } from "./hold.js";
import {
	dockerSpawner,
	profileFor,
	pushTargetOf,
	pushTokenFor,
	resolveClaudeExecutable,
	sandboxEnabled,
	type SandboxProfile,
} from "./sandbox.js";
import { prisma } from "./db.js";
import { errorMessageOf, NotFoundError, ValidationError, WorkspaceError } from "./errors.js";
import { parseJsonColumn, stringifyJsonColumn } from "./json.js";
import { checkBudget, recordUsage } from "./ledger.js";
import { recordProvenance } from "./notary.js";
import { decideEscalation, escalationPrompt } from "./escalate.js";
import { hostCheckExecutor, prepareContext, sandboxCheckExecutor } from "./prepare.js";
import { renderPrompt } from "./prompt.js";
import {
	MAX_QUESTIONS,
	parseQuestion,
	questionInstructions,
	readParkedState,
	resumeContext,
	type ParkedState,
} from "./question.js";
import {
	gateAsPreToolUseHook,
	isAbortError,
	isErrorResult,
	messageText,
	resultUsage,
	mergeUsageClasses,
	usageByClass,
	runEventTypeFor,
} from "./sdkAdapter.js";
import { buildCanUseTool, intersectToolPatterns } from "./writeScope.js";
import {
	leaseWorkspace,
	mirrorPathFor,
	releaseWorkspace,
	type WorkspaceLease,
} from "./workspace.js";

/** In-flight runs, so `cancelRun` can reach a loop it did not start. */
const ARNOLD_INFLIGHT_KEY = "__arnoldInflightRuns__";

type InflightRun = { abortController: AbortController; cancelRequested: boolean };
type InflightGlobal = typeof globalThis & { [ARNOLD_INFLIGHT_KEY]?: Map<string, InflightRun> };

const inflightGlobal = globalThis as InflightGlobal;
const inflightRuns: Map<string, InflightRun> =
	inflightGlobal[ARNOLD_INFLIGHT_KEY] ?? new Map<string, InflightRun>();
inflightGlobal[ARNOLD_INFLIGHT_KEY] = inflightRuns;

type LoadedRun = Run & { agent: Agent; repo: Repo | null };

async function setRunStatus(
	runId: string,
	status: string,
	extra: Record<string, unknown> = {},
): Promise<void> {
	await prisma.run.update({
		where: { id: runId },
		data: { status, ...extra },
	});
	publishRunStatus(runId, status);
}

/** Persist one transcript line and put it on the bus in the same shape. */
async function appendRunEvent(
	runId: string,
	seq: number,
	type: string,
	payload: unknown,
): Promise<void> {
	const row = await prisma.runEvent.create({
		data: { runId, seq, type, payload: stringifyJsonColumn(payload) },
	});
	// The row's own id goes on the wire so a live frame and its replayed twin are
	// recognisably the same event.
	publishRunEvent(runId, {
		seq,
		type,
		payload,
		at: row.at.toISOString(),
		id: row.id,
	});
}

/** The SDK's `query`, narrowed to what the Runner uses, so a check can stand in for it. */
export type QueryFn = (input: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

/**
 * Run the agent behind `runId`, or carry on with it after an answer. Resolves
 * once a terminal status or `awaiting_input` is written; it
 * never rejects, because the only caller in Phase 0 is a fire-and-forget from the
 * Dispatcher and an unhandled rejection there would take down the web process.
 */
export async function runAgent(
	runId: string,
	{ runQuery = query }: { runQuery?: QueryFn } = {},
): Promise<void> {
	const run: LoadedRun | null = await prisma.run.findUnique({
		where: { id: runId },
		include: { agent: true, repo: true },
	});
	if (run === null) {
		throw new NotFoundError(`no run "${runId}"`, { runId });
	}
	// Cancelled between being queued and being picked up: nothing to start.
	if (isTerminalStatus(run.status)) return;

	const manifest = parseJsonColumn<Partial<AgentManifest>>(run.agent.manifest, {});
	// Set when this run asked a question and has been answered: it carries on in
	// its own worktree, and its events, spend and baseline carry on with it.
	const resumed: ParkedState | undefined = readParkedState(run.parkedState);
	const lastEvent = await prisma.runEvent.findFirst({
		where: { runId },
		orderBy: { seq: "desc" },
		select: { seq: true },
	});
	let seq = lastEvent?.seq ?? 0;
	let parked = false;
	let workspaceId: string | undefined =
		resumed === undefined ? undefined : (run.workspaceId ?? undefined);
	let workspacePath: string | undefined;
	const inflight: InflightRun = {
		abortController: new AbortController(),
		cancelRequested: false,
	};
	inflightRuns.set(runId, inflight);
	let wallClockExpired = false;
	let wallClockTimer: NodeJS.Timeout | undefined;
	// Outside the try on purpose. An error result (maxTurns, for one) reaches the
	// loop as a message carrying the run's usage and then ends the iterator with a
	// throw, so the catch below is where a failed run's spend must be recorded.
	// Before this, a run that hit maxTurns cost $1.00 and the ledger saw $0.
	let usageCostUsd = run.costUsd;
	let usageTokens = run.tokens;
	let usageTurns = run.numTurns;
	// What the ledger already holds for this run, from the passes before a park.
	const ledgered = { cost: run.costUsd, tokens: run.tokens };
	let usageRecorded = false;
	let usageClasses: ReturnType<typeof usageByClass> = [];

	try {
		if (typeof manifest.id !== "string") {
			throw new ValidationError(
				`agent ${run.agentId} has no usable manifest, so it cannot be run. Sync the registry first.`,
				{ agentId: run.agentId },
			);
		}
		const fullManifest = manifest as AgentManifest;
		if (run.repo === null) {
			throw new ValidationError(`run ${runId} has no repo, so no workspace can be leased`, {
				runId,
			});
		}

		// Pre-flight the budget again: the run may have sat queued while another
		// run spent the day's allowance.
		const budgetCheck = await checkBudget(
			["global", `agent:${run.agentId}`],
			fullManifest.budget,
		);
		if (!budgetCheck.ok) {
			await setRunStatus(runId, "budget_stopped", {
				exitReason: budgetCheck.reason,
				endedAt: new Date(),
			});
			await appendRunEvent(runId, ++seq, "log", { message: budgetCheck.reason });
			return;
		}

		const args = parseJsonColumn<Record<string, string>>(run.args, {});
		const baseRef = run.baseRef ?? run.repo.defaultBranch;
		const lease =
			resumed === undefined
				? await leaseWorkspace({ repo: run.repo, baseRef, manifest: fullManifest, runId })
				: await parkedLease(run);
		workspaceId = lease.workspaceId;
		workspacePath = lease.workspacePath;

		await setRunStatus(runId, "running", {
			startedAt: run.startedAt ?? new Date(),
			workspaceId: lease.workspaceId,
			baseRef: lease.workspaceBaseRef,
			baseSha: lease.workspaceBaseSha,
		});

		// Opt-in while the sandbox is a spike (ARNOLD_SANDBOX=docker): the whole
		// `claude` process runs in a container shaped by the manifest's write scope.
		// A scope without a profile throws here, before anything runs. Built before
		// the prompt because the prepare checks run in the same profile.
		if (requiresSandbox(fullManifest.writeScope) && !sandboxEnabled()) {
			// The dispatcher refuses this before a run exists; this is the same rule at
			// the one place every execution passes through, for any caller that skips it.
			throw new ValidationError(
				`agent ${fullManifest.id} (${fullManifest.writeScope}) must run in the Docker sandbox, which is off (ARNOLD_SANDBOX=docker)`,
				{ agentId: fullManifest.id },
			);
		}
		let sandbox: { profile: SandboxProfile; claudeExecutable: string } | undefined;
		if (sandboxEnabled()) {
			const claudeExecutable = resolveClaudeExecutable();
			sandbox = {
				claudeExecutable,
				profile: profileFor({
					manifest: fullManifest,
					workspacePath: lease.workspacePath,
					mirrorPath: mirrorPathFor(run.repo.slug),
					claudeExecutable,
					repoSlug: run.repo.slug,
					remoteUrl: run.repo.remoteUrl,
				}),
			};
		}

		const rendered = await renderPrompt(fullManifest, args, lease.workspacePath);
		const { declaredTools } = rendered;
		const withFindings =
			fullManifest.trackFindings === true && run.repoId !== null
				? `${rendered.promptBody.trimEnd()}\n${await knownFindingsContext(run.repoId, run.agentId)}`
				: rendered.promptBody;

		// Context the agent would otherwise spend turns discovering (#75). Computed
		// before the artifact baseline, so files a check writes are not mistaken for
		// the agent's work.
		const prepared = await prepareContext({
			manifest: fullManifest,
			args,
			workspacePath: lease.workspacePath,
			defaultBranch: run.repo.defaultBranch,
			executeCheck:
				sandbox === undefined
					? hostCheckExecutor
					: sandboxCheckExecutor(sandbox.profile, runId),
		});
		const mayAsk = effectiveExecution(fullManifest, args) === "needs-human";
		const promptBody = [
			withFindings.trimEnd(),
			prepared.contextBlock,
			mayAsk ? questionInstructions() : "",
			resumed === undefined ? "" : resumeContext(resumed.exchanges),
		]
			.filter((section) => section !== "")
			.join("\n\n");
		if (fullManifest.prepare !== undefined) {
			await appendRunEvent(runId, ++seq, "log", {
				message: "prepared context",
				...prepared.contextSummary,
			});
		}
		const effectiveAllowList = intersectToolPatterns(
			fullManifest.tools.allowedTools,
			declaredTools,
		);
		const canUseTool = buildCanUseTool({
			manifest: fullManifest,
			workspacePath: lease.workspacePath,
			...(declaredTools === undefined ? {} : { declaredTools }),
			// Without it every push fails closed.
			defaultBranch: run.repo.defaultBranch,
			sandboxed: sandbox !== undefined,
		});

		// Taken before the loop, so collection can tell this run's files from the
		// ones the checkout already carried. A leased worktree is a real checkout:
		// example-repo tracks 51 files under .pr-loop/reports alone.
		// A resumed run keeps its first baseline, or what it wrote before asking
		// would count as pre-existing and never be collected.
		const artifactBaseline =
			resumed === undefined
				? await snapshotArtifacts(lease.workspacePath, fullManifest.artifactGlobs)
				: new Map(resumed.baseline);

		await appendRunEvent(runId, ++seq, "log", {
			message: `${resumed === undefined ? "leased" : "resumed in"} ${lease.workspacePath} at ${lease.workspaceBaseSha}`,
			allowedTools: effectiveAllowList,
			declaredTools,
			preexistingArtifactMatches: artifactBaseline.size,
		});

		// Wall clock: the SDK accepts an AbortController, so expiry aborts the
		// query rather than leaving a subprocess running while we stop reading it.
		const wallClockMs = Math.max(1, fullManifest.budget.maxWallClockMinutes) * 60_000;
		wallClockTimer = setTimeout(() => {
			wallClockExpired = true;
			inflight.abortController.abort();
		}, wallClockMs);

		const options: Options = {
			cwd: lease.workspacePath,
			// Which settings files the SDK is allowed to read, and the reason this
			// is not left at its default.
			//
			// Omitting it loads user, project AND local settings. The worktree is a
			// real checkout, so "local" means the target repo's own
			// .claude/settings.local.json — 54 pre-approved permissions in
			// example-repo, including Bash(git push *), Bash(git commit *) and
			// Bash(gh pr *). Those are consulted before canUseTool, so a repo could
			// pre-approve its way straight past the manifest's allow-list, which is
			// the one thing this console exists to prevent.
			//
			// "project" is kept because CLAUDE.md rides on the same switch, and an
			// agent that cannot read the repo's conventions gives worse answers.
			// That still loads .claude/settings.json, whose hooks run outside the
			// tool-permission path entirely — narrow this to [] once Phase 2 mounts
			// credentials per tier and the conventions can be injected another way.
			settingSources: ["project"],
			// Deliberately empty. The SDK approves anything matching `allowedTools`
			// *before* canUseTool runs, so passing the manifest's list here meant a
			// matched call skipped every check canUseTool makes beyond the pattern
			// itself: per-segment matching, redirection targets, the external-write
			// tier, the push check, deniedPaths. `Bash(gh issue edit*)`
			// pre-approved would carry `--title` and `--body` straight past all of
			// it. canUseTool applies the same allow-list as its rule 2, so nothing
			// the manifest grants is lost — it is just checked properly. The SDK
			// still approves some read-only commands on its own.
			allowedTools: [],
			permissionMode: fullManifest.tools.permissionMode,
			maxTurns: fullManifest.budget.maxTurns,
			// Removed from the model's tool list, not just refused when called: a
			// refused Agent call still costs a turn, and the tool's definition costs
			// tokens on every one (#75). canUseTool denies them as well.
			...(fullManifest.tools.disallowedTools === undefined
				? {}
				: { disallowedTools: fullManifest.tools.disallowedTools }),
			canUseTool,
			// The same gate again, ahead of the CLI's own auto-approval of commands
			// it judges read-only, which would otherwise never reach canUseTool.
			hooks: { PreToolUse: [{ hooks: [gateAsPreToolUseHook(canUseTool)] }] },
			abortController: inflight.abortController,
			...(fullManifest.model === undefined ? {} : { model: fullManifest.model }),
			...(fullManifest.effort === undefined ? {} : { effort: fullManifest.effort }),
			// Opt-in tracing. A plugin installed with `--scope local` is bound to the
			// checkout's own path, and a leased worktree never has that path, so
			// `mlflow autolog claude` alone traces nothing here. Naming the plugin
			// directory loads it explicitly. Its hooks run outside canUseTool, so
			// this is an operator setting, never a manifest one. Unset: no plugin.
			...(process.env.ARNOLD_TRACE_PLUGIN_DIR
				? { plugins: [{ type: "local", path: process.env.ARNOLD_TRACE_PLUGIN_DIR }] }
				: {}),
		};

		if (sandbox !== undefined) {
			options.spawnClaudeCodeProcess = dockerSpawner(sandbox.profile, runId);
			options.pathToClaudeCodeExecutable = sandbox.claudeExecutable;
		}

		let assistantText = (resumed?.exchanges ?? [])
			.map((exchange) => `${exchange.report}\n`)
			.join("");
		let finalMessageText = "";
		let resultWasError = false;
		// What earlier passes of this run already spent: a result's usage covers its
		// own query only, and the run's totals are all of them.
		let spentBefore = {
			cost: usageCostUsd,
			tokens: usageTokens,
			turns: usageTurns,
			classes: usageClasses,
		};

		const runPass = async (prompt: string, passOptions: Options): Promise<void> => {
			for await (const message of runQuery({ prompt, options: passOptions })) {
				seq += 1;
				const eventType = runEventTypeFor(message);
				await appendRunEvent(runId, seq, eventType, message);

				const text = messageText(message);
				if (text !== "") {
					assistantText += `${text}\n`;
					if (eventType === "assistant") finalMessageText = text;
				}

				const usage = resultUsage(message);
				if (usage !== undefined) {
					usageCostUsd = spentBefore.cost + usage.resultCostUsd;
					usageClasses = mergeUsageClasses(spentBefore.classes, usageByClass(message));
					usageTokens = spentBefore.tokens + usage.resultTokens;
					usageTurns = spentBefore.turns + usage.resultTurns;
					resultWasError = isErrorResult(message);
					// The result message's own text is the agent's final word when it
					// wrote one, which is what outcome parsing wants.
					if (text !== "") finalMessageText = text;
				}
			}
		};

		await runPass(promptBody, options);

		const asked = resumed?.exchanges.length ?? 0;
		let failureReason: string | undefined;
		// Park the run on the question its last pass ended with. True when it parked.
		const parkOnQuestion = async (): Promise<boolean> => {
			const question =
				mayAsk && !resultWasError && !wallClockExpired && !inflight.cancelRequested
					? parseQuestion(finalMessageText)
					: undefined;
			if (question === undefined) return false;
			if (asked >= MAX_QUESTIONS) {
				failureReason = `the agent asked again after ${MAX_QUESTIONS} answers, so the run fails instead of waiting`;
				await appendRunEvent(runId, ++seq, "log", {
					message: failureReason,
					failure: true,
				});
				resultWasError = true;
				return false;
			}
			clearTimeout(wallClockTimer);
			wallClockTimer = undefined;
			await recordUsage(["global", `agent:${run.agentId}`, `repo:${run.repo?.slug}`], {
				cost: usageCostUsd - ledgered.cost,
				tokens: usageTokens - ledgered.tokens,
			});
			usageRecorded = true;
			const state: ParkedState = {
				exchanges: [...(resumed?.exchanges ?? []), { question, report: finalMessageText }],
				baseline: [...artifactBaseline],
			};
			await appendRunEvent(runId, ++seq, "question", { message: question });
			// A stop that arrived while this was being written wins over the question.
			// From here a cancel goes through the row, so the write is conditional on it.
			inflightRuns.delete(runId);
			if (inflight.cancelRequested) return false;
			const { count } = await prisma.run.updateMany({
				where: { id: runId, status: "running" },
				data: {
					status: "awaiting_input",
					pendingQuestion: question,
					parkedState: stringifyJsonColumn(state),
					costUsd: usageCostUsd,
					tokens: usageTokens,
					numTurns: usageTurns,
				},
			});
			if (count === 1) publishRunStatus(runId, "awaiting_input");
			parked = count === 1;
			if (!parked) inflight.cancelRequested = true;
			return parked;
		};
		if (await parkOnQuestion()) return;

		// A stronger second pass, when a trigger fires (#75). Only after a pass that
		// ended cleanly and was not stopped: a failed or aborted first pass has not
		// produced a review to second-guess.
		const escalate = fullManifest.escalate;
		const decision = decideEscalation(escalate, {
			changedFiles: prepared.diff.files,
			diffLines: prepared.diff.lines,
			finalText: finalMessageText,
		});
		if (
			escalate !== undefined &&
			decision.escalate &&
			!resultWasError &&
			!wallClockExpired &&
			!inflight.cancelRequested
		) {
			await appendRunEvent(runId, ++seq, "log", {
				message: `escalating to ${escalate.model}`,
				reasons: decision.reasons,
				flagged: decision.flagged,
				firstPassCostUsd: usageCostUsd,
			});
			spentBefore = {
				cost: usageCostUsd,
				tokens: usageTokens,
				turns: usageTurns,
				classes: usageClasses,
			};
			const firstPassText = finalMessageText;
			try {
				await runPass(
					escalationPrompt(escalate, {
						reasons: decision.reasons,
						flagged: decision.flagged,
						firstReport: finalMessageText,
						changedFiles: prepared.diff.files,
						patch: prepared.diff.patch,
						...(fullManifest.outcome?.kind === "json-block"
							? { outcomeReasonCodes: fullManifest.reasonCodes ?? [] }
							: {}),
					}),
					{
						...options,
						model: escalate.model,
						maxTurns: escalate.maxTurns,
						...(escalate.effort === undefined ? {} : { effort: escalate.effort }),
					},
				);
			} catch (escalationFailure: unknown) {
				// The first pass is a finished review; a stopped or failed second one
				// must not discard it. A stop is the operator's or the clock's, and still
				// ends the run.
				if (wallClockExpired || inflight.cancelRequested) throw escalationFailure;
				await appendRunEvent(runId, ++seq, "log", {
					message: `the escalation pass failed: ${errorMessageOf(escalationFailure)}`,
					failure: true,
				});
				resultWasError = false;
				finalMessageText = firstPassText;
			}
		}

		// The escalation pass may be the one that has a question.
		if (await parkOnQuestion()) return;

		clearTimeout(wallClockTimer);
		wallClockTimer = undefined;

		// Collected on every exit path below, including a failed result: a report
		// written before the failure is still the most useful thing in the run.
		const artifactRows = await collectArtifacts(
			runId,
			lease.workspacePath,
			fullManifest.artifactGlobs,
			artifactBaseline,
		);
		// The run's edits as a patch Arnold can apply, so the agent never needs a git
		// write to hand them over (feature 3.2). Taken before the lease is released.
		if (fullManifest.writeScope === "working-tree") {
			const patchRow = await capturePatch(runId, lease.workspacePath, lease.workspaceBaseSha);
			if (patchRow !== undefined) artifactRows.push(patchRow);
		}
		const outcomeRows = await parseOutcome(
			runId,
			lease.workspacePath,
			fullManifest.outcome,
			finalMessageText,
		);
		for (const row of outcomeRows) {
			try {
				await recordFindings(runId, JSON.parse(row.payload));
			} catch {
				// An unreadable payload has no findings to record.
			}
		}
		// Declared order, so the manifest decides which argument's ticket leads:
		// work-order-scoper lists `ticketKey` before `issueText`, and the pasted
		// issue routinely cites other tickets.
		// An answer is the operator's word too: it can name the ticket the branch did not.
		const declaredArgValues = [
			...fullManifest.args.map((arg) => args[arg.name]),
			...(resumed?.exchanges ?? []).map((exchange) => exchange.answer),
		].filter((value): value is string => typeof value === "string");
		await recordProvenance(runId, lease.workspacePath, assistantText, declaredArgValues, {
			baseRef: lease.workspaceBaseRef,
			baseSha: lease.workspaceBaseSha,
			defaultBranch: run.repo.defaultBranch,
			remoteUrl: run.repo.remoteUrl,
		});
		// After the Notary, because it writes the branch and head columns from the
		// worktree, and a delivered branch is recorded over them. Only for a run that
		// finished its work: a cancelled, timed-out or failed run keeps its patch, and
		// half a review is never committed or fast-forwarded into the checkout.
		const onChanges = onChangesOf(fullManifest);
		if (
			onChanges !== "patch" &&
			!wallClockExpired &&
			!inflight.cancelRequested &&
			!resultWasError
		) {
			const delivery = await deliverRunChanges({
				mode: onChanges,
				runId,
				agentId: run.agentId,
				workspacePath: lease.workspacePath,
				baseRef: lease.workspaceBaseRef,
				baseSha: lease.workspaceBaseSha,
				localPath: run.repo.localPath ?? undefined,
			});
			if (delivery !== undefined) {
				await appendRunEvent(runId, ++seq, "log", {
					message: "delivered changes",
					...delivery,
				});
			}
		}
		// The agent's own state files, onto the default branch (DECISIONS #37). The same
		// condition as a delivery: half a plan is not pushed.
		if (
			fullManifest.mainBookkeeping !== undefined &&
			!wallClockExpired &&
			!inflight.cancelRequested &&
			!resultWasError
		) {
			const target = pushTargetOf(run.repo.remoteUrl);
			const landed =
				target === undefined
					? {
							pushed: false,
							files: [],
							note: `cannot push to ${run.repo.remoteUrl}: only GitHub and local remotes are supported`,
						}
					: await pushBookkeeping({
							workspacePath: lease.workspacePath,
							mirrorPath: mirrorPathFor(run.repo.slug),
							baseSha: lease.workspaceBaseSha,
							grantedPaths: fullManifest.mainBookkeeping.paths,
							target,
							token: pushTokenFor(run.repo.slug),
							defaultBranch: run.repo.defaultBranch,
							message: bookkeepingMessage(run.agentId, runId),
							identity: arnoldCommitIdentity(),
						});
			if (landed !== undefined) {
				await appendRunEvent(runId, ++seq, "log", {
					message: landed.pushed
						? `pushed bookkeeping to ${run.repo.defaultBranch}: ${landed.files.join(", ")}`
						: `bookkeeping not pushed: ${landed.note}`,
					...landed,
				});
			}
		}
		if (!usageRecorded) {
			await recordUsage(["global", `agent:${run.agentId}`, `repo:${run.repo.slug}`], {
				cost: usageCostUsd - ledgered.cost,
				tokens: usageTokens - ledgered.tokens,
			});
			usageRecorded = true;
		}

		await appendRunEvent(runId, ++seq, "log", {
			message: `collected ${artifactRows.length} artifact(s), recorded ${outcomeRows.length} outcome(s)`,
			costUsd: usageCostUsd,
			tokens: usageTokens,
			usageByClass: usageClasses,
		});

		if (wallClockExpired) {
			await setRunStatus(runId, "timed_out", {
				endedAt: new Date(),
				costUsd: usageCostUsd,
				tokens: usageTokens,
				numTurns: usageTurns,
				exitReason: `wall clock limit of ${fullManifest.budget.maxWallClockMinutes} minute(s) reached`,
			});
			return;
		}
		if (inflight.cancelRequested) {
			await setRunStatus(runId, "cancelled", {
				endedAt: new Date(),
				costUsd: usageCostUsd,
				tokens: usageTokens,
				numTurns: usageTurns,
				exitReason: "cancelled by operator",
			});
			return;
		}
		await setRunStatus(runId, resultWasError ? "failed" : "succeeded", {
			endedAt: new Date(),
			costUsd: usageCostUsd,
			tokens: usageTokens,
			numTurns: usageTurns,
			exitReason: resultWasError
				? (failureReason ?? "the SDK reported an error result")
				: null,
		});
	} catch (caught: unknown) {
		const reason = errorMessageOf(caught);
		await appendRunEvent(runId, ++seq, "log", { message: reason, failure: true }).catch(
			(loggingFailure: unknown) => {
				console.error(
					`[arnold] could not persist failure event for ${runId}`,
					loggingFailure,
				);
			},
		);
		// An abort is either the wall clock or the operator; neither is a failure.
		const abortedStatus = wallClockExpired
			? "timed_out"
			: inflight.cancelRequested
				? "cancelled"
				: undefined;
		const status =
			abortedStatus !== undefined && isAbortError(caught) ? abortedStatus : "failed";
		const spent = usageCostUsd > 0 || usageTokens > 0;
		const unledgered = usageCostUsd > ledgered.cost || usageTokens > ledgered.tokens;
		if (unledgered && !usageRecorded) {
			usageRecorded = true;
			// Spend only starts after the repo check, but the type cannot know that.
			const scopes = ["global", `agent:${run.agentId}`];
			if (run.repo !== null) scopes.push(`repo:${run.repo.slug}`);
			await recordUsage(scopes, {
				cost: usageCostUsd - ledgered.cost,
				tokens: usageTokens - ledgered.tokens,
			}).catch((ledgerFailure: unknown) => {
				console.error(
					`[arnold] could not record usage for failed run ${runId}`,
					ledgerFailure,
				);
			});
		}
		const usageColumns = spent
			? { costUsd: usageCostUsd, tokens: usageTokens, numTurns: usageTurns }
			: {};
		await setRunStatus(runId, status, {
			endedAt: new Date(),
			exitReason: reason,
			...usageColumns,
		}).catch((statusFailure: unknown) => {
			console.error(`[arnold] could not write terminal status for ${runId}`, statusFailure);
		});
	} finally {
		if (wallClockTimer !== undefined) clearTimeout(wallClockTimer);
		inflightRuns.delete(runId);
		// A parked run keeps its worktree: the next pass works in it.
		if (workspaceId !== undefined && !parked) {
			await releaseOwnWorkspace(runId, workspaceId).catch((releaseFailure: unknown) => {
				console.error(
					`[arnold] releasing workspace ${workspaceId} for run ${runId} failed (path ${workspacePath})`,
					releaseFailure,
				);
			});
		}
		// Last resort. If any path above failed to write a terminal status, the run
		// would otherwise sit in "running" forever and pin its budget.
		const finalRow = await prisma.run
			.findUnique({ where: { id: runId }, select: { status: true } })
			.catch(() => null);
		if (!parked && finalRow !== null && !isTerminalStatus(finalRow.status)) {
			await setRunStatus(runId, "failed", {
				endedAt: new Date(),
				exitReason: "run ended without writing a terminal status",
			}).catch(() => undefined);
		}
	}
}

/** Release a worktree only while this run holds it: a lost one may be another run's by now. */
async function releaseOwnWorkspace(runId: string, workspaceId: string): Promise<void> {
	const row = await prisma.workspace.findUnique({ where: { id: workspaceId } });
	if (row?.leasedByRun === runId) await releaseWorkspace(workspaceId);
}

/**
 * The worktree a parked run left behind. Anything else — gone from disk, or no
 * longer leased to this run — means its edits cannot be trusted, so it fails.
 */
async function parkedLease(run: Run): Promise<WorkspaceLease> {
	const row =
		run.workspaceId === null
			? null
			: await prisma.workspace.findUnique({ where: { id: run.workspaceId } });
	if (
		row === null ||
		row.state !== "leased" ||
		row.leasedByRun !== run.id ||
		!existsSync(row.path) ||
		run.baseRef === null ||
		run.baseSha === null
	) {
		throw new WorkspaceError(
			`run ${run.id} cannot be resumed: its worktree is gone or no longer its own`,
			{ runId: run.id, workspaceId: run.workspaceId },
		);
	}
	return {
		workspaceId: row.id,
		workspacePath: row.path,
		workspaceBaseRef: run.baseRef,
		workspaceBaseSha: run.baseSha,
	};
}

/**
 * Ask a run to stop. Aborts the SDK query when the run is in this process;
 * otherwise it marks the row, which ends a parked run or stops a queued one from
 * starting, and hands back the worktree a parked run was holding.
 */
export async function cancelRun(runId: string): Promise<void> {
	const inflight = inflightRuns.get(runId);
	if (inflight !== undefined) {
		inflight.cancelRequested = true;
		inflight.abortController.abort();
		// The loop's own exit path writes the terminal status, so it can record
		// the usage the run had already accrued.
		return;
	}
	const row = await prisma.run.findUnique({
		where: { id: runId },
		select: { status: true, workspaceId: true, parkedState: true },
	});
	if (row === null || isTerminalStatus(row.status)) return;
	const { count } = await prisma.run.updateMany({
		where: { id: runId, status: row.status },
		data: {
			status: "cancelled",
			endedAt: new Date(),
			pendingQuestion: null,
			exitReason:
				row.parkedState === null
					? "cancelled by operator before it started"
					: "cancelled by operator after it asked a question",
		},
	});
	// The run moved on while it was being read: look again.
	if (count !== 1) return cancelRun(runId);
	publishRunStatus(runId, "cancelled");
	if (row.parkedState !== null && row.workspaceId !== null) {
		await releaseOwnWorkspace(runId, row.workspaceId);
	}
}
