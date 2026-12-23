/**
 * Purpose: show the question a run is parked on, and take the answer. Sending it
 * starts a new pass of the same run in the same worktree (feature 3.1).
 */

"use client";

import { useState } from "react";
import { Button, Textarea } from "@heroui/react";
import { MessageCircleQuestion } from "lucide-react";
import { RunStatusChip } from "@/components/badges";
import type { RunStatus } from "@/components/types";
import { useAnswerRun } from "@/hooks/useAnswerRun";

export function PendingQuestionCallout({
	pendingQuestionRunId,
	pendingQuestionText,
	pendingQuestionStatus,
}: {
	pendingQuestionRunId: string;
	pendingQuestionText: string;
	pendingQuestionStatus: RunStatus;
}) {
	const [answerDraft, setAnswerDraft] = useState("");
	const { answerRunPending, answerRunError, answerRunSubmit } =
		useAnswerRun(pendingQuestionRunId);

	return (
		<section className="rounded-large border border-warning-400 bg-warning-50/10 p-4">
			<header className="mb-2 flex flex-wrap items-center gap-2">
				<MessageCircleQuestion className="h-4 w-4 text-warning" />
				<h2 className="text-sm font-semibold text-warning-600">The agent is asking</h2>
				<RunStatusChip runStatus={pendingQuestionStatus} />
			</header>

			<blockquote className="whitespace-pre-wrap border-l-2 border-warning-400 pl-3 text-sm text-foreground">
				{pendingQuestionText}
			</blockquote>

			<form
				className="mt-3 flex flex-col items-start gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					void answerRunSubmit(answerDraft).then((sent) => {
						if (sent) setAnswerDraft("");
					});
				}}
			>
				<Textarea
					aria-label="Your answer"
					placeholder="Your answer"
					minRows={2}
					value={answerDraft}
					onValueChange={setAnswerDraft}
				/>
				<Button
					type="submit"
					size="sm"
					color="warning"
					isLoading={answerRunPending}
					isDisabled={answerDraft.trim() === ""}
				>
					Answer and continue
				</Button>
				{answerRunError ? (
					<p className="text-xs text-danger">{answerRunError}</p>
				) : undefined}
			</form>

			<p className="mt-3 text-xs text-default-500">
				The run keeps its worktree and waits. Nothing is being spent until you answer;
				cancel it to give the worktree back.
			</p>
		</section>
	);
}
