/**
 * Purpose: check the park, answer and resume path of a `needs-human` run, and that a
 * finished run's bookkeeping is pushed (feature 3.1, #26), end to end, with a stand-in for the SDK's `query` and a temporary
 * database. No model is called and nothing is spent.
 *
 * Kept apart from `smoke.ts` because that one needs no database and this one
 * creates one. Run: pnpm smoke:resume
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(os.tmpdir(), "arnold-smoke-resume-"));
process.env.DATABASE_URL = `file:${root}/smoke.db`;
process.env.ARNOLD_WORKSPACE_ROOT = path.join(root, "ws");
process.env.ARNOLD_ARTIFACT_ROOT = path.join(root, "art");
delete process.env.ARNOLD_SANDBOX;

let failures = 0;
function check(label: string, condition: boolean, detail?: string): void {
	if (!condition) failures += 1;
	console.log(
		`  ${condition ? "ok  " : "FAIL"}  ${label}${condition || detail === undefined ? "" : `\n        ${detail}`}`,
	);
}

try {
	execFileSync("npx", ["--no-install", "prisma", "db", "push", "--skip-generate"], {
		cwd: path.resolve(import.meta.dirname, "../packages/core"),
		stdio: "ignore",
	});
	const { prisma, runAgent, answerRun, cancelRun } =
		await import("../packages/core/src/index.js");
	const { manifest: analyzer } = await import("../registry/example-repo/pr-loop-analyzer.js");

	const checkout = path.join(root, "co");
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
	mkdirSync(path.join(checkout, ".pr-loop"), { recursive: true });
	git("init", "-q", "-b", "main");
	writeFileSync(path.join(checkout, ".pr-loop/PR-1.md"), "log\n");
	git("add", "-A");
	git("commit", "-q", "-m", "base");

	const manifest = {
		...analyzer,
		id: "resume-smoke",
		execution: "needs-human",
		unattendedIfArgs: [],
		writeScope: "artifacts",
		artifactGlobs: [".pr-loop/reports/PR-*.md"],
	};
	const repo = await prisma.repo.create({
		data: { slug: "resume-smoke", name: "r", remoteUrl: checkout, localPath: checkout },
	});
	await prisma.agent.create({
		data: {
			id: "resume-smoke",
			name: "r",
			description: "d",
			kind: "command",
			writeScope: "artifacts",
			execution: "needs-human",
			scopeEnforcement: "manifest",
			promptSource: "console",
			manifest: JSON.stringify(manifest),
		},
	});

	const prompts: string[] = [];
	const fake = (text: string, cost: number, write?: string) =>
		async function* ({ prompt, options }: { prompt: string; options: { cwd?: string } }) {
			prompts.push(prompt);
			if (write !== undefined && options.cwd !== undefined) {
				mkdirSync(path.dirname(path.join(options.cwd, write)), { recursive: true });
				writeFileSync(path.join(options.cwd, write), "report\n");
			}
			yield { type: "assistant", message: { content: [{ type: "text", text }] } };
			yield {
				type: "result",
				subtype: "success",
				result: text,
				total_cost_usd: cost,
				num_turns: 2,
				usage: { input_tokens: 10, output_tokens: 5 },
			};
		};
	// The fake stands in for the SDK's `query`, whose message type it does not copy.
	const queryOf = (f: unknown) =>
		f as Parameters<typeof runAgent>[1] extends infer O
			? O extends { runQuery?: infer Q }
				? Q
				: never
			: never;
	const newRun = () =>
		prisma.run.create({
			data: {
				agentId: "resume-smoke",
				repoId: repo.id,
				status: "queued",
				args: JSON.stringify({ prNumber: "1" }),
				baseRef: "main",
			},
		});
	const load = async (id: string) => {
		const run = await prisma.run.findUniqueOrThrow({ where: { id } });
		const workspace =
			run.workspaceId === null
				? null
				: await prisma.workspace.findUnique({ where: { id: run.workspaceId } });
		return { run, workspaceState: workspace?.state };
	};
	const ledgerTotal = async () =>
		(await prisma.ledger.findMany({ where: { scope: "global" } })).reduce(
			(sum, row) => sum + row.costUsd,
			0,
		);

	console.log("\n[1] a question parks the run and keeps its worktree");
	const a = await newRun();
	await runAgent(a.id, {
		runQuery: queryOf(
			fake("A draft.\nARNOLD-QUESTION: which ticket?", 0.25, ".pr-loop/reports/PR-1.md"),
		),
	});
	let seen = await load(a.id);
	check(
		"awaiting_input with the question",
		seen.run.status === "awaiting_input" && seen.run.pendingQuestion === "which ticket?",
	);
	check("the worktree stays leased", seen.workspaceState === "leased");
	check("the pass's cost is in the ledger once", (await ledgerTotal()) === 0.25);
	check("the prompt tells the agent how to ask", (prompts[0] ?? "").includes("ARNOLD-QUESTION"));

	console.log("\n[2] an answer carries the same run on");
	await answerRun(a.id, "   ").then(
		() => check("a blank answer is refused", false),
		() => check("a blank answer is refused", true),
	);
	let started = 0;
	const both = await Promise.allSettled([
		answerRun(a.id, "PROJ-7", { start: () => (started += 1) }),
		answerRun(a.id, "PROJ-8", { start: () => (started += 1) }),
	]);
	check(
		"two answers at once start one pass",
		started === 1 && both.filter((r) => r.status === "fulfilled").length === 1,
	);
	await runAgent(a.id, { runQuery: queryOf(fake("Done.", 0.5)) });
	seen = await load(a.id);
	check(
		"the run succeeds with both passes' cost",
		seen.run.status === "succeeded" && seen.run.costUsd === 0.75,
	);
	check("the ledger holds each pass once", (await ledgerTotal()) === 0.75);
	check(
		"the second prompt has the question and the answer",
		(prompts[1] ?? "").includes("which ticket?") && /PROJ-[78]/.test(prompts[1] ?? ""),
	);
	check("the answer's ticket is recorded", (seen.run.ticketKeys ?? "").includes("PROJ-"));
	const artifacts = await prisma.artifact.findMany({ where: { runId: a.id } });
	check(
		"the report written before the question is collected",
		artifacts.some((row) => row.path === ".pr-loop/reports/PR-1.md"),
	);
	check("the worktree is given back", seen.workspaceState !== "leased");
	await answerRun(a.id, "again").then(
		() => check("a finished run cannot be answered", false),
		() => check("a finished run cannot be answered", true),
	);

	console.log("\n[3] cancelling, a lost worktree and the question limit");
	const b = await newRun();
	await runAgent(b.id, { runQuery: queryOf(fake("ARNOLD-QUESTION: go on?", 0.1)) });
	await cancelRun(b.id);
	seen = await load(b.id);
	check(
		"cancelling a parked run gives its worktree back",
		seen.run.status === "cancelled" && seen.workspaceState === "idle",
	);

	const c = await newRun();
	await runAgent(c.id, { runQuery: queryOf(fake("ARNOLD-QUESTION: go on?", 0.1)) });
	const parked = await load(c.id);
	const lost = await prisma.workspace.findUniqueOrThrow({
		where: { id: parked.run.workspaceId ?? "" },
	});
	rmSync(lost.path, { recursive: true, force: true });
	await answerRun(c.id, "yes", { start: () => undefined });
	await runAgent(c.id, { runQuery: queryOf(fake("Done.", 0.5)) });
	seen = await load(c.id);
	check(
		"a run whose worktree is gone fails, and adds no spend",
		seen.run.status === "failed" && seen.run.costUsd === 0.1,
	);

	const d = await newRun();
	for (let round = 0; round <= 5; round += 1) {
		await runAgent(d.id, { runQuery: queryOf(fake("ARNOLD-QUESTION: again?", 0.01)) });
		if ((await load(d.id)).run.status !== "awaiting_input") break;
		await answerRun(d.id, "yes", { start: () => undefined });
	}
	seen = await load(d.id);
	check(
		"a sixth question fails the run with its own reason",
		seen.run.status === "failed" && (seen.run.exitReason ?? "").includes("asked again after 5"),
	);

	console.log("\n[4] a failed restart returns the question");
	const e = await newRun();
	await runAgent(e.id, { runQuery: queryOf(fake("ARNOLD-QUESTION: ok?", 0.1)) });
	await answerRun(e.id, "yes", {
		start: () => {
			throw new Error("no worker");
		},
	}).then(
		() => check("a failed start is reported", false),
		() => check("a failed start is reported", true),
	);
	seen = await load(e.id);
	check(
		"the run is back at awaiting_input with its question",
		seen.run.status === "awaiting_input" && seen.run.pendingQuestion === "ok?",
	);

	console.log("\n[5] a run's bookkeeping is pushed by Arnold, only when the run succeeded");
	const remote = path.join(root, "remote.git");
	execFileSync("git", ["clone", "-q", "--bare", checkout, remote]);
	const remoteLog = () =>
		execFileSync("git", ["-C", remote, "log", "--format=%s", "--name-only", "main"]).toString();
	const keeper = {
		...manifest,
		id: "bookkeeping-smoke",
		execution: "unattended",
		mainBookkeeping: { paths: [".pr-loop/reports/**"] },
	};
	const keeperRepo = await prisma.repo.create({
		data: { slug: "bookkeeping-smoke", name: "b", remoteUrl: remote, localPath: checkout },
	});
	await prisma.agent.create({
		data: {
			id: keeper.id,
			name: "b",
			description: "d",
			kind: "command",
			writeScope: "artifacts",
			execution: "unattended",
			scopeEnforcement: "manifest",
			promptSource: "console",
			manifest: JSON.stringify(keeper),
		},
	});
	const keeperRun = async (query: unknown) => {
		const run = await prisma.run.create({
			data: {
				agentId: keeper.id,
				repoId: keeperRepo.id,
				status: "queued",
				args: JSON.stringify({ prNumber: "1" }),
				baseRef: "main",
			},
		});
		await runAgent(run.id, { runQuery: queryOf(query) });
		const events = await prisma.runEvent.findMany({ where: { runId: run.id, type: "log" } });
		return {
			status: (await load(run.id)).run.status,
			logged: events.map((row) => row.payload).join("\n"),
		};
	};
	const failing = fake("Out of turns.", 0.01, ".pr-loop/reports/PR-8.md");
	const failed = await keeperRun(async function* (input: Parameters<ReturnType<typeof fake>>[0]) {
		for await (const message of failing(input)) {
			yield message.type === "result"
				? { ...message, subtype: "error_max_turns", is_error: true }
				: message;
		}
	});
	check(
		"a failed run pushes nothing",
		failed.status === "failed" && !remoteLog().includes("PR-8.md"),
		failed.status,
	);
	const kept = await keeperRun(fake("Done.", 0.01, ".pr-loop/reports/PR-9.md"));
	check(
		"a run that succeeded has its files on the remote's default branch, and says so",
		kept.status === "succeeded" &&
			/chore\(bookkeeping-smoke\): record run \S+ \[skip ci\]\n\n\.pr-loop\/reports\/PR-9\.md/.test(
				remoteLog(),
			) &&
			kept.logged.includes("pushed bookkeeping to main"),
		`${kept.status}\n${kept.logged}\n${remoteLog()}`,
	);

	await prisma.$disconnect();
} finally {
	rmSync(root, { recursive: true, force: true });
}

console.log(
	failures === 0 ? "\nAll resume checks passed.\n" : `\n${failures} resume check(s) failed.\n`,
);
process.exit(failures === 0 ? 0 : 1);
