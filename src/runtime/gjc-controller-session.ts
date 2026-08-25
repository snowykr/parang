import { createAgentSession, type CreateAgentSessionResult } from "@gajae-code/coding-agent/sdk";
import type { ToolDefinition } from "@gajae-code/coding-agent/extensibility/extensions/types";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { GjcControllerSessionId } from "./gjc-lane-admission.js";

export interface GjcControllerSessionOptions {
  readonly cwd: string;
  readonly agentDir: string;
  readonly preset: string;
  readonly systemPrompt: readonly string[];
  /** Controller-only catalog. Lane sessions must not be created through this API. */
  readonly toolNames: readonly string[];
  readonly customTools: readonly ToolDefinition[];
}

export interface GjcControllerSession {
  readonly id: GjcControllerSessionId;
  readonly sdk: CreateAgentSessionResult;
  dispose(): Promise<void>;
  drive(task: string, toolName: string): Promise<void>;
}

export type GjcControllerSessionFactory = (options: Parameters<typeof createAgentSession>[0]) => Promise<CreateAgentSessionResult>;

/** The controller requires exact named custom-tool forcing; the configured default model does not provide it. */
const CONTROLLER_MODEL_PATTERN = "cliproxy/gpt-5.6-luna";

/**
 * Creates the sole SDK controller in the verified worktree. The caller provides
 * a service-owned agent directory; this wrapper does not inherit a lane home or
 * expose a child-session construction path.
 */
export async function createGjcControllerSession(
  options: GjcControllerSessionOptions,
  factory: GjcControllerSessionFactory = createAgentSession,
): Promise<GjcControllerSession> {
  if (!options.cwd.startsWith("/") || !options.agentDir.startsWith("/")) {
    throw new Error("controller cwd and agentDir must be absolute service-owned paths");
  }
  if (options.preset.trim().length === 0) throw new Error("controller requires a resolved GJC preset");
  const sdk = await factory({
    cwd: options.cwd,
    agentDir: options.agentDir,
    sessionManager: SessionManager.inMemory(options.cwd),
    activeModelProfile: options.preset,
    modelPattern: CONTROLLER_MODEL_PATTERN,
    systemPrompt: [...options.systemPrompt],
    toolNames: [...options.toolNames],
    customTools: [...options.customTools],
    enableMcpAutoload: false,
    taskDepth: 0,
  });
  const id = sdk.session.sessionId as GjcControllerSessionId;
  if (id.length === 0) {
    await sdk.session.dispose();
    throw new Error("SDK returned a controller session without an identity");
  }
  return {
    id,
    sdk,
    drive: async (task, toolName) => {
      sdk.session.setForcedToolChoice(toolName);
      await sdk.session.prompt(task);
    },
    dispose: () => sdk.session.dispose(),
  };
}
