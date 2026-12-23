/**
 * Purpose: POST /api/runs/[runId]/answer. Answers the question a run is parked on.
 *
 * Whether the run has a question, and whether it may start again, are core's
 * calls: answerRun owns both, and its refusals come back through errorResponse.
 */

import { answerRun } from "@arnold/core";
import { errorResponse, fail, ok } from "@/lib/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request, { params }: { params: Promise<{ runId: string }> }) {
	const { runId } = await params;
	const body = (await request.json().catch(() => undefined)) as { answer?: unknown } | undefined;
	if (typeof body?.answer !== "string") {
		return fail('the body must be {"answer": "..."}', 400);
	}

	try {
		await answerRun(runId, body.answer);
		return ok({ ok: true });
	} catch (err) {
		return errorResponse(err);
	}
}
