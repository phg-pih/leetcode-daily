const ALARM = "lc-daily-sync";
const PERIOD_MINUTES = 720; // twice a day; the cron only needs it fresh once

// LeetCode's Cloudflare challenge blocks /submit/ and /check/ for the server,
// so the daily submission runs here, inside a real leetcode.com tab. Checked
// every half hour; runs at most once per UTC day (LeetCode's daily rolls over
// at 00:00 UTC), and usually before the 01:00 UTC cron, which then skips.
const SUBMIT_ALARM = "lc-daily-submit";
const SUBMIT_PERIOD_MINUTES = 30;
// A run that never got as far as submitting (tab wouldn't clear the challenge,
// app unreachable) is retried on later alarms, but not forever.
const MAX_TRIES_PER_DAY = 3;
const DELAY_BETWEEN_SUBMITS_MS = 10_000;
const TAB_READY_TIMEOUT_MS = 60_000;
// A run that died with the service worker leaves its lock behind; stale after this.
const LOCK_STALE_MS = 10 * 60_000;

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM, { periodInMinutes: PERIOD_MINUTES, delayInMinutes: 1 });
  chrome.alarms.create(SUBMIT_ALARM, { periodInMinutes: SUBMIT_PERIOD_MINUTES, delayInMinutes: 2 });
});

chrome.runtime.onStartup.addListener(() => {
  sync();
  runDaily();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) sync();
  if (alarm.name === SUBMIT_ALARM) runDaily();
});

// Popup asks for a manual sync through here so both paths share one code path.
chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg?.type === "sync") {
    // A hand-pressed "Sync now" overrides the server's stale-sync guard: the
    // user is saying this browser holds the good cookie.
    sync(msg.force === true).then(respond);
    return true; // keep the channel open for the async response
  }
  if (msg?.type === "submit") {
    runDaily({ manual: true }).then(respond);
    return true;
  }
});

async function readCookie(name) {
  return chrome.cookies.get({ url: "https://leetcode.com", name });
}

async function getConfig() {
  const { appUrl, secret } = await chrome.storage.local.get(["appUrl", "secret"]);
  return appUrl && secret ? { base: appUrl.replace(/\/$/, ""), secret } : null;
}

async function sync(force = false) {
  const config = await getConfig();
  if (!config) return await record({ ok: false, error: "Not configured yet" });

  const sessionCookie = await readCookie("LEETCODE_SESSION");
  const csrfCookie = await readCookie("csrftoken");
  if (!sessionCookie?.value || !csrfCookie?.value) {
    return await record({ ok: false, error: "No LeetCode cookies — log in to leetcode.com first" });
  }

  try {
    const res = await fetch(`${config.base}/api/extension/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.secret}` },
      // expirationDate is seconds since epoch, and is the browser's own view of
      // when this cookie dies — more trustworthy than anything in the payload.
      body: JSON.stringify({
        lcSession: sessionCookie.value,
        lcCsrfToken: csrfCookie.value,
        expiresAt: sessionCookie.expirationDate ?? null,
        force,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return await record({ ok: false, error: body.error ?? `HTTP ${res.status}` });
    return await record({ ok: true, daysLeft: body.daysLeft ?? null, skipped: body.skipped ?? null });
  } catch (err) {
    return await record({ ok: false, error: String(err) });
  }
}

async function record(status) {
  const entry = { ...status, at: new Date().toISOString() };
  await chrome.storage.local.set({ lastStatus: entry });
  await updateBadge();
  return entry;
}

// One badge for both jobs: red "!" if either the last sync or the last
// submission failed, so neither failure hides behind the other's success.
async function updateBadge() {
  const { lastStatus, submitStatus } = await chrome.storage.local.get(["lastStatus", "submitStatus"]);
  const failed = (lastStatus && !lastStatus.ok) || (submitStatus && !submitStatus.ok);
  chrome.action.setBadgeText({ text: failed ? "!" : "" });
  chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
}

// ---------- Daily submission ----------

const utcDay = () => new Date().toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function recordSubmit(status) {
  const entry = { ...status, at: new Date().toISOString() };
  await chrome.storage.local.set({ submitStatus: entry });
  await updateBadge();
  return entry;
}

async function runDaily({ manual = false } = {}) {
  const config = await getConfig();
  if (!config) return recordSubmit({ ok: false, error: "Not configured yet" });

  const day = utcDay();
  const { submitDay, submitLock } = await chrome.storage.local.get(["submitDay", "submitLock"]);
  const state = submitDay?.day === day ? submitDay : { day, tries: 0, done: false };
  if (!manual && (state.done || state.tries >= MAX_TRIES_PER_DAY)) return null;

  // The alarm and onStartup can both fire at once; only one run may submit.
  if (submitLock && Date.now() - submitLock < LOCK_STALE_MS) {
    return manual ? { ok: false, error: "A run is already in progress" } : null;
  }
  await chrome.storage.local.set({ submitLock: Date.now() });

  const saveState = (patch) => chrome.storage.local.set({ submitDay: { ...state, ...patch } });

  try {
    const job = await fetchJob(config);
    if (job.done) {
      await saveState({ done: true });
      return recordSubmit({ ok: true, problem: job.problem.title, outcome: "Already accepted today" });
    }

    const outcome = await submitQueue(job);

    // Nothing reached LeetCode (tab never cleared the challenge, etc.): worth
    // another go on a later alarm. Stay quiet until the last try, then report
    // so the failure still lands on Telegram.
    const lastTry = state.tries + 1 >= MAX_TRIES_PER_DAY;
    if (outcome.retryable && !manual && !lastTry) {
      await saveState({ tries: state.tries + 1 });
      return recordSubmit({ ok: false, problem: job.problem.title, error: `${outcome.result.error} (will retry)` });
    }

    await report(config, job, outcome);
    await saveState({ done: true, tries: state.tries + 1 });
    const accepted = outcome.result.status === "accepted";
    return recordSubmit({
      ok: accepted,
      problem: job.problem.title,
      outcome: accepted ? `Accepted (${outcome.result.runtime ?? "?"})` : outcome.result.status,
      error: accepted ? undefined : outcome.result.error,
    });
  } catch (err) {
    await saveState({ tries: state.tries + 1 });
    return recordSubmit({ ok: false, error: String(err?.message ?? err) });
  } finally {
    await chrome.storage.local.remove("submitLock");
  }
}

async function fetchJob(config) {
  const res = await fetch(`${config.base}/api/extension/job`, {
    headers: { Authorization: `Bearer ${config.secret}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Job request failed: HTTP ${res.status}`);
  return body;
}

async function report(config, job, outcome) {
  const res = await fetch(`${config.base}/api/extension/report`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.secret}` },
    body: JSON.stringify({
      problem: job.problem,
      result: outcome.result,
      attempts: outcome.attempts,
      submitted: outcome.submitted,
    }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `Report failed: HTTP ${res.status}`);
  }
}

// Mirrors the cron's queue: a wrong answer moves on to the next solution, an
// accepted run stops, and a 401/403 stops at once — it fails the same way for
// every solution, so burning the queue on it is pointless.
async function submitQueue(job) {
  const attempts = [...(job.skipped ?? [])];
  if (!job.queue.length) {
    const error = attempts.length
      ? `No JavaScript code could be extracted from ${attempts.length} community solution(s)`
      : "No community solutions found";
    return { result: { status: "error", error }, attempts, submitted: 0, retryable: false };
  }

  const tab = await chrome.tabs.create({ url: `https://leetcode.com/problems/${job.problem.slug}/`, active: false });
  try {
    const ready = await waitForTab(tab.id);
    if (!ready.ok) {
      return { result: { status: "error", error: ready.error }, attempts, submitted: 0, retryable: true };
    }

    let result = { status: "error", error: "No solutions tried" };
    let submitted = 0;
    for (const solution of job.queue) {
      if (submitted > 0) await sleep(DELAY_BETWEEN_SUBMITS_MS);

      const label = { topicId: solution.topicId, title: solution.title, langTags: solution.langTags };
      let run = await runInTab(tab.id, submitAndPoll, [job.problem.slug, job.problem.questionId, solution.code]);
      if (run.httpStatus === 429) {
        await sleep(20_000);
        run = await runInTab(tab.id, submitAndPoll, [job.problem.slug, job.problem.questionId, solution.code]);
      }

      if (run.submitted) submitted++;
      result = run.result;
      attempts.push({ ...label, status: run.submitted ? result.status : "submit_failed", error: result.error });

      if (result.status === "accepted") break;
      if (run.httpStatus === 401 || run.httpStatus === 403) {
        result = { ...result, error: `${result.error} | LeetCode refused the submission — is this browser logged in?` };
        break;
      }
    }
    return { result, attempts, submitted, retryable: submitted === 0 && result.status === "error" };
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function runInTab(tabId, func, args) {
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func, args });
  return frame?.result ?? { submitted: false, result: { status: "error", error: "Injected script returned nothing" } };
}

// Wait for the problem page to finish loading and get past any Cloudflare
// interstitial — a real browser normally clears it on its own in a few seconds.
async function waitForTab(tabId) {
  const deadline = Date.now() + TAB_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(2000);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return { ok: false, error: "The LeetCode tab was closed before the run finished" };
    if (tab.status !== "complete") continue;
    try {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: () => ({ title: document.title, csrf: /(?:^|;\s*)csrftoken=/.test(document.cookie) }),
      });
      const page = frame?.result;
      if (page && !/just a moment/i.test(page.title) && page.csrf) return { ok: true };
    } catch {
      // Mid-navigation (the challenge page redirecting) — try again next tick.
    }
  }
  return { ok: false, error: "LeetCode page didn't get past Cloudflare's check within 60s" };
}

// Runs inside the leetcode.com page, so the requests are same-origin and carry
// the browser's own cookies, Origin/Referer and Cloudflare clearance. Must be
// self-contained: it is serialized into the page, nothing outside it exists.
async function submitAndPoll(slug, questionId, code) {
  const csrf = (document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/) || [])[1] || "";
  const clip = (s, n = 300) => (s.length > n ? `${s.slice(0, n)}… [${s.length} chars]` : s);

  let res;
  try {
    res = await fetch(`/problems/${slug}/submit/`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-CSRFToken": csrf },
      body: JSON.stringify({ lang: "javascript", question_id: questionId, typed_code: code }),
    });
  } catch (err) {
    return { submitted: false, result: { status: "error", error: `Submit request failed: ${err}` } };
  }

  if (!res.ok) {
    const text = await res.text();
    const challenged = res.headers.get("cf-mitigated") === "challenge" || /<title>Just a moment/i.test(text);
    const detail = challenged ? "Cloudflare challenge" : clip(text);
    return { submitted: false, httpStatus: res.status, result: { status: "error", error: `Submit failed: ${res.status} ${detail}` } };
  }

  const { submission_id: id } = await res.json();
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const check = await fetch(`/submissions/detail/${id}/check/`, { credentials: "include" }).catch(() => null);
    if (!check?.ok) continue;
    const data = await check.json();
    if (data.state !== "SUCCESS") continue; // PENDING or STARTED

    if (data.status_code === 10) {
      return {
        submitted: true,
        result: { status: "accepted", runtime: data.status_runtime, memory: String(data.status_memory ?? data.memory ?? "") },
      };
    }

    const parts = [];
    if (data.compile_error) parts.push(`compile: ${data.compile_error}`);
    if (data.runtime_error) parts.push(`runtime: ${data.runtime_error}`);
    if (data.last_testcase) parts.push(`tc: ${String(data.last_testcase).slice(0, 120)}`);
    if (data.code_output) parts.push(`got: ${String(data.code_output).slice(0, 120)}`);
    if (data.expected_output) parts.push(`want: ${String(data.expected_output).slice(0, 120)}`);
    if (data.total_testcases != null) parts.push(`passed: ${data.total_correct}/${data.total_testcases}`);
    return {
      submitted: true,
      result: {
        status: (data.status_msg ?? "error").toLowerCase().replace(/ /g, "_"),
        error: parts.join(" | ") || undefined,
      },
    };
  }
  return { submitted: true, result: { status: "timeout" } };
}
