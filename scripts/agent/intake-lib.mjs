// Shared by the intake scripts (intake-testflight.mjs, intake-observe.mjs):
// the pieces that do not depend on where a report came from.
//
//   fetching   eas() runs one pinned eas-cli with --json; parseJson() reads
//              its output; triggerValue() drops an uninterpolated context
//   triage     runTriage() hands a prompt file plus facts to the agent
//              and reads back one JSON object (run-agent.sh, "triage" profile)
//   filing     listOpenIssues(), openIssuesSection() and findDuplicate()
//              for the duplicate check; fileIssue(), commentOn() and the
//              bot comment shapes; dispatchIssueTriage() starts
//              expo-bot-issue.yml and posts the status comment
//   result     createResult() writes /tmp/intake/result.json, the contract
//              intake.sh reads: { kind, issue_number, issue_url, run_url,
//              duplicate, skipped }
//
// Each intake script keeps only its own fetch, facts, prompt, and issue
// body. INTAKE_DRY_RUN=1 prints the issue, comments, and dispatch instead
// of touching GitHub or EAS, so a script can be rehearsed on a laptop.
// Logs go to stderr so stdout stays quiet for the calling shell.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export const log = (...a) => console.error(...a);
export const DRY_RUN = process.env.INTAKE_DRY_RUN === "1";

export const WORK = "/tmp/intake";
/** A fresh work directory; returns its path. */
export function prepareWorkDir() {
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  return WORK;
}

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
/** The mention that drives the bot: "botHandle" in package.json. */
export const BOT = process.env.BOT_HANDLE || pkg.botHandle || "@expo-bot";

// ── eas-cli ───────────────────────────────────────────────────────────
// One pinned eas-cli, the same one comment-lib.sh's `eas` wrapper runs
// (intake.sh exports EAS_CLI_VERSION from it).
export const EAS_CLI = `eas-cli@${process.env.EAS_CLI_VERSION || "27.10.0"}`;

// eas-cli prints progress to stderr with --json, but be defensive and
// start parsing at the first JSON bracket.
export function parseJson(text) {
  const starts = ["{", "["].map((c) => text.indexOf(c)).filter((i) => i >= 0);
  if (!starts.length) throw new Error("no JSON in eas-cli output");
  return JSON.parse(text.slice(Math.min(...starts)));
}

/** Runs `eas <args> --json --non-interactive` and parses its output. */
export function eas(args) {
  const out = execFileSync(
    "npx",
    ["--yes", EAS_CLI, ...args, "--json", "--non-interactive"],
    {
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  return parseJson(out);
}

/**
 * A value from the workflow trigger context, or "" when the context was
 * not available. Seen in practice: EAS passed the trigger expression
 * through as literal text (`${{ app_store_connect.beta_feedback.id }}`),
 * so anything that still names the context, or an expression, is dropped.
 */
export function triggerValue(name, contextName) {
  const value = (process.env[name] ?? "").trim();
  if (!value || value.includes("${{") || value.includes(`${contextName}.`))
    return "";
  return value;
}

// ── Result file ───────────────────────────────────────────────────────
/**
 * The result intake.sh reads. `write()` after every change so a crash
 * mid-way still leaves the fields filled so far.
 */
export function createResult(initial = {}) {
  const data = {
    kind: "bug",
    issue_number: "",
    issue_url: "",
    run_url: "",
    duplicate: false,
    // A reason when nothing was dispatched on purpose; "" otherwise.
    skipped: "",
    ...initial,
  };
  const write = () =>
    writeFileSync(`${WORK}/result.json`, JSON.stringify(data, null, 2));
  write();
  return { data, write };
}

// ── Markdown helpers ──────────────────────────────────────────────────
export const oneLine = (s) => String(s).replace(/\s+/g, " ").trim();
/** Each line of `text` as a markdown quote; a placeholder when empty. */
export const quoteLines = (text, placeholder = "_No message._") =>
  text
    ? String(text)
        .split("\n")
        .map((l) => `> ${l}`)
    : [`> ${placeholder}`];
/** A folded `<details>` block; `lines` may hold nulls, which are dropped. */
export const details = (summary, lines) => [
  `<details><summary>${summary}</summary>`,
  "",
  ...lines.filter((l) => l !== null),
  "",
  "</details>",
];
/** A fenced code block, truncated to `max` characters with a note. */
export function codeBlock(text, lang = "", max = 30000) {
  const body = String(text ?? "");
  const lines = ["```" + lang, body.slice(0, max), "```"];
  if (body.length > max)
    lines.push(`_Truncated to the first ${max} characters._`);
  return lines;
}

// ── GitHub ────────────────────────────────────────────────────────────
function gh(args, { parse = true } = {}) {
  const out = execFileSync("node", ["scripts/agent/gh.mjs", ...args], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  return parse ? JSON.parse(out.trim().split("\n").pop()) : out;
}

/**
 * Open issues carrying `label`, newest first, so an intake can mark a
 * repeat report instead of filing a near-identical issue. An empty list
 * on failure: the duplicate check is skipped, not the intake.
 */
export function listOpenIssues(label, limit = 30) {
  try {
    return gh(["list-issues", label, String(limit)]);
  } catch {
    log(`Could not list open ${label} issues; skipping the duplicate check.`);
    return [];
  }
}

/**
 * The "## Open <heading> issues" section the triage prompt ends with.
 * `quoteOf(issue)` returns the one line that best identifies the issue
 * (the tester's words, the exception message) or "".
 */
export function openIssuesSection(openIssues, heading, quoteOf) {
  if (!openIssues.length) return `\n\n## Open ${heading} issues\n\n(none)\n`;
  const items = openIssues.map((i) => {
    const quote = oneLine(quoteOf(i) ?? "").slice(0, 240);
    return `- #${i.number} — ${i.title}${quote ? `\n  "${quote}"` : ""}`;
  });
  return `\n\n## Open ${heading} issues\n\n${items.join("\n")}\n`;
}

/**
 * The issue the triage marked as a duplicate, when it is one of the open
 * issues the agent was shown. A made-up number would attach the report to
 * an unrelated thread, so only a listed issue counts.
 */
export function findDuplicate(openIssues, triage) {
  return (
    openIssues.find((i) => i.number === Number(triage?.duplicate_of)) ?? null
  );
}

export function fileIssue({ title, body, labels }) {
  if (DRY_RUN) {
    log(
      `--- would file issue (dry run) ---\nTitle: ${title}\nLabels: ${labels}\n\n${body}\n---`,
    );
    return { number: 0, url: "https://github.com/dry-run/issue" };
  }
  // Labels must already exist on the repo; unknown names are dropped.
  return gh(["create-issue", title.slice(0, 120), body, labels]);
}

export function commentOn(number, text) {
  if (DRY_RUN) {
    log(`--- would comment on #${number} (dry run) ---\n${text}\n---`);
    return;
  }
  gh(["comment", String(number), text], { parse: false });
}

/**
 * Adds a repeat report to the issue it duplicates and stops: the existing
 * issue already has a triage (and often a PR), so nothing is dispatched;
 * a human can comment the bot handle there to re-run it. `lines` are the
 * report's own facts (meta line, quote, screenshots); `workflowName` and
 * `what` ("TestFlight submission", "Observe error") fill the comment.
 */
export function postDuplicate({ issue, lines, workflowName, what, result }) {
  const body = [
    `## 🤖 Duplicate ${what}`,
    "",
    `**Status:** 🔁 Another report of this problem — not filed as a new issue, and not re-triaged.`,
    "",
    ...lines,
    "",
    `_Posted by the ${workflowName} EAS workflow. Comment \`${BOT}\` here to triage again._`,
  ]
    .filter((line) => line !== null)
    .join("\n");
  commentOn(issue.number, body);
  result.data.duplicate = true;
  result.data.kind = `duplicate of #${issue.number}`;
  result.data.issue_number = String(issue.number);
  result.data.issue_url = issue.url;
  result.data.run_url = issue.url;
  result.write();
  log(
    `Duplicate of #${issue.number}; added the report there and stopped: ${issue.url}`,
  );
}

// ── Triage agent ──────────────────────────────────────────────────────
/**
 * Runs the triage agent on `promptPath` plus the given sections and reads
 * back one JSON object. Returns null when there are no agent credentials
 * (AGENT_AVAILABLE from use_agent_token optional) or the agent wrote no
 * usable JSON; the caller then files from the facts alone.
 * `required` names the field that proves the JSON is usable (title).
 */
export function runTriage({
  promptPath,
  sections,
  name = "triage",
  required = "title",
  maxTurns = 20,
  timeout = "6m",
}) {
  if (process.env.AGENT_AVAILABLE !== "1") return null;
  const triageFile = `${WORK}/${name}.json`;
  const promptFile = `${WORK}/${name}-prompt.md`;
  const prompt =
    readFileSync(promptPath, "utf8") +
    sections.join("") +
    `\n\nWrite the JSON object to ${triageFile}.\n`;
  writeFileSync(promptFile, prompt);
  rmSync(triageFile, { force: true });
  log("Running the triage agent...");
  // The result file is the contract; run-agent.sh ignores the CLI's exit code.
  spawnSync(
    "bash",
    [
      "scripts/agent/run-agent.sh",
      "run",
      "--prompt-file",
      promptFile,
      "--profile",
      "triage",
      "--max-turns",
      String(maxTurns),
      "--timeout",
      timeout,
    ],
    { encoding: "utf8", stdio: "inherit" },
  );
  try {
    const parsed = JSON.parse(readFileSync(triageFile, "utf8"));
    if (parsed && typeof parsed === "object" && parsed[required]) return parsed;
  } catch {
    // fall through
  }
  log("Triage agent wrote no usable JSON; filing from the facts alone.");
  return null;
}

// ── Dispatch ──────────────────────────────────────────────────────────
/**
 * Starts expo-bot-issue.yml on the filed issue and posts the status
 * comment. The job runs on a default-branch checkout, so the uploaded
 * project is the code the issue is validated against and the base for the
 * fix PR. Returns the run URL, or "" when the dispatch failed (the comment
 * then says how to retry; the caller decides whether that fails the job).
 */
export function dispatchIssueTriage({
  issueNumber,
  instruction,
  baseBranch,
  workflowName,
  feature = false,
  result,
}) {
  const args = [
    "--yes",
    EAS_CLI,
    "workflow:run",
    ".eas/workflows/expo-bot-issue.yml",
    "--input",
    `issue_number=${issueNumber}`,
    "--input",
    `instruction=${oneLine(instruction ?? "")}`,
    "--input",
    `base_branch=${baseBranch}`,
    "--input",
    "auto_verify=true",
    "--non-interactive",
  ];
  let runUrl = "";
  let started = false;
  if (DRY_RUN) {
    log(`--- would run (dry run) ---\nnpx ${args.join(" ")}`);
    runUrl = "https://expo.dev/dry-run";
    started = true;
  } else {
    const dispatch = spawnSync("npx", args, {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    const text = `${dispatch.stdout ?? ""}\n${dispatch.stderr ?? ""}`;
    process.stderr.write(text);
    runUrl = text.match(/https:\/\/expo\.dev[^\s]*/)?.[0] ?? "";
    started = dispatch.status === 0 && Boolean(runUrl);
  }

  // One comment shape for every bot post: "## 🤖 <stage>", a bold status or
  // verdict line, a short list, and a "_Posted by ..._" footer. The result
  // comment from expo-bot-issue.yml uses the same "Agent triage" heading.
  if (started) {
    result.data.run_url = runUrl;
    result.write();
    commentOn(
      issueNumber,
      `## 🤖 Agent triage

**Status:** 🔄 ${
        feature
          ? "Confirming the capability is missing today"
          : "Replicating the report"
      } on an EAS cloud simulator — [follow the run](${runUrl})

_Verdict and evidence land here; ${
        feature
          ? "once confirmed, an implementation"
          : "if it replicates, a fix"
      } PR follows and is verified on a second simulator. Posted by the ${workflowName} EAS workflow._`,
    );
    return runUrl;
  }
  commentOn(
    issueNumber,
    `## 🤖 Agent triage

⚠️ **Could not start the triage workflow.** The dispatch error is in the ${workflowName} run logs on EAS. Comment \`${BOT}\` here to retry.

_Posted by the ${workflowName} EAS workflow._`,
  );
  log("expo-bot-issue dispatch failed.");
  return "";
}
