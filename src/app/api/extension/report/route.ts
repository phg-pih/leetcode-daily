import { NextRequest, NextResponse } from "next/server";
import { leetcodeSessionExpiry } from "@/lib/leetcode";
import { CORS, secretMatches, resolveExtensionUser } from "@/lib/extension-auth";
import { recordRun, type AttemptLog } from "@/lib/report";

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

// Everything here arrives from the extension. Clip it all: an error string can
// carry a whole HTML page, and none of it should be trusted for size or type.
const clip = (v: unknown, max = 500): string | undefined =>
  v == null || v === "" ? undefined : String(v).slice(0, max);

function parseAttempts(raw: unknown): AttemptLog[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 30).map((a) => ({
    topicId: Number(a?.topicId) || 0,
    title: clip(a?.title, 200) ?? "",
    langTags: Number(a?.langTags) || 0,
    status: clip(a?.status, 50) ?? "unknown",
    error: clip(a?.error),
  }));
}

// The extension's equivalent of the end of a cron run: one Submission row and
// one Telegram message, built by the same code the cron uses.
export async function POST(req: NextRequest) {
  if (!secretMatches(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: CORS });
  }

  const body = await req.json().catch(() => null);
  const problem = body?.problem;
  const result = body?.result;
  if (!problem?.slug || !problem?.title || !result?.status) {
    return NextResponse.json({ error: "Missing problem or result" }, { status: 400, headers: CORS });
  }

  const user = await resolveExtensionUser();
  if ("error" in user) {
    return NextResponse.json({ error: user.error }, { status: 409, headers: CORS });
  }

  const recorded = await recordRun({
    user,
    problem: {
      slug: clip(problem.slug, 200)!,
      title: clip(problem.title, 200)!,
      difficulty: clip(problem.difficulty, 20) ?? "",
    },
    result: {
      status: clip(result.status, 50)!,
      runtime: clip(result.runtime, 50),
      memory: clip(result.memory, 50),
      error: clip(result.error),
    },
    attempts: parseAttempts(body.attempts),
    submitted: Math.max(0, Number(body.submitted) || 0),
    session: user.lcSession,
    expiresAt: user.lcSessionExpiresAt ?? (user.lcSession ? leetcodeSessionExpiry(user.lcSession) : null),
    via: "browser extension",
  });

  return NextResponse.json({ ok: true, ...recorded }, { headers: CORS });
}
