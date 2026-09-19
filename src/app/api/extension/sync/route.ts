import { NextRequest, NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "crypto";
import { db } from "@/lib/db";
import { leetcodeSessionExpiry } from "@/lib/leetcode";

// Auth is a bearer secret, not a cookie, so a wildcard origin grants nothing on
// its own — the browser extension's origin (chrome-extension://<id>) isn't
// known ahead of time and can't be enumerated here.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

function secretMatches(header: string | null): boolean {
  const expected = process.env.EXTENSION_SECRET;
  if (!expected) return false;
  const given = header?.replace(/^Bearer\s+/i, "") ?? "";
  // Hash first so timingSafeEqual always gets equal-length buffers.
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

// Pulled alongside the id so the stale-sync guard below can compare what the
// browser is offering against what is already stored, without a second query.
const TARGET_SELECT = { id: true, lcSession: true, lcSessionExpiresAt: true } as const;

type Target = { id: string; lcSession: string | null; lcSessionExpiresAt: Date | null };

// The app supports multiple users, but the extension can't say who it is — it
// only holds a shared secret. Pin the target with EXTENSION_USER_EMAIL; the
// sole-user fallback is a convenience that deliberately refuses once ambiguous.
async function resolveUser(): Promise<Target | { error: string }> {
  const email = process.env.EXTENSION_USER_EMAIL;
  if (email) {
    const user = await db.user.findUnique({ where: { email }, select: TARGET_SELECT });
    return user ?? { error: `No account matches EXTENSION_USER_EMAIL (${email})` };
  }
  const users = await db.user.findMany({ take: 2, select: TARGET_SELECT });
  if (users.length === 1) return users[0];
  return {
    error: users.length
      ? "Multiple accounts exist — set EXTENSION_USER_EMAIL to pick one"
      : "No accounts exist yet — sign in to the app first",
  };
}

export async function POST(req: NextRequest) {
  if (!secretMatches(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: CORS });
  }

  const { lcSession, lcCsrfToken, lcUsername, expiresAt, force } = await req.json().catch(() => ({}));
  if (!lcSession || !lcCsrfToken) {
    return NextResponse.json(
      { error: "Missing lcSession or lcCsrfToken — are you logged in to leetcode.com?" },
      { status: 400, headers: CORS }
    );
  }

  const target = await resolveUser();
  if ("error" in target) {
    return NextResponse.json({ error: target.error }, { status: 409, headers: CORS });
  }

  // The browser knows the cookie's real expiry; the JWT payload does not, since
  // refreshed_at doesn't move when LeetCode rotates it. Fall back to the payload
  // only when the extension didn't send one.
  const sent = typeof expiresAt === "number" ? new Date(expiresAt * 1000) : null;
  const browserExpiry = sent && !Number.isNaN(sent.getTime()) ? sent : null;
  const effectiveExpiry = browserExpiry ?? leetcodeSessionExpiry(lcSession);

  // The cron rotates the cookie server-side on roughly half of its requests and
  // slides lcSessionExpiresAt forward with it, so the copy sitting in the
  // browser is often the *older* of the two. Writing it back would throw away
  // the newer session and walk the expiry backwards.
  //
  // Refuse only when the incoming cookie is provably older, because a wrong
  // refusal locks the cron out of the one path that can rescue it. Anything
  // ambiguous goes through: an unchanged cookie, an unknown expiry on either
  // side, a stored expiry already in the past, or a manual "Sync now" (force),
  // which is the user explicitly saying the browser's copy is the good one.
  // Compare browserExpiry, not effectiveExpiry: both it and the stored column
  // come from a Set-Cookie header, so they measure the same thing. The payload
  // fallback under-reports by design, and pitting it against a header date
  // would refuse good cookies on a difference that means nothing.
  const stored = target.lcSessionExpiresAt;
  const supersededByStored =
    force !== true &&
    lcSession !== target.lcSession &&
    browserExpiry != null &&
    stored != null &&
    stored.getTime() > Date.now() &&
    browserExpiry.getTime() < stored.getTime();

  if (supersededByStored) {
    return NextResponse.json(
      {
        ok: true,
        skipped: "stored session is newer — the cron already rotated past this cookie",
        expiresAt: stored.toISOString(),
        daysLeft: daysUntil(stored),
      },
      { headers: CORS }
    );
  }

  // Same cookie seen through two windows: keep the later expiry. The browser's
  // view can lag the cron's, and the payload fallback always does, so taking the
  // lower number would make the warning fire on a session that is fine.
  const nextExpiry =
    lcSession === target.lcSession && stored && effectiveExpiry
      ? new Date(Math.max(effectiveExpiry.getTime(), stored.getTime()))
      : effectiveExpiry;

  await db.user.update({
    where: { id: target.id },
    data: {
      lcSession,
      lcCsrfToken,
      ...(lcUsername ? { lcUsername } : {}),
      ...(nextExpiry ? { lcSessionExpiresAt: nextExpiry } : {}),
    },
  });
  return NextResponse.json(
    {
      ok: true,
      expiresAt: nextExpiry?.toISOString() ?? null,
      daysLeft: nextExpiry ? daysUntil(nextExpiry) : null,
    },
    { headers: CORS }
  );
}

// Ceil to match sessionWarning(): a second-precision expiry exactly N days out
// measures a few hundred ms short and would floor to N-1.
function daysUntil(date: Date): number {
  return Math.ceil((date.getTime() - Date.now()) / 86_400_000);
}
