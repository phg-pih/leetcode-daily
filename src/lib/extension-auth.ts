import { createHash, timingSafeEqual } from "crypto";
import { db } from "@/lib/db";

// Auth is a bearer secret, not a cookie, so a wildcard origin grants nothing on
// its own — the browser extension's origin (chrome-extension://<id>) isn't
// known ahead of time and can't be enumerated here.
export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export function secretMatches(header: string | null): boolean {
  const expected = process.env.EXTENSION_SECRET;
  if (!expected) return false;
  const given = header?.replace(/^Bearer\s+/i, "") ?? "";
  // Hash first so timingSafeEqual always gets equal-length buffers.
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

// Everything any extension route needs about the target account, in one query.
const EXTENSION_USER_SELECT = {
  id: true,
  lcSession: true,
  lcSessionExpiresAt: true,
  notifications: { select: { type: true, target: true, enabled: true } },
} as const;

export type ExtensionUser = {
  id: string;
  lcSession: string | null;
  lcSessionExpiresAt: Date | null;
  notifications: { type: string; target: string; enabled: boolean }[];
};

// The app supports multiple users, but the extension can't say who it is — it
// only holds a shared secret. Pin the target with EXTENSION_USER_EMAIL; the
// sole-user fallback is a convenience that deliberately refuses once ambiguous.
export async function resolveExtensionUser(): Promise<ExtensionUser | { error: string }> {
  const email = process.env.EXTENSION_USER_EMAIL;
  if (email) {
    const user = await db.user.findUnique({ where: { email }, select: EXTENSION_USER_SELECT });
    return user ?? { error: `No account matches EXTENSION_USER_EMAIL (${email})` };
  }
  const users = await db.user.findMany({ take: 2, select: EXTENSION_USER_SELECT });
  if (users.length === 1) return users[0];
  return {
    error: users.length
      ? "Multiple accounts exist — set EXTENSION_USER_EMAIL to pick one"
      : "No accounts exist yet — sign in to the app first",
  };
}
