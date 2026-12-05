import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  fetchDailyProblem,
  getQuestionId,
  fetchCommunitySolutions,
  fetchCommunitySolutionDetail,
  extractCode,
  rankSolutions,
  countLanguageTags,
} from "@/lib/leetcode";
import { CORS, secretMatches, resolveExtensionUser } from "@/lib/extension-auth";
import { utcDayStart, type AttemptLog } from "@/lib/report";

// Fetching and extracting up to 10 write-ups is a handful of GraphQL calls.
export const maxDuration = 60;

const QUEUE_SIZE = 10;

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

// Today's work for the browser extension. LeetCode's Cloudflare challenge
// blocks /submit/ and /check/ from servers but not GraphQL, so the server still
// does everything GraphQL can — finding the problem, ranking community
// solutions, extracting their code — and leaves only the two blocked calls to
// the browser. Extraction stays here so there is one implementation of it.
export async function GET(req: NextRequest) {
  if (!secretMatches(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: CORS });
  }

  const user = await resolveExtensionUser();
  if ("error" in user) {
    return NextResponse.json({ error: user.error }, { status: 409, headers: CORS });
  }

  let problem;
  try {
    problem = await fetchDailyProblem();
  } catch (err) {
    return NextResponse.json({ error: `Failed to fetch daily problem: ${err}` }, { status: 502, headers: CORS });
  }

  const accepted = await db.submission.findFirst({
    where: { userId: user.id, problemSlug: problem.slug, status: "accepted", date: { gte: utcDayStart() } },
    select: { id: true },
  });
  // ?force=1 mirrors the cron's override, for re-running a day by hand.
  if (accepted && req.nextUrl.searchParams.get("force") !== "1") {
    return NextResponse.json({ done: true, problem }, { headers: CORS });
  }

  try {
    const questionId = await getQuestionId(problem.slug);
    const ranked = rankSolutions(await fetchCommunitySolutions(problem.slug, "javascript", QUEUE_SIZE));

    const queue: { topicId: number; title: string; langTags: number; code: string }[] = [];
    const skipped: AttemptLog[] = [];
    for (const solution of ranked) {
      const label = { topicId: solution.node.topicId, title: solution.node.title, langTags: countLanguageTags(solution) };
      const code = extractCode(await fetchCommunitySolutionDetail(solution.node.topicId));
      if (code) queue.push({ ...label, code });
      else skipped.push({ ...label, status: "skipped", error: "No JavaScript code block found" });
    }

    return NextResponse.json({ done: false, problem: { ...problem, questionId }, queue, skipped }, { headers: CORS });
  } catch (err) {
    return NextResponse.json({ error: `Failed to build the solution queue: ${err}` }, { status: 502, headers: CORS });
  }
}
