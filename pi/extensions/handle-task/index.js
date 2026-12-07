import { registerWorkflowExtension } from "/Users/stephen/.pi/agent/npm/node_modules/pi-extensible-workflows/dist/src/index.js";

const MODELS = {
  grill: "anthropic/claude-opus-5-5:medium",
  implement: "anthropic/claude-sonnet-5-5:medium",
  review: "anthropic/claude-opus-5-5:medium",
};
const READ_TOOLS = ["read", "grep", "find", "ls", "bash"];
const MAX_GRILL_ROUNDS = 10;

const grillSchema = {
  type: "object",
  properties: {
    done: { type: "boolean" },
    frontier: { type: "string" },
    brief: { type: "string" },
  },
  required: ["done", "frontier", "brief"],
  additionalProperties: false,
};

const reviewSchema = {
  type: "object",
  properties: {
    hasFindings: { type: "boolean" },
    findings: { type: "string" },
  },
  required: ["hasFindings", "findings"],
  additionalProperties: false,
};

const implementSchema = {
  type: "object",
  properties: { summary: { type: "string" } },
  required: ["summary"],
  additionalProperties: false,
};

const quote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";

// Checkpoint prompts are capped at 1024 bytes, so long content goes in files and the prompt names the path.
const writeFile = (shell, path, text) => shell("printf '%s\\n' " + quote(text) + " > " + quote(path));

const CONTEXT_TEXT_LIMIT = 2800;

const fitText = (text, path) => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= CONTEXT_TEXT_LIMIT) return text;
  return bytes.subarray(0, CONTEXT_TEXT_LIMIT).toString("utf8") + "\n[truncated; full text in " + path + "]";
};

const slugify = (text) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "task";

const testSummary = (tests) => (tests.ran ? "exit " + tests.exitCode + "\n" + tests.output : "no test command found");

const findingsOf = (reviews) =>
  [
    ["grill-reviewer", reviews.grill],
    ["review", reviews.quality],
  ]
    .filter(([, review]) => review.hasFindings)
    .map(([name, review]) => "### " + name + "\n\n" + review.findings)
    .join("\n\n");

const needsFix = (reviews, tests) =>
  reviews.grill.hasFindings || reviews.quality.hasFindings || (tests.ran && tests.exitCode !== 0);

function grillTask(task, answersPath, briefPath, round, rejected) {
  return [
    "Run the grilling skill on this task and interview the human until you reach shared understanding.",
    "Task:\n" + task,
    "Round " + round + ". The human's answers so far are in " + answersPath + ". Read that file first and treat every answer there as settled.",
    rejected ? "The human rejected your last claim that the design was settled. Keep grilling on what is still unresolved." : "",
    "If the frontier is not empty, set done to false and put the numbered questions, each with its recommended answer, in frontier. Keep frontier under 2000 characters: ask only the questions that are ready now, briefly. If it is empty, set done to true, leave frontier empty, write the settled decisions as a brief to " + briefPath + ", and return the same text in brief.",
    "Do not implement anything. Edit no file except the brief.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function implementTask(task, brief) {
  return [
    "Implement this task in the current directory, which is an isolated worktree. Work test-first per the tdd skill.",
    "Task:\n" + task,
    "Brief (settled decisions, follow them):\n" + brief,
    "Rules: never commit, stage, stash, switch branches, reset or merge. Never add code comments. Implement only what the task and brief require. Run the full test suite once at the end. Report what you changed and the test results in summary.",
  ].join("\n\n");
}

function fixTask(reviews, tests) {
  return [
    "Address the review findings and failing tests below in the current directory. Fix a finding only if it is correct against the task and brief. If a finding is wrong, say why in summary instead of changing code.",
    "Findings:\n" + (findingsOf(reviews) || "none"),
    "Tests:\n" + testSummary(tests),
    "Same rules as before: never commit, stage, stash, switch branches, reset or merge, and never add code comments. Run the full test suite once at the end and report the results in summary.",
  ].join("\n\n");
}

function reviewTask(focus, task, brief, tests) {
  return [
    "Review the uncommitted change in the current directory against this task and brief. Inspect it yourself: run git status, git diff HEAD, and read untracked files. Review only. Never edit files, stage, or commit.",
    "Focus: " + focus,
    "Task:\n" + task,
    "Brief (settled decisions):\n" + brief,
    "Test run:\n" + testSummary(tests),
    "Set hasFindings to false only if nothing qualifies, and then leave findings empty. Otherwise set hasFindings to true and put the findings in findings, in your skill's output format with file:line references.",
  ].join("\n\n");
}

async function runTests(shell, command) {
  if (!command) return { ran: false, exitCode: null, output: "" };
  const result = await shell(command, { timeoutMs: 600000 });
  return { ran: true, exitCode: result.exitCode, output: (result.stdout + result.stderr).slice(-4000) };
}

async function detectTestCommand(shell) {
  const result = await shell("node -p \"(require('./package.json').scripts || {}).test ? 'npm test' : ''\"");
  return result.exitCode === 0 ? result.stdout.trim() : "";
}

async function review(agent, parallel, task, brief, tests) {
  return parallel("review", {
    grill: () =>
      agent(reviewTask("spec compliance against the task and brief", task, brief, tests), {
        label: "Grill reviewer",
        model: MODELS.review,
        skills: ["grill-reviewer"],
        tools: READ_TOOLS,
        outputSchema: reviewSchema,
      }),
    quality: () =>
      agent(reviewTask("code quality and correctness", task, brief, tests), {
        label: "Reviewer",
        model: MODELS.review,
        skills: ["review"],
        tools: READ_TOOLS,
        outputSchema: reviewSchema,
      }),
  });
}

async function handleTask({ task, base = "main", testCommand }, { agent, checkpoint, shell, withWorktree, parallel, phase, run: runInfo }) {
  const branch = (await shell("git rev-parse --abbrev-ref HEAD")).stdout.trim();
  if (branch !== base) return { status: "stopped", reason: "checkout is on " + branch + ", expected " + base };

  const home = (await shell('printf %s "$HOME"')).stdout.trim();
  const slug = slugify(task);
  const dir = home + "/.pi/workflows/handle-task/" + slug + "-" + runInfo.runId;
  const answersPath = dir + "/answers.md";
  const briefPath = dir + "/brief.md";
  const patchPath = dir + "/change.patch";
  await shell(
    "mkdir -p " + quote(dir) + " && { [ -f " + quote(answersPath) + " ] || printf '%s\\n' '# Answers' > " + quote(answersPath) + "; }",
  );

  phase("grill");
  let brief = "";
  let rejected = false;
  for (let round = 1; ; round += 1) {
    if (round > MAX_GRILL_ROUNDS) {
      return { status: "stopped", reason: "no shared understanding after " + MAX_GRILL_ROUNDS + " grill rounds", dir };
    }
    const grill = await agent(grillTask(task, answersPath, briefPath, round, rejected), {
      label: "Grill " + round,
      model: MODELS.grill,
      skills: ["grilling"],
      outputSchema: grillSchema,
    });
    if (grill.done) {
      const agreed = await checkpoint({
        name: "shared-understanding",
        prompt: "Shared understanding reached. Approve to implement, or reject to keep grilling. Full brief: " + briefPath,
        context: { round, brief: fitText(grill.brief, briefPath) },
      });
      if (agreed) {
        brief = grill.brief;
        break;
      }
      rejected = true;
      continue;
    }
    rejected = false;
    const frontierPath = dir + "/frontier-round-" + round + ".md";
    await writeFile(shell, frontierPath, grill.frontier);
    const answered = await checkpoint({
      name: "grill-round-" + round,
      prompt:
        "Answer the questions in the context below by appending to " + answersPath + " under a heading 'Round " + round + "'. Then approve to continue, or reject to stop. Full questions: " + frontierPath,
      context: { round, questions: fitText(grill.frontier, frontierPath) },
    });
    if (!answered) return { status: "stopped", reason: "stopped during grill round " + round, dir };
  }

  phase("implement");
  const outcome = await withWorktree(slug, async () => {
    const implementer = agent.create({
      name: "implementer",
      label: "Implementer",
      model: MODELS.implement,
      skills: ["tdd", "codebase-design"],
    });
    const command = testCommand || (await detectTestCommand(shell));
    await implementer.send(implementTask(task, brief), { outputSchema: implementSchema });
    let tests = await runTests(shell, command);
    let reviews = await review(agent, parallel, task, brief, tests);
    let fixed = false;
    if (needsFix(reviews, tests)) {
      phase("fix");
      fixed = true;
      await implementer.send(fixTask(reviews, tests), { outputSchema: implementSchema });
      tests = await runTests(shell, command);
      reviews = await review(agent, parallel, task, brief, tests);
    }
    await shell("git add -N . && git diff --binary HEAD > " + quote(patchPath));
    const stat = (await shell("git diff --stat HEAD")).stdout.trim();
    return { fixed, tests, reviews, stat };
  });

  if (!outcome.stat) return { status: "no-changes", dir, fixed: outcome.fixed, tests: outcome.tests };

  const applied = await shell("git apply --binary " + quote(patchPath));
  if (applied.exitCode !== 0) {
    return { status: "apply-failed", dir, patch: patchPath, error: applied.stderr.trim() };
  }

  phase("human-review");
  const remaining = findingsOf(outcome.reviews) || "none";
  const summaryPath = dir + "/review.md";
  await writeFile(
    shell,
    summaryPath,
    "Changed files:\n" + outcome.stat + "\n\nTests: " + testSummary(outcome.tests) + "\n\nRemaining findings:\n" + remaining + "\n\nPatch: " + patchPath,
  );
  const approved = await checkpoint({
    name: "human-review",
    prompt:
      "Review the change in nit (nit shows uncommitted changes against HEAD). Read " + summaryPath + " first. Approve to keep it, or reject to stop. Reject reverts nothing: discard the changes in nit yourself. Nothing is committed.",
    context: { patch: patchPath, fixed: outcome.fixed },
  });

  return {
    status: approved ? "approved" : "rejected",
    dir,
    patch: patchPath,
    fixed: outcome.fixed,
    tests: outcome.tests,
    remainingFindings: remaining,
  };
}

export default function extension() {
  registerWorkflowExtension({
    version: "1.0.0",
    headline: "Handle task",
    source: import.meta.url,
    functions: {
      handleTask: {
        description:
          "Grill the human on a task until shared understanding, implement it in a worktree, review and fix once, then apply the uncommitted change for human review in nit.",
        input: {
          type: "object",
          properties: {
            task: { type: "string" },
            base: { type: "string" },
            testCommand: { type: "string" },
          },
          required: ["task"],
          additionalProperties: false,
        },
        output: { type: "object" },
        run: handleTask,
      },
    },
  });
}
