const $ = (id) => document.getElementById(id);

(async function load() {
  const { appUrl, secret, lastStatus, submitStatus } = await chrome.storage.local.get(["appUrl", "secret", "lastStatus", "submitStatus"]);
  if (appUrl) $("appUrl").value = appUrl;
  if (secret) $("secret").value = secret;
  render(lastStatus);
  renderSubmit(submitStatus);
})();

$("save").addEventListener("click", async () => {
  const appUrl = $("appUrl").value.trim();
  const secret = $("secret").value.trim();
  if (!appUrl || !secret) return render({ ok: false, error: "Both fields are required" });

  let origin;
  try {
    origin = new URL(appUrl).origin;
  } catch {
    return render({ ok: false, error: "That isn't a valid URL" });
  }

  // host_permissions can't be declared for a URL we don't know at build time,
  // so ask for it here where we still have the user gesture.
  const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
  if (!granted) return render({ ok: false, error: "Permission for that origin was denied" });

  await chrome.storage.local.set({ appUrl: origin, secret });
  render({ ok: true, saved: true });
});

$("syncNow").addEventListener("click", async () => {
  $("status").textContent = "Syncing…";
  render(await chrome.runtime.sendMessage({ type: "sync", force: true }));
});

function render(status) {
  const el = $("status");
  if (!status) return (el.textContent = "Never synced yet.");
  if (!status.ok) {
    el.className = "bad";
    return (el.textContent = `Failed: ${status.error}`);
  }
  el.className = "ok";
  if (status.saved) return (el.textContent = "Saved. Hit “Sync now” to test it.");
  const left = status.daysLeft == null ? "" : ` — session valid ~${status.daysLeft} more days`;
  // Not an error: the app already holds a newer cookie than this browser does.
  const verb = status.skipped ? "Checked" : "Synced";
  el.textContent = `${verb} ${new Date(status.at).toLocaleString()}${left}`;
}

// A full run can take a few minutes (10s between submissions, up to 40s of
// polling each). The popup closes when it loses focus, but the run keeps going
// in the background and the result is waiting here next time it opens.
$("submitNow").addEventListener("click", async () => {
  const el = $("submitStatus");
  el.className = "";
  el.textContent = "Running… a background LeetCode tab opens and closes on its own.";
  renderSubmit(await chrome.runtime.sendMessage({ type: "submit" }));
});

function renderSubmit(status) {
  const el = $("submitStatus");
  if (!status) return (el.textContent = "No run yet — runs automatically once per day after 00:00 UTC.");
  const when = status.at ? ` (${new Date(status.at).toLocaleString()})` : "";
  const problem = status.problem ? `${status.problem}: ` : "";
  el.className = status.ok ? "ok" : "bad";
  el.textContent = status.ok ? `${problem}${status.outcome}${when}` : `${problem}Failed — ${status.outcome ? status.outcome + " — " : ""}${status.error ?? ""}${when}`;
}
