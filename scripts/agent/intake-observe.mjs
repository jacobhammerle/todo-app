// Turns one Expo Observe error group (a new JS error or native crash seen
// in the field) into a GitHub issue and hands it to expo-bot-issue.yml.
//
//   1. fetch the error group with eas-cli (the trigger's fingerprint, else
//      the fingerprint input, else the newest group), its most recent
//      occurrences with stack traces, and the session timeline that led up
//      to the newest one ("before the crash")
//   2. triage with an agent: map the stack trace to a screen and a source
//      file, write a title, a cause hypothesis, repro steps, guidance for
//      the replication agent, and whether an open observe issue already
//      reports it
//   3. file the issue (labels: observe + bug) — or, for a duplicate
//      (same fingerprint, or the agent's call), add the report to the
//      existing issue and stop
//   4. dispatch expo-bot-issue.yml with auto_verify=true. The app's own
//      test errors (the Expo Observe section of the Admin tab) are filed so the
//      pipeline can be watched end to end, but not dispatched: there is
//      nothing to fix.
//
// The shared steps live in intake-lib.mjs; intake-testflight.mjs is the
// same shape for a TestFlight submission.
// Requires: GITHUB_TOKEN, BASE_BRANCH, an EXPO_TOKEN that can read the
//           project's Observe data (the workflow run's own token can)
// Optional: OBSERVE_FINGERPRINT (trigger context or workflow input),
//           OBSERVE_EVENT_ID, OBSERVE_SEVERITY, OBSERVE_ENVIRONMENT,
//           OBSERVE_PLATFORM, OBSERVE_EXCEPTION_TYPE,
//           OBSERVE_EXCEPTION_MESSAGE, OBSERVE_OCCURRED_AT (trigger context;
//           may arrive uninterpolated), OBSERVE_DAYS (lookback, default 30),
//           GH_REPO (owner/repo; default: package.json "repository"),
//           AGENT_AVAILABLE=1 from use_agent_token optional (agent triage)
// Writes /tmp/intake/result.json (see intake-lib.mjs createResult).
import { readFileSync, writeFileSync } from "node:fs";

import {
  BOT,
  codeBlock,
  commentOn,
  createResult,
  details,
  dispatchIssueTriage,
  eas,
  fileIssue,
  findDuplicate,
  listOpenIssues,
  log,
  oneLine,
  openIssuesSection,
  postDuplicate,
  prepareWorkDir,
  quoteLines,
  runTriage,
  triggerValue,
} from "./intake-lib.mjs";

const WORK = prepareWorkDir();
const workflowName = "observe-error";
const baseBranch = process.env.BASE_BRANCH || "main";
const days = String(Number(process.env.OBSERVE_DAYS) || 30);
const result = createResult();

// The Admin tab's Observe section sends errors with this message so the
// pipeline can be exercised on purpose. Keep it in step with
// src/app/admin.tsx (TEST_ERROR_MESSAGE).
const TEST_ERROR_MARKER = "Test error from the Admin tab";

// ── 1. Fetch ──────────────────────────────────────────────────────────
// The trigger context carries the fingerprint and the headline fields but
// no stack trace; eas-cli fills in the rest.
const trigger = {
  fingerprint: triggerValue("OBSERVE_FINGERPRINT", "observe"),
  eventId: triggerValue("OBSERVE_EVENT_ID", "observe"),
  severity: triggerValue("OBSERVE_SEVERITY", "observe"),
  environment: triggerValue("OBSERVE_ENVIRONMENT", "observe"),
  platform: triggerValue("OBSERVE_PLATFORM", "observe"),
  exceptionType: triggerValue("OBSERVE_EXCEPTION_TYPE", "observe"),
  exceptionMessage: triggerValue("OBSERVE_EXCEPTION_MESSAGE", "observe"),
  occurredAt: triggerValue("OBSERVE_OCCURRED_AT", "observe"),
};

// Grouped summary: { errors: [{ fingerprint, type, message, source,
// severity, isFatal, eventCount, uniqueUserCount, affectedSessionCount,
// firstSeenAt, lastSeenAt, platforms }], isTruncated }
const groups = eas(["observe:errors", "--days", days]).errors ?? [];
let group = null;
if (trigger.fingerprint) {
  group = groups.find((g) => g.fingerprint === trigger.fingerprint) ?? null;
  if (group) log(`Found error group ${trigger.fingerprint} from the trigger.`);
  else
    log(
      `Error group ${trigger.fingerprint} is not in the last ${days} days of grouped errors; using the trigger fields only.`,
    );
} else if (groups.length) {
  // A manual run with no fingerprint: the group that appeared most recently.
  group = [...groups].sort(
    (a, b) => new Date(b.firstSeenAt ?? 0) - new Date(a.firstSeenAt ?? 0),
  )[0];
  log(
    `No fingerprint given; using the newest error group ${group.fingerprint}.`,
  );
}
if (!group && !trigger.fingerprint) {
  log(`No Observe error groups in the last ${days} days; nothing to file.`);
  process.exit(1);
}
const fingerprint = group?.fingerprint ?? trigger.fingerprint;
const exceptionType = group?.type ?? trigger.exceptionType ?? "";
const exceptionMessage = group?.message ?? trigger.exceptionMessage ?? "";
const isFatal =
  group?.isFatal ?? (trigger.severity ? trigger.severity === "fatal" : null);
const severity = isFatal ? "fatal" : "error";
writeFileSync(`${WORK}/error-group.json`, JSON.stringify(group, null, 2));

// Occurrences, newest first: { occurrences: [{ id, type, message, source,
// isFatal, stacktrace, body, timestamp, sessionId, appVersion,
// appBuildNumber, appUpdateId, appEasBuildId, deviceModel, deviceOs,
// deviceOsVersion, countryCode, environment, properties }], pageInfo }
let occurrences = [];
try {
  occurrences =
    eas([
      "observe:errors",
      "--fingerprint",
      fingerprint,
      "--limit",
      "5",
      "--days",
      days,
    ]).occurrences ?? [];
} catch {
  log("Could not fetch occurrences; the issue carries the group summary only.");
}
writeFileSync(`${WORK}/occurrences.json`, JSON.stringify(occurrences, null, 2));
const newestOcc = occurrences[0] ?? null;
const stacktrace = newestOcc?.stacktrace ?? "";

// The session the newest occurrence came from: what the user did before
// the error. Best effort: the command is plan-gated and its shape may
// change, so the raw JSON goes to a file for the agent and a compact
// tail goes in the prompt and the issue.
let sessionEvents = [];
if (newestOcc?.sessionId) {
  try {
    const session = eas(["observe:session", newestOcc.sessionId]);
    writeFileSync(`${WORK}/session.json`, JSON.stringify(session, null, 2));
    const events = Array.isArray(session)
      ? session
      : (session.events ?? session.timeline ?? []);
    sessionEvents = events
      .map((e) => ({
        timestamp: e.timestamp ?? e.time ?? "",
        name: e.name ?? e.eventName ?? e.metric ?? e.type ?? "",
        value: e.value ?? e.message ?? e.route ?? e.routeName ?? "",
      }))
      .filter((e) => e.name);
    // The last events before (and including) the error are the useful ones.
    const cut = newestOcc.timestamp
      ? sessionEvents.filter(
          (e) => !e.timestamp || e.timestamp <= newestOcc.timestamp,
        )
      : sessionEvents;
    sessionEvents = cut.slice(-25);
  } catch {
    log("Could not fetch the session timeline; continuing without it.");
  }
}

// ── 2. Triage ─────────────────────────────────────────────────────────
const isTestError = exceptionMessage.includes(TEST_ERROR_MARKER);
const versionsSeen = [
  ...new Set(
    occurrences.map((o) =>
      [
        o.appVersion && `${o.appVersion} (${o.appBuildNumber ?? "?"})`,
        o.appUpdateId && `update ${String(o.appUpdateId).slice(0, 8)}`,
      ]
        .filter(Boolean)
        .join(" "),
    ),
  ),
].filter(Boolean);
const devicesSeen = [
  ...new Set(
    occurrences.map((o) =>
      [o.deviceModel, o.deviceOs && `${o.deviceOs} ${o.deviceOsVersion ?? ""}`]
        .filter(Boolean)
        .join(", "),
    ),
  ),
].filter(Boolean);
const platforms = (group?.platforms ?? [])
  .map((p) => String(p).toLowerCase())
  .join(", ");
const date = (s) => (s ? String(s).slice(0, 10) : "");

const MAX_STACK = 12000;
const facts = [
  `Fingerprint: ${fingerprint}`,
  `Exception: ${exceptionType || "(unknown type)"}: ${exceptionMessage || "(no message)"}`,
  `Severity: ${severity}${isFatal ? " (the app terminated)" : " (handled or caught by a boundary)"}`,
  group?.source ? `Source: ${group.source}` : null,
  platforms ? `Platforms: ${platforms}` : null,
  trigger.environment || newestOcc?.environment
    ? `Environment: ${trigger.environment || newestOcc.environment}`
    : null,
  group
    ? `Counts: ${group.eventCount ?? 0} events, ${group.uniqueUserCount ?? 0} users, ${group.affectedSessionCount ?? 0} sessions`
    : null,
  group?.firstSeenAt ? `First seen: ${group.firstSeenAt}` : null,
  group?.lastSeenAt ? `Last seen: ${group.lastSeenAt}` : null,
  versionsSeen.length ? `App versions: ${versionsSeen.join("; ")}` : null,
  devicesSeen.length ? `Devices: ${devicesSeen.join("; ")}` : null,
  isTestError
    ? `Note: the message carries "${TEST_ERROR_MARKER}", so this is the app's own test error from the Expo Observe section of the Admin tab.`
    : null,
  "",
  stacktrace
    ? `Stack trace of the newest occurrence (first ${MAX_STACK} characters):`
    : "Stack trace: none in the occurrences.",
  stacktrace ? stacktrace.slice(0, MAX_STACK) : null,
  newestOcc?.body ? "" : null,
  newestOcc?.body ? `Body: ${String(newestOcc.body).slice(0, 2000)}` : null,
  sessionEvents.length ? "" : null,
  sessionEvents.length
    ? `Session timeline before the error (newest last):\n${sessionEvents
        .map((e) => `- ${e.timestamp} ${e.name} ${oneLine(e.value)}`.trim())
        .join("\n")}`
    : null,
]
  .filter((l) => l !== null)
  .join("\n");

// The fingerprint sits on the issue's first lines, so the same group
// (re-run by hand, or seen again in another environment) is a duplicate
// before any agent runs. The agent still gets the list for near-matches.
const openIssues = listOpenIssues("observe");
const exceptionQuote = (issue) =>
  issue.excerpt
    .split("\n")
    .filter((l) => l.startsWith("> "))
    .map((l) => l.slice(2))
    .join(" ");
const sameFingerprint =
  openIssues.find((i) => i.excerpt.includes(`\`${fingerprint}\``)) ?? null;

const triage = sameFingerprint
  ? null
  : runTriage({
      promptPath: ".eas/observe-triage-prompt.md",
      sections: [
        openIssuesSection(openIssues, "Observe", exceptionQuote),
        `\n\n## Error\n\n${facts}\n\nRaw data saved locally (open with the Read tool when the excerpt is not enough): ${WORK}/error-group.json, ${WORK}/occurrences.json${
          sessionEvents.length ? `, ${WORK}/session.json` : ""
        }\n`,
      ],
    });

result.data.kind = isTestError ? "test error" : "bug";
result.write();

// ── 3. File the issue ─────────────────────────────────────────────────
const fallbackTitle = `Observe ${severity}: ${oneLine(
  `${exceptionType ? `${exceptionType}: ` : ""}${exceptionMessage || "unknown error"}`,
).slice(0, 80)}`;
const title = String(triage?.title ?? fallbackTitle);
const steps = Array.isArray(triage?.repro_steps) ? triage.repro_steps : [];

// Dashboard link: app.json "owner" and "slug" name the project page.
const app = JSON.parse(readFileSync("app.json", "utf8")).expo ?? {};
const dashboardUrl =
  app.owner && app.slug
    ? `https://expo.dev/accounts/${app.owner}/projects/${app.slug}/observe/errors`
    : "";

// One metadata line, the exception as a quote, a two-line triage, the
// cause, the repro steps. Everything long (stack trace, occurrences,
// session timeline, raw group) folds away.
const meta = [
  `**Fingerprint** \`${fingerprint}\``,
  `**Severity** ${severity}`,
  platforms ? `**Platforms** ${platforms}` : null,
  versionsSeen.length ? `**Seen on** ${versionsSeen[0]}` : null,
  group ? `**Events** ${group.eventCount ?? 0}` : null,
  group ? `**Users** ${group.uniqueUserCount ?? 0}` : null,
  group?.firstSeenAt ? `**First seen** ${date(group.firstSeenAt)}` : null,
]
  .filter(Boolean)
  .join(" · ");
const reportLines = [
  meta,
  "",
  ...quoteLines(
    `${exceptionType ? `${exceptionType}: ` : ""}${exceptionMessage}`,
    "No exception message.",
  ),
  "",
  dashboardUrl
    ? `[Open in the Observe dashboard](${dashboardUrl}) · ${
        newestOcc?.sessionId
          ? `session \`${newestOcc.sessionId}\``
          : "no session id"
      }`
    : null,
  dashboardUrl ? "" : null,
];
const occurrenceRows = occurrences.map(
  (o) =>
    `| ${String(o.timestamp ?? "")
      .replace("T", " ")
      .slice(0, 19)} | ${o.appVersion ?? "?"} (${o.appBuildNumber ?? "?"}) | ${
      o.appUpdateId ? String(o.appUpdateId).slice(0, 8) : "embedded"
    } | ${[o.deviceOs, o.deviceOsVersion].filter(Boolean).join(" ")} | ${o.deviceModel ?? ""} | ${o.environment ?? ""} |`,
);
const body = [
  `## Observe ${isFatal ? "crash" : "error"}`,
  "",
  ...reportLines,
  isTestError
    ? `**Triage** — the app's own test error (the Expo Observe section of the Admin tab); nothing to fix`
    : triage
      ? `**Triage** — ${severity === "fatal" ? "crash" : "error"}${
          triage.screen ? ` · ${oneLine(triage.screen)} screen` : ""
        }`
      : null,
  triage?.summary ? oneLine(triage.summary) : null,
  triage?.cause ? `**Likely cause** — ${oneLine(triage.cause)}` : null,
  steps.length ? "" : null,
  steps.length ? "**Reproduction steps**" : null,
  ...steps.map((s, i) => `${i + 1}. ${s}`),
  "",
  ...(stacktrace
    ? [
        ...details(
          `Stack trace (newest occurrence${newestOcc?.timestamp ? `, ${date(newestOcc.timestamp)}` : ""})`,
          [
            ...codeBlock(stacktrace, "", 30000),
            newestOcc?.body ? "" : null,
            newestOcc?.body
              ? `**Body** — ${oneLine(newestOcc.body).slice(0, 2000)}`
              : null,
          ],
        ),
        "",
      ]
    : []),
  ...(occurrences.length
    ? [
        ...details(`Recent occurrences (${occurrences.length})`, [
          "| When (UTC) | Version (build) | Update | OS | Device | Environment |",
          "| --- | --- | --- | --- | --- | --- |",
          ...occurrenceRows,
        ]),
        "",
      ]
    : []),
  ...(sessionEvents.length
    ? [
        ...details("Session timeline before the error", [
          ...sessionEvents.map((e) =>
            `- \`${e.timestamp}\` ${e.name} ${oneLine(e.value)}`.trim(),
          ),
        ]),
        "",
      ]
    : []),
  ...details(
    "Raw error group",
    codeBlock(JSON.stringify(group ?? trigger, null, 2), "json"),
  ),
  "",
  `_Filed by the ${workflowName} EAS workflow._`,
]
  .filter((line) => line !== null)
  .join("\n");

const duplicateOf = sameFingerprint ?? findDuplicate(openIssues, triage);
if (duplicateOf) {
  postDuplicate({
    issue: duplicateOf,
    lines: [
      ...reportLines,
      sameFingerprint
        ? `Same fingerprint, seen again${
            trigger.environment ? ` in ${trigger.environment}` : ""
          }${newestOcc?.timestamp ? ` at ${newestOcc.timestamp}` : ""}.`
        : triage?.summary
          ? oneLine(triage.summary)
          : null,
    ],
    workflowName,
    what: "Observe error",
    result,
  });
  process.exit(0);
}

const issue = fileIssue({ title, body, labels: "observe,bug" });
result.data.issue_number = String(issue.number);
result.data.issue_url = issue.url;
result.write();
log(`Filed issue #${issue.number}: ${issue.url}`);

// ── 4. Dispatch expo-bot ──────────────────────────────────────────────
if (isTestError) {
  // The run is visible end to end (trigger, triage, issue) without
  // spending a simulator session on an error that is there by design.
  commentOn(
    issue.number,
    `## 🤖 Agent triage

**Status:** ⏭️ Skipped — this is the app's own test error from the Expo Observe section of the Admin tab, so there is nothing to replicate or fix. Close this issue when you are done looking.

_Posted by the ${workflowName} EAS workflow. Comment \`${BOT}\` here to run the replication anyway._`,
  );
  result.data.skipped = "test error";
  result.data.run_url = issue.url;
  result.write();
  process.exit(0);
}

// The replication agent drives an iOS simulator; a crash seen only on
// Android is still worth the attempt, and the instruction says so.
const instruction = [
  triage?.instruction ?? "",
  platforms && !platforms.includes("ios")
    ? `The error was reported on ${platforms} only; replicate the same steps on iOS and say whether it shows there.`
    : "",
]
  .filter(Boolean)
  .join(" ");
dispatchIssueTriage({
  issueNumber: issue.number,
  instruction,
  baseBranch,
  workflowName,
  result,
});
