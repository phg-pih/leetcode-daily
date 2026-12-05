// ---------- Telegram ----------

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function postTelegram(token: string, chatId: string, message: string, parseMode?: "HTML") {
  return fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      ...(parseMode ? { parse_mode: parseMode } : {}),
    }),
  });
}

const TELEGRAM_MAX = 4096;

export async function sendTelegram(chatId: string, message: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN not set");

  // Telegram rejects anything over 4096 chars outright. Cutting HTML mid-tag
  // would break the markup, so an oversized message goes out as truncated
  // plain text: a clipped notification beats none at all.
  if (message.length > TELEGRAM_MAX) {
    const plain = message.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const res = await postTelegram(token, chatId, plain.slice(0, TELEGRAM_MAX - 20) + "\n… [truncated]");
    if (!res.ok) throw new Error(`Telegram ${res.status} (truncated): ${await res.text()}`);
    return;
  }

  let res = await postTelegram(token, chatId, message, "HTML");

  // If HTML parsing fails (e.g. unbalanced tags from dynamic content), retry as plain text
  // so the user still gets notified instead of silently losing the message.
  if (!res.ok) {
    const body = await res.text();
    if (res.status === 400 && /can't parse entities|parse_mode/i.test(body)) {
      const plain = message.replace(/<[^>]+>/g, "");
      res = await postTelegram(token, chatId, plain);
      if (res.ok) return;
      const retryBody = await res.text();
      throw new Error(`Telegram ${res.status} (plain retry): ${retryBody}`);
    }
    throw new Error(`Telegram ${res.status}: ${body}`);
  }
}

// ---------- Unified notify ----------

interface NotificationChannel {
  type: string;
  target: string;
  enabled: boolean;
}

export async function notifyUser(
  channels: NotificationChannel[],
  _subject: string,
  message: string
): Promise<{ type: string; ok: boolean; error?: string }[]> {
  const active = channels.filter((c) => c.enabled && c.type === "telegram");

  const results = await Promise.allSettled(
    active.map((ch) => sendTelegram(ch.target, message))
  );

  return results.map((r, i) => {
    if (r.status === "rejected") {
      console.error(`[notify] ${active[i].type} failed for target ${active[i].target}:`, r.reason);
      return { type: active[i].type, ok: false, error: String(r.reason) };
    }
    return { type: active[i].type, ok: true };
  });
}


// ---------- Session expiry ----------

// Appended to the daily notification when the session is close to expiring, so
// the user gets warning *before* a run fails rather than after. Takes the date
// rather than the cookie: the caller knows whether the stored expiry (from
// Set-Cookie) or the JWT payload is the trustworthy source. Null means "say
// nothing" — better quiet than a guessed date.
export function sessionWarning(
  expiresAt: Date | null,
  warnDays: number
): { line: string; daysLeft: number } | null {
  if (!expiresAt) return null;

  // Ceil, not floor: these timestamps are second-precision, so an expiry
  // exactly N days out measures a few hundred ms short and would floor to
  // N-1 — reporting "1 day" with two days left, and "expired" with twelve
  // hours still to go.
  const daysLeft = Math.ceil((expiresAt.getTime() - Date.now()) / 86_400_000);
  if (daysLeft > warnDays) return null;

  const headline =
    daysLeft <= 0
      ? "LeetCode session has expired"
      : `LeetCode session expires in ${daysLeft} day${daysLeft === 1 ? "" : "s"}`;

  return {
    daysLeft,
    line: `\n\n⚠️ <b>${headline}</b>\nRe-sync with the browser extension, or paste a fresh cookie in Settings.`,
  };
}
