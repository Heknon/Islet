/// <reference path="./assets.d.ts" />
import COMPONENTS_SH from "./components.sh" with { type: "text" };
import type { ComponentName, IsletCustomizations } from "@islet/protocol";

/** The command that shows a component is in the image. */
export const COMPONENT_COMMANDS: Record<ComponentName, string> = {
  node: "node",
  t3: "t3",
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  python: "python3",
  uv: "uv",
  "code-server": "code-server",
};

export const AGENT_COMPONENTS = ["claude-code", "codex", "opencode"] as const satisfies readonly ComponentName[];

export const ALL_COMPONENTS = Object.keys(COMPONENT_COMMANDS) as ComponentName[];

/**
 * What an environment needs from its image or the bundle: python and uv always; a runtime's components
 * only when it is requested: t3 for t3-server, code-server for code-server, the agent CLIs for the agents
 * runtime (which t3-server requires), narrowed to the agents the spec names, and node with any of them (the
 * agent CLIs run on it; code-server carries its own). Islet's own program is compiled and needs none of them.
 */
export function neededComponents(islet: Pick<IsletCustomizations, "agents">, runtimes: readonly string[]): ComponentName[] {
  const agentsRun = runtimes.includes("agents") || runtimes.includes("t3-server");
  const agents = !agentsRun ? [] : islet.agents ? AGENT_COMPONENTS.filter((agent) => islet.agents!.includes(agent)) : AGENT_COMPONENTS;
  return [
    ...(agents.length ? (["node"] as const) : []),
    ...(runtimes.includes("t3-server") ? (["t3"] as const) : []),
    ...agents,
    "python",
    "uv",
    ...(runtimes.includes("code-server") ? (["code-server"] as const) : []),
  ];
}

/**
 * components.sh: POSIX sh, run as `sh -c "$script" islet-components <command> …` in Kubernetes init
 * containers and from the bundle as lib/components.sh (bootstrap), so every place decides alike.
 */
export const componentsScript = () => COMPONENTS_SH;
