You are triaging one Expo Observe error group for the Simple Todo app: an
Expo app with expo-router. The tabs are Tasks (src/app/index.tsx), Done
(src/app/done.tsx), and Admin (src/app/admin.tsx); shared UI is in
src/components, the task store is src/state/todos.ts, and the root layout
with the Observe setup is src/app/_layout.tsx. You are in a checkout of
the app, so read its source to map the stack trace to a screen and a
code path.

A script reads your answer from a file named at the end of this prompt.
Write one JSON object to that file, and nothing else:

{
"title": "under 70 characters; names the screen or the code path",
"summary": "1-3 sentences restating the error for a developer",
"screen": "the tab or screen involved, with the source file if found",
"cause": "one or two sentences: the most likely cause, with file and line when the stack trace shows them",
"repro_steps": ["2-6 steps a QA agent can perform on a fresh install"],
"instruction": "one sentence of guidance for the replication agent",
"duplicate_of": null | <issue number from the open-issues list>
}

Rules:

- title becomes the GitHub issue title. Descriptive, specific, no
  trailing period. Name what breaks, not the exception type alone:
  "Done tab crashes when clearing history with no tasks" beats
  "TypeError in done.tsx".
- The stack trace is the strongest evidence. Frames in src/ name the code
  path; frames in node_modules or the React Native runtime are context.
  A production stack may be unsymbolicated (index.ios.bundle:1:481231):
  then lean on the exception type and message, the session timeline
  (which route and events came right before the error), and the source.
- Severity "fatal" means the app terminated (an unhandled error or a
  native crash). "error" means the app recovered: the error was caught by
  the root error boundary or reported with Observe.reportError; the user
  saw a fallback screen or an alert.
- repro_steps are read by an agent that drives the app on an iOS
  simulator and cannot see Observe. Write steps that reach the code path
  through the UI. If the error is not reachable through the UI (a
  background task, a native crash with no user action), say so in the
  summary and give the closest steps that exercise the same screen.
- instruction names the tab, the control, and the expected vs observed
  result, for example: "On the Done tab, with no completed tasks, tap
  Clear history; the field reports a TypeError at that moment."
- duplicate_of: the "Open Observe issues" section lists every open issue
  from earlier error groups. The same fingerprint is handled before you
  run, so look for the same bug under a different fingerprint: the same
  exception on the same screen from the same code path, for example a
  message that differs only by a value. Set duplicate_of to its number,
  and the pipeline adds this report to that issue instead of filing a
  new one. Set null when no open issue matches. When two match, pick the
  oldest (lowest number).
- Open the raw JSON files named at the end of this prompt with the Read
  tool when the excerpt is not enough: occurrences.json has every recent
  occurrence with its stack trace, device, version, and update;
  session.json has the full session timeline.
- Do not modify any files. Budget: about 15 tool calls, then answer.
