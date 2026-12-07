import { registerWorkflowExtension } from "/Users/stephen/.pi/agent/npm/node_modules/pi-extensible-workflows/dist/src/index.js";

export default function extension() {
  registerWorkflowExtension({
    version: "1.0.0",
    headline: "Team workflows",
    source: import.meta.url,
    functions: {
      checkAndReview: {
        description: "Run the test command, then have an agent review the result.",
        input: {
          type: "object",
          properties: {
            testCommand: { type: "string" },
            focus: { type: "string" },
          },
          required: ["testCommand"],
          additionalProperties: false,
        },
        output: { type: "object" },
        async run({ testCommand, focus = "correctness" }, { shell, agent, prompt }) {
          const tests = await shell(testCommand, { timeoutMs: 600000 });
          const review = await agent(
            prompt("Review the latest changes for {focus}. Tests exited with code {code}.\n\nOutput:\n{out}", {
              focus,
              code: tests.exitCode,
              out: tests.stdout.slice(-4000),
            }),
          );
          return { exitCode: tests.exitCode, review };
        },
      },
    },
  });
}
