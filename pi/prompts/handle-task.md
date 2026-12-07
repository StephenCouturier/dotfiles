---
description: Grill the task with me, implement it in a worktree, review and fix once, then hand the uncommitted change to me in nit
argument-hint: "<task>"
---

Run the bundled `handleTask` workflow for this task. Do not implement it yourself.

Launch it with the `workflow` tool: a named run whose script returns `await handleTask({ task: args.task })`, passing the task below through `args`. Leave the run in the background unless I asked to wait.

The run pauses at checkpoints. Tell me where the answers file is and that I answer by appending to it and approving, and that I review the final change in `nit`.

When the run completes, report the status, whether the fix pass ran, the test result, and any remaining findings.

Task:

$@
