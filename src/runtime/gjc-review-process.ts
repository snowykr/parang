import { GJC_REVIEW_EXECUTION_POLICY } from "./gjc-review-policy.js";

/** Embedding API owns tool authority; stdout carries only the terminal assistant text. */
export async function runReviewProcess(preset: string, prompt: string): Promise<void> {
  const agentDir = process.env.GJC_CODING_AGENT_DIR;
  if (!agentDir) throw new TypeError("Review SDK requires its dedicated provider state directory");
  const [{ SessionManager }, { createAgentSession }] = await Promise.all([
    import("@gajae-code/coding-agent"),
    import("@gajae-code/coding-agent/sdk"),
  ]);
  const { session } = await createAgentSession({
    ...GJC_REVIEW_EXECUTION_POLICY,
    cwd: process.cwd(),
    agentDir,
    sessionManager: SessionManager.inMemory(process.cwd()),
    hasUI: false,
  });
  const abort = () => {
    void session.abort();
  };
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  try {
    if (!(await session.activateModelProfileForControl(preset)))
      throw new Error("Review model preset was not activated");
    await session.prompt(prompt);
    const messages = session.state.messages;
    let index = messages.length - 1;
    while (index >= 0 && messages[index]?.role !== "assistant") index -= 1;
    const final = messages[index];
    if (
      final?.role !== "assistant" ||
      final.stopReason === "error" ||
      final.stopReason === "aborted" ||
      final.content.some((part) => part.type === "toolCall")
    )
      throw new Error("Review analysis did not produce a terminal assistant result");
    const text = final.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    if (!text.trim()) throw new Error("Review analysis result is empty");
    process.stdout.write(text);
  } finally {
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
    await session.dispose();
  }
}

if (import.meta.main) {
  const [preset, ...extra] = process.argv.slice(2);
  if (!preset || extra.length) throw new TypeError("Expected review preset only; host prompt must use stdin");
  const prompt = await Bun.stdin.text();
  if (!prompt.trim()) throw new TypeError("Expected host prompt on stdin");
  await runReviewProcess(preset, prompt);
}
