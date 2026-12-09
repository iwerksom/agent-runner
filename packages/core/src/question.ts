/**
 * Purpose: how a `needs-human` run asks its operator something, and what the next
 * pass is told once it is answered (feature 3.1, #26).
 *
 * The agent asks by ending its pass with a marker line. Arnold parks the run at
 * `awaiting_input`, keeps its worktree, and on an answer starts a new pass in that
 * worktree with the question, the answer and the agent's own report in the prompt.
 * Nothing resumes a model session: a sandboxed run's transcript dies with its
 * container, and a prompt is something every harness can take (DECISIONS #36).
 */

import { parseJsonColumn } from "./json.js";

export const QUESTION_MARKER = "ARNOLD-QUESTION:";

/** How often one run may stop to ask. An agent past this is looping, not asking. */
export const MAX_QUESTIONS = 5;

export const MAX_ANSWER_CHARS = 8000;

/** One question and, once the operator has replied, its answer. */
export type Exchange = {
	question: string;
	/** The agent's final message of the pass that asked, question included. */
	report: string;
	answer?: string;
};

/** What a run carries across a park: JSON in `Run.parkedState`. */
export type ParkedState = {
	exchanges: Exchange[];
	/** The artifact baseline of the first pass, as [path, mtimeMs] pairs. */
	baseline: [string, number][];
};

export function readParkedState(column: string | null | undefined): ParkedState | undefined {
	const parsed = parseJsonColumn<Partial<ParkedState> | null>(column, null);
	if (parsed === null || !Array.isArray(parsed.exchanges) || !Array.isArray(parsed.baseline)) {
		return undefined;
	}
	return { exchanges: parsed.exchanges, baseline: parsed.baseline };
}

/**
 * The question a pass ended on, or undefined. The last line that starts with the
 * marker counts, and everything after it belongs to the question. A marker in the
 * middle of a line is prose about the marker, not a question.
 */
export function parseQuestion(finalText: string): string | undefined {
	const lines = finalText.split("\n");
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index] ?? "";
		if (!line.startsWith(QUESTION_MARKER)) continue;
		const question = [line.slice(QUESTION_MARKER.length), ...lines.slice(index + 1)]
			.join("\n")
			.trim();
		return question === "" ? undefined : question;
	}
	return undefined;
}

/** Appended to the prompt of an agent that may ask. */
export function questionInstructions(): string {
	return [
		"## Asking the operator",
		"",
		"This run is not interactive. Wherever these instructions say to stop and ask, end your",
		`final message with a line that starts with \`${QUESTION_MARKER}\` followed by the question,`,
		"then stop. Say what you need and what the choices are. Arnold keeps the worktree as you",
		"leave it and starts you again with the answer.",
	].join("\n");
}

/** Appended to the prompt of a resumed pass: what was asked, answered and already done. */
export function resumeContext(exchanges: readonly Exchange[]): string {
	const sections = exchanges.flatMap((exchange, index) => [
		`### Question ${index + 1}`,
		"",
		"Your final message when you stopped:",
		"",
		exchange.report.trim(),
		"",
		"The operator's answer:",
		"",
		(exchange.answer ?? "").trim(),
		"",
	]);
	return [
		"## Earlier in this run",
		"",
		"You have already worked on this and stopped to ask. The worktree holds your edits and",
		"commits as you left them. Check the current state, do not repeat finished work, and",
		"carry on from the answer.",
		"",
		...sections,
	].join("\n");
}
