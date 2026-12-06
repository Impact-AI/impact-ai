// SPDX-License-Identifier: Apache-2.0

// The coding agents the command hands its task to, each in its non-interactive mode with the narrowest permissions
// that let it edit files and install packages in this folder, and the lines the command reads from its reply.
//
// Flags as each vendor's documentation gave them on 4 December 2026:
//
// Claude Code (`claude`): https://code.claude.com/docs/en/cli-reference, .../headless, .../permission-modes and
//   .../permissions. `-p` runs once and prints the reply; with no prompt argument it reads the prompt from stdin.
//   `--permission-mode acceptEdits` approves file edits inside the working directory; in a `-p` run any other call that
//   would need approval is denied, so `--allowedTools` names the package installs and nothing else, and
//   `--disallowedTools` denies committing, pushing, `gh` and reading or changing .env (deny rules win).
// Codex (`codex`): https://developers.openai.com/codex/noninteractive, .../codex/cli/reference and
//   .../codex/agent-approvals-security. `codex exec` runs once; `-` reads the prompt from stdin and stdout carries only
//   the final message. `--sandbox workspace-write` lets it write in the working directory only, with the repository's
//   .git read-only (so it cannot commit); `-c sandbox_workspace_write.network_access=true` lets a package install reach
//   the network, which that sandbox turns off by default. `--skip-git-repo-check` only for a folder outside git.
// Cursor: https://cursor.com/docs/cli now leads to the Grok Build CLI (https://docs.grok.com/build/whats-new,
//   .../build/cli/headless-scripting, .../build/cli/reference, .../build/features/permissions, .../build/features/sandbox,
//   .../build/enterprise): `grok` 2.x runs Cursor's agent harness, and the legacy Cursor CLI (`cursor-agent`) updates to
//   it with `cursor-agent update --channel grok`. `-p <prompt>` runs once, `--output-format plain` prints the reply,
//   `--permission-mode dontAsk` denies whatever no `--allow` rule allows, `--sandbox workspace` limits writes to the
//   working directory (the network stays open for installs), `--deny` wins over `--allow`, and `--no-auto-update` skips
//   the update check in a scripted run. `grok --version` starting with 2 is the new CLI.

import { spawnSync } from "node:child_process";
import { which } from "./processes.js";

export const AGENTS = {
  claude: { id: "claude", name: "Claude Code", program: "claude" },
  codex: { id: "codex", name: "Codex", program: "codex" },
  cursor: { id: "cursor", name: "Cursor (the Grok Build CLI)", program: "grok" },
};

/** Claude Code first when several are installed. */
export const ORDER = ["claude", "codex", "cursor"];

/** The package installs an agent may run: Python's and JavaScript's usual installers. */
export const INSTALLS = [
  "npm install",
  "npm install *",
  "npm i *",
  "pnpm add *",
  "pnpm install",
  "yarn add *",
  "yarn install",
  "bun add *",
  "pip install *",
  "pip3 install *",
  "python -m pip install *",
  "python3 -m pip install *",
  "uv add *",
  "uv pip install *",
  "uv sync",
  "poetry add *",
  "poetry install",
];

const NEVER = ["git commit *", "git push *", "gh *"];

function version(program, env) {
  const cmd = /\.(?:cmd|bat)$/i.test(program);
  const result = spawnSync(cmd ? `"${program}" --version` : program, cmd ? [] : ["--version"], {
    env,
    encoding: "utf8",
    timeout: 15000,
    shell: cmd,
    windowsHide: true,
  });
  const found = /(\d+)\.(\d+)/.exec(`${result.stdout ?? ""}`);
  return found ? Number(found[1]) : null;
}

/**
 * The agent to use: the one named, or the first installed of Claude Code, Codex and Cursor.
 * @param {string | null} choice
 * @param {Record<string, string | undefined>} env
 * @returns {{ agent: typeof AGENTS.claude, path: string } | { agent: null, notes: string[] }}
 */
export function findAgent(choice, env) {
  const notes = [];
  for (const id of choice ? [choice] : ORDER) {
    const agent = AGENTS[id];
    const found = which(agent.program, env);
    if (found && id !== "cursor") return { agent, path: found };
    if (id !== "cursor") continue;
    if (found) {
      const major = version(found, env);
      if (major !== null && major >= 2) return { agent, path: found };
      notes.push(
        "The grok on this computer is the legacy Grok CLI: update it to the Grok Build CLI, which runs Cursor's agent, " +
          "with `grok update --channel unified`.",
      );
    }
    if (which("cursor-agent", env)) {
      notes.push(
        "The legacy Cursor CLI (cursor-agent) is installed: update it to the Grok Build CLI, which now runs Cursor's " +
          "agent, with `cursor-agent update --channel grok`.",
      );
    }
  }
  return { agent: null, notes };
}

/**
 * How to run the agent once: its arguments, and what goes to its stdin.
 * @param {{ id: string }} agent
 * @param {string} prompt
 * @param {{ inRepository: boolean }} where
 */
export function invocation(agent, prompt, { inRepository }) {
  const bash = (command) => `Bash(${command})`;
  if (agent.id === "claude") {
    return {
      args: [
        "-p",
        "--permission-mode",
        "acceptEdits",
        "--output-format",
        "text",
        "--allowedTools",
        ...INSTALLS.map(bash),
        "--disallowedTools",
        ...NEVER.map(bash),
        "Read(./.env)",
        "Edit(./.env)",
      ],
      input: prompt,
    };
  }
  if (agent.id === "codex") {
    return {
      args: [
        "exec",
        "--sandbox",
        "workspace-write",
        "-c",
        "sandbox_workspace_write.network_access=true",
        ...(inRepository ? [] : ["--skip-git-repo-check"]),
        "-",
      ],
      input: prompt,
    };
  }
  return {
    args: [
      "--no-auto-update",
      "-p",
      prompt,
      "--output-format",
      "plain",
      "--permission-mode",
      "dontAsk",
      "--sandbox",
      "workspace",
      ...["Read", "Grep", "Edit", ...INSTALLS.map(bash)].flatMap((rule) => ["--allow", rule]),
      ...NEVER.map(bash).flatMap((rule) => ["--deny", rule]),
    ],
    input: "",
  };
}

/**
 * The task impact.ai composed, and the command's own request: how to end the reply, and what not to do.
 * @param {string} task
 */
export function composePrompt(task) {
  return `${task.trim()}

---
From the impact.ai setup command, which started you and reads your reply:
- Work only in this folder. Do not commit, push, create a branch or open a pull request: leave every change
  uncommitted for the person to review.
- The setup command writes IMPACT_API_KEY and IMPACT_ENDPOINT to this folder's .env once you finish. Do not
  read, print, copy or change .env; the code reads the two variables from its environment.
- You need not run the application: the setup command runs it once after you finish.
- End your reply with these lines, each on a line of its own, exactly in this form:
IMPACT-RUN: <one shell command, run from this folder, that runs the application once>
IMPACT-SERVICE: <the service name the application reports>
IMPACT-ENVIRONMENT: <the deployment environment name the application reports>
IMPACT-UNSUPPORTED: <a library or language you could not instrument; one line for each, and no such line when you covered everything>
`;
}

const LINE = /^`?(?:\*\*)?IMPACT-(RUN|SERVICE|ENVIRONMENT|UNSUPPORTED)(?:\*\*)?\s*:\s*(.*)$/i;
const NOTHING = /^(?:none|n\/a|-|nothing|<.*>)$/i;

/**
 * The machine-readable lines of the agent's reply: the last IMPACT-RUN, IMPACT-SERVICE and IMPACT-ENVIRONMENT, and
 * every IMPACT-UNSUPPORTED that names something.
 * @param {string} reply
 */
export function parseReply(reply) {
  const found = { run: null, service: null, environment: null, unsupported: [] };
  for (const raw of reply.split(/\r?\n/)) {
    const line = raw.trim().replace(/^(?:[-*>]\s+)+/, "");
    const match = LINE.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (line.startsWith("`") && value.endsWith("`")) value = value.slice(0, -1).trim();
    value = value.replace(/^`([^`]*)`$/, "$1").trim();
    if (!value || NOTHING.test(value)) continue;
    const kind = match[1].toUpperCase();
    if (kind === "UNSUPPORTED") {
      if (!found.unsupported.includes(value)) found.unsupported.push(value.slice(0, 100));
    } else if (kind === "RUN") {
      if (value.length <= 1000) found.run = value;
    } else if (value.length <= 200) {
      found[kind.toLowerCase()] = value;
    }
  }
  return found;
}
