import { db } from "@/lib/db";
import { leetcodeSessionExpiry } from "@/lib/leetcode";
import { notifyUser, escapeHtml, sessionWarning } from "@/lib/notify";

// Warn this many days before LEETCODE_SESSION expires. The cookie lasts ~2
// weeks, so a few days is enough notice to re-sync without a run ever failing.
const SESSION_WARN_DAYS = 3;

export type AttemptLog = {
  topicId: number;
  title: string;
  langTags: number;
  status: string;
  error?: string;
};

export type RunResult = { status: string; runtime?: string; memory?: string; error?: string };

// One run's outcome, whoever ran it: the server cron or the browser extension.
// Both must leave the same trace (a Submission row, one Telegram message) so
// the dashboard and the notifications don't care which path did the work.
export async function recordRun(opts: {
  user: { id: string; notifications: { type: string; target: string; enabled: boolean }[] };
  problem: { slug: string; title: string; difficulty: string };
  result: RunResult;
  attempts: AttemptLog[];
  submitted: number;
  // The session to judge expiry by, and its authoritative expiry if known.
  session: string | null;
  expiresAt: Date | null;
  via?: string;
}) {
  const { user, problem, result, attempts, submitted, session, expiresAt, via } = opts;

  await db.submission.create({
    data: {
      userId: user.id,
      problemSlug: problem.slug,
      problemTitle: problem.title,
      status: result.status,
      runtime: result.runtime,
      memory: result.memory,
      error: result.error,
    },
  });

  // Always notify the user — both success and failure
  const isAccepted = result.status === "accepted";
  const emoji = isAccepted ? "✅" : "❌";
  const title = escapeHtml(problem.title);
  const viaLine = via ? `\n<b>Via:</b> ${escapeHtml(via)}` : "";
  const message = isAccepted
    ? `${emoji} <b>LeetCode Daily Accepted!</b>\n<b>Problem:</b> ${title} (${escapeHtml(problem.difficulty)})\n<b>Runtime:</b> ${escapeHtml(String(result.runtime ?? ""))}\n<b>Memory:</b> ${escapeHtml(String(result.memory ?? ""))}\n<b>Attempt:</b> ${submitted} of ${attempts.length} tried${viaLine}`
    : `${emoji} <b>LeetCode Daily Failed</b>\n<b>Problem:</b> ${title}\n<b>Status:</b> ${escapeHtml(String(result.status))}\n<b>Tried:</b> ${submitted}/${attempts.length} solution(s)${result.error ? `\n<b>Error:</b> ${escapeHtml(String(result.error))}` : ""}${viaLine}`;

  // Warn on whichever expiry comes first. The column slides a fresh 14 days on
  // every rotation, so on its own it would never cross the threshold and the
  // warning could never fire; the payload's refreshed_at doesn't move, so if
  // LeetCode measures the cookie's age from there instead, the session dies on
  // the payload date with the column still claiming a week left. Taking the
  // earlier of the two costs a harmless early warning if the header governs,
  // and is the only notice at all if the payload does. Normally quiet: browsing
  // LeetCode while logged in reissues the cookie, and the extension syncs it.
  const payloadExpiry = session ? leetcodeSessionExpiry(session) : null;
  const warnFrom =
    expiresAt && payloadExpiry
      ? new Date(Math.min(expiresAt.getTime(), payloadExpiry.getTime()))
      : expiresAt ?? payloadExpiry;

  const warning = sessionWarning(warnFrom, SESSION_WARN_DAYS);
  const notifications = await notifyUser(
    user.notifications,
    `LeetCode Daily: ${problem.title}`,
    message + (warning?.line ?? "")
  );

  return { sessionDaysLeft: warning?.daysLeft ?? null, notifications };
}

// LeetCode's daily rolls over at 00:00 UTC. Matching on slug *and* date matters:
// LeetCode occasionally re-uses a problem as the daily, so an old accepted row
// for the same slug must not count for today.
export function utcDayStart(now = new Date()): Date {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}
