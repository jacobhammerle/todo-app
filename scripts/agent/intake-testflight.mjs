// Turns one TestFlight submission (screenshot feedback or crash report)
// into a GitHub issue and hands it to expo-bot-issue.yml.
//
//   1. fetch the submission with eas-cli (trigger id, else the newest)
//   2. download its screenshots so the triage agent can look at them
//   3. triage with an agent: bug vs feature, title, repro, guidance,
//      and whether an open testflight issue already reports it
//   4. file the issue (labels: testflight + bug|enhancement) — or, for a
//      duplicate, add the submission to the existing issue and stop
//   5. dispatch expo-bot-issue.yml with auto_verify=true
//
// The shared steps (eas-cli, triage agent, duplicate check, filing,
// dispatch, result file) live in intake-lib.mjs; intake-observe.mjs is the
// same shape for an Expo Observe error.
// Requires: FEEDBACK_KIND (screenshot|crash), GITHUB_TOKEN,
//           BASE_BRANCH, an EXPO_TOKEN that can read the ASC API key
// Optional: GH_REPO (owner/repo; default: package.json "repository"),
//           ASC_FEEDBACK_ID (trigger context; may arrive uninterpolated),
//           AGENT_AVAILABLE=1 from use_agent_token optional (agent triage)
// Writes /tmp/intake/result.json (see intake-lib.mjs createResult).
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

import {
  codeBlock,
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
const SHOTS = `${WORK}/screenshots`;
mkdirSync(SHOTS, { recursive: true });

const kind = process.env.FEEDBACK_KIND === "crash" ? "crash" : "screenshot";
const easCommand =
  kind === "crash" ? "testflight:crashes" : "testflight:feedback";
const baseBranch = process.env.BASE_BRANCH || "main";
const workflowName =
  kind === "crash" ? "testflight-crash" : "testflight-feedback";
const result = createResult();

// ── 1. Fetch ──────────────────────────────────────────────────────────
const fetchOne = (id) => eas([easCommand, id, "--type", kind]);
const fetchList = () => eas([easCommand, "--limit", "20"]);
const newest = (items) =>
  [...items].sort(
    (a, b) => new Date(b.createdDate ?? 0) - new Date(a.createdDate ?? 0),
  )[0];

const triggerId = triggerValue("ASC_FEEDBACK_ID", "app_store_connect");

// Single lookups return { feedback: {...} } or { crash: {...}, logText };
// lists return { feedback: [...] } or { crashes: [...] }.
let single = null;
if (triggerId) {
  try {
    single = fetchOne(triggerId);
    log(`Fetched ${kind} ${triggerId} from the trigger context.`);
  } catch {
    log(
      `Lookup of ${kind} ${triggerId} failed; falling back to the newest submission.`,
    );
  }
}
if (!single) {
  const list = fetchList();
  const items =
    list.feedback ?? list.crashes ?? (Array.isArray(list) ? list : []);
  if (!items.length) {
    log(`No TestFlight ${kind} submissions found; nothing to file.`);
    process.exit(1);
  }
  const pick = newest(items);
  if (kind === "crash") {
    // Only the single-id lookup carries the symbolicated log.
    try {
      single = fetchOne(pick.id);
    } catch {
      single = { crash: pick };
    }
  } else {
    single = { feedback: pick };
  }
}
const submission = single.feedback ?? single.crash ?? single;
const logText = single.logText ?? "";
writeFileSync(`${WORK}/submission.json`, JSON.stringify(single, null, 2));

// ── 2. Screenshots ────────────────────────────────────────────────────
const screenshotUrls = (submission.screenshots ?? [])
  .map((s) => (typeof s === "string" ? s : s.url))
  .filter(Boolean);
const shotPaths = [];
screenshotUrls.forEach((url, i) => {
  const ext = /\.(jpe?g)(\?|$)/i.test(url) ? "jpg" : "png";
  const path = `${SHOTS}/${i + 1}.${ext}`;
  try {
    execFileSync("curl", ["-fsSL", "--max-time", "60", "-o", path, url], {
      stdio: "inherit",
    });
    shotPaths.push(path);
  } catch {
    log(`Could not download screenshot ${i + 1}; the issue keeps the link.`);
  }
});

// ── 3. Triage ─────────────────────────────────────────────────────────
const tester =
  submission.testerEmail ?? submission.testerName ?? "unknown tester";
const buildVersion = submission.buildVersion ?? "unknown build";
const device = [
  submission.deviceModel,
  submission.osVersion && `iOS ${submission.osVersion}`,
]
  .filter(Boolean)
  .join(", ");
const comment = submission.comment ? String(submission.comment) : "";
// GitHub rejects bodies over 65536 characters; the useful frames are at
// the top of a crash log anyway.
const MAX_LOG = 30000;
const logExcerpt = logText.slice(0, MAX_LOG);

const facts = [
  `Kind of submission: ${kind}`,
  `Tester: ${tester}`,
  `Build: ${buildVersion}`,
  device ? `Device: ${device}` : null,
  submission.createdDate ? `Submitted: ${submission.createdDate}` : null,
  "",
  "Tester comment:",
  comment || "(no comment provided)",
  logExcerpt ? "" : null,
  logExcerpt ? "Crash log (first 12 kB):" : null,
  logExcerpt ? logExcerpt.slice(0, 12000) : null,
]
  .filter((l) => l !== null)
  .join("\n");

// The tester's own words are the "> " quote lines near the top of an
// intake issue; they identify the issue for the duplicate check.
const openIssues = listOpenIssues("testflight");
const testerQuote = (issue) =>
  issue.excerpt
    .split("\n")
    .filter((l) => l.startsWith("> "))
    .map((l) => l.slice(2))
    .join(" ");

const triage = runTriage({
  promptPath: ".eas/testflight-triage-prompt.md",
  sections: [
    openIssuesSection(openIssues, "TestFlight", testerQuote),
    `\n\n## Submission\n\n${facts}\n\nScreenshots saved locally (open them to look): ${
      shotPaths.join(", ") || "none"
    }\n`,
  ],
});

// Crashes are bugs by definition; the agent only shapes the wording.
const issueKind =
  kind === "crash" ? "bug" : triage?.kind === "feature" ? "feature" : "bug";
result.data.kind = issueKind;
result.write();

// ── 4. File the issue ─────────────────────────────────────────────────
const fallbackTitle =
  kind === "crash"
    ? `TestFlight crash: ${device || "unknown device"} on build ${buildVersion}`
    : `TestFlight feedback: ${(comment || "screenshot submitted").slice(0, 80)}`;
const title = String(triage?.title ?? fallbackTitle);

const shotLinks = screenshotUrls.map(
  (url, i) =>
    // An HTML img with a width keeps a portrait phone screenshot
    // thumbnail-sized; the link keeps click-to-open-full-size.
    `<a href="${url}"><img src="${url}" alt="screenshot-${i + 1}" width="260" /></a>`,
);
const expiry = submission.screenshots?.[0]?.expirationDate;
const steps = Array.isArray(triage?.repro_steps) ? triage.repro_steps : [];

// One metadata line, the tester's words as a quote, the screenshots, a
// two-line triage, the repro steps. Everything long (screenshot notes,
// crash log, raw payload) folds away.
// null marks a line that does not apply; '' is a deliberate blank line.
const meta = [
  `**Tester** ${tester}`,
  `**Build** ${buildVersion}`,
  device ? `**Device** ${device}` : null,
  submission.createdDate
    ? `**Submitted** ${String(submission.createdDate).slice(0, 10)}`
    : null,
]
  .filter(Boolean)
  .join(" · ");
const reportLines = [
  meta,
  "",
  ...quoteLines(comment, "No comment provided."),
  "",
  ...(shotLinks.length ? [shotLinks.join(" "), ""] : []),
];
const triageLine = triage
  ? `**Triage** — ${issueKind === "feature" ? "feature request" : "bug"}${
      triage.screen ? ` · ${oneLine(triage.screen)} screen` : ""
    }`
  : null;
const body = [
  `## TestFlight ${kind === "crash" ? "crash" : "feedback"}`,
  "",
  ...reportLines,
  triageLine,
  triage?.summary ? oneLine(triage.summary) : null,
  steps.length ? "" : null,
  steps.length
    ? issueKind === "feature"
      ? "**Where it would live**"
      : "**Reproduction steps**"
    : null,
  ...steps.map((s, i) => `${i + 1}. ${s}`),
  "",
  // The log is the payload of a crash report, but it is long: keep it one
  // click away so the triage stays readable.
  ...(logExcerpt
    ? [...details("Crash log", codeBlock(logText, "", MAX_LOG)), ""]
    : []),
  ...details("Screenshot notes and raw submission", [
    triage?.screenshot_notes
      ? `**Screenshots** — ${oneLine(triage.screenshot_notes)}`
      : null,
    // Apple's screenshot URLs are presigned and expire.
    shotLinks.length && expiry ? `_Screenshot links expire ${expiry}._` : null,
    triage?.screenshot_notes || (shotLinks.length && expiry) ? "" : null,
    ...codeBlock(JSON.stringify(submission, null, 2), "json"),
  ]),
  "",
  `_Filed by the ${workflowName} EAS workflow._`,
]
  .filter((line) => line !== null)
  .join("\n");

const duplicateOf = findDuplicate(openIssues, triage);
if (duplicateOf) {
  postDuplicate({
    issue: duplicateOf,
    lines: [...reportLines, triage?.summary ? oneLine(triage.summary) : null],
    workflowName,
    what: "TestFlight submission",
    result,
  });
  process.exit(0);
}

const labels = [
  "testflight",
  issueKind === "feature" ? "enhancement" : "bug",
].join(",");
const issue = fileIssue({ title, body, labels });
result.data.issue_number = String(issue.number);
result.data.issue_url = issue.url;
result.write();
log(`Filed issue #${issue.number}: ${issue.url}`);

// ── 5. Dispatch expo-bot ──────────────────────────────────────────────
dispatchIssueTriage({
  issueNumber: issue.number,
  instruction: triage?.instruction,
  baseBranch,
  workflowName,
  feature: issueKind === "feature",
  result,
});
