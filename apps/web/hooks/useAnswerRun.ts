/**
 * Purpose: POST /api/runs/[runId]/answer and reflect the result. A refusal (held
 * tier, spent budget) leaves the run parked, so the typed answer is kept and the
 * route's message is shown verbatim.
 */

"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import type { ApiErrorBody } from "@/components/types";

export function useAnswerRun(answerRunRunId: string): {
	answerRunPending: boolean;
	answerRunError: string | undefined;
	answerRunSubmit: (answer: string) => Promise<boolean>;
} {
	const router = useRouter();
	const [answerRunPending, setAnswerRunPending] = useState(false);
	const [answerRunError, setAnswerRunError] = useState<string | undefined>(undefined);

	const answerRunSubmit = useCallback(
		async (answer: string) => {
			setAnswerRunPending(true);
			setAnswerRunError(undefined);
			try {
				const response = await fetch(
					`/api/runs/${encodeURIComponent(answerRunRunId)}/answer`,
					{
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ answer }),
					},
				);
				if (!response.ok) {
					const body = (await response.json().catch(() => undefined)) as
						ApiErrorBody | undefined;
					setAnswerRunError(body?.error ?? `Answer failed with HTTP ${response.status}.`);
					return false;
				}
				router.refresh();
				return true;
			} catch (error) {
				setAnswerRunError(
					error instanceof Error ? error.message : "Answer request failed.",
				);
				return false;
			} finally {
				setAnswerRunPending(false);
			}
		},
		[answerRunRunId, router],
	);

	return { answerRunPending, answerRunError, answerRunSubmit };
}
