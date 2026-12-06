# impact.ai setup command

Run it in your application's folder:

```sh
npx @impactai/setup
```

It connects the application to [impact.ai](https://impact.ai) in one sitting: you allow it in the browser, the coding
agent already on your computer adds the instrumentation, the command writes one ingest key to `.env`, the application
runs once, and the command finishes when impact.ai has received its first trace and checked it.

## What it does

1. **Checks before anything.** In a git repository that tracks `.env` it stops, since the key would be committed with
   it: stop tracking it (`git rm --cached .env`) and run the setup again. With uncommitted files it says how many and
   asks whether to go on. When `.env` already holds `IMPACT_API_KEY` it asks before replacing it. It finds the coding
   agent. Stopping at any of these changes nothing, with no sign-in.
2. **Signs in.** It starts a setup with the computer's name, the folder's name and the language its manifests show
   (`pyproject.toml`, `requirements.txt` or `setup.py` for Python, `package.json` for JavaScript), opens the allow page
   in the browser and prints its address too, for a computer without one. An Owner or Admin of the Workspace allows
   it; denied, or nobody allowing within 10 minutes, ends `Failed: not allowed`.
   It prints the Workspace, the Product, the key's name and whether the Product keeps message text, and holds the key
   in memory.
3. **Hands one task to the coding agent.** The task comes from impact.ai and holds no key, and neither does the folder
   while the agent works: the key is written only once the agent has finished. The agent runs once, in its
   non-interactive mode, with the narrowest permissions that let it edit files and install packages in this folder
   (below). It must not commit: a commit, or a switch of branch, fails the setup.
4. **Writes the key.** `IMPACT_API_KEY` and `IMPACT_ENDPOINT` go to `.env` in the folder (a new `.env` is readable by
   you only), and `.env` goes to `.gitignore` unless git already ignores it. When the agent said it could not cover a
   library or language, the command changes nothing more and points you to the exporter route, with the key in
   `.env`.
5. **Runs the application once.** It shows the command the agent found and runs it when you confirm, with the two
   variables from `.env` in its environment.
6. **Waits for the trace.** It reads the setup's status every 3 seconds and prints the trace when it arrives, then
   `Checked: 14 checks ran, nothing flagged` (or the checks that flagged) with the trace's address. An application that
   keeps running, such as a server, is stopped at the end.

The ingest key goes to `.env` and to the run's environment only: never to the terminal (anything printed, the agent's
and the application's output included, has it replaced by `[ingest key]`), the agent's task or environment, a log, or a
commit.

## Requirements

* Node.js 22 or later. The command has no dependencies: it runs on Node.js's own modules.
* One coding agent, signed in: Claude Code (`claude`), Codex (`codex`) or Cursor's agent, which now ships as the Grok
  Build CLI (`grok` 2.x). Claude Code is used when several are installed; `--agent` picks one. The legacy Cursor CLI
  (`cursor-agent`) updates to it with `cursor-agent update --channel grok`.
* git, when the folder is a repository: the command reads where `HEAD` is and what is uncommitted, and writes nothing to
  git.

## Options

| Option | |
|---|---|
| `--url <origin>` | impact.ai's address; `IMPACT_URL` does the same. Without either, the production app. `https://` only, or `http://` on this computer |
| `--agent claude\|codex\|cursor` | the coding agent to use |
| `-y`, `--yes` | answer yes to every question, for a run without a terminal; without it and without a terminal, every question is answered no |
| `-h`, `--help`, `-v`, `--version` | |

`BROWSER` names the program that opens the allow page (`none`: only print it).

## Exit codes

| Code | |
|---|---|
| 0 | Checked: impact.ai received the trace and checked it |
| 3 | Set up, but no checked trace: no trace arrived within 15 minutes of the run starting, one arrived but was not checked yet, or impact.ai could not be reached while waiting |
| 1 | Failed: not allowed, stopped, the agent failed or committed, or the run failed before any trace |
| 2 | Usage: an unknown option or a wrong value |

Once signed in, a failure is reported to impact.ai with the step it stopped at and a reason that holds no secret, so the
setup in the browser says what happened. The working tree stays as the agent left it.

## What the coding agent may do

Each agent runs once, from this folder, as its vendor's documentation describes it (read on 4 December 2026; the flags
are in [src/agents.js](src/agents.js)):

| Agent | Mode | May | May not |
|---|---|---|---|
| Claude Code | `claude -p --permission-mode acceptEdits`, the task on stdin | edit files in the folder; run the package installs it is allowed (`npm install`, `pip install`, `uv add` and the like) | any other command (a `-p` run denies what would ask); `git commit`, `git push`, `gh`, reading or changing `.env` (denied outright) |
| Codex | `codex exec --sandbox workspace-write -c sandbox_workspace_write.network_access=true -`, the task on stdin | write in the folder; reach the network, for package installs | write outside the folder, or to `.git` (so it cannot commit) |
| Cursor (Grok Build CLI) | `grok -p <task> --permission-mode dontAsk --sandbox workspace` | read, search and edit; the same package installs | anything else (`dontAsk` denies what no rule allows); write outside the folder; `git commit`, `git push`, `gh` |

The agent is asked to end its reply with lines the command reads: `IMPACT-RUN:` (the command that runs the application
once), `IMPACT-SERVICE:` (the service name it set), `IMPACT-ENVIRONMENT:` and one `IMPACT-UNSUPPORTED:` for each library
or language it could not cover. When it names no run command, the command asks you for one.

## When no trace arrives

The command says what to check: that the application reads `IMPACT_API_KEY` and `IMPACT_ENDPOINT` (from `.env`
or its environment) when it starts, that it can reach the ingest address from this computer, and that the run makes a
model call. The setup's page in impact.ai, whose address it prints, keeps following it.

## Without the coding agent: the exporter route

For a library or language the agent cannot cover, or without an agent, point the application's OpenTelemetry exporter
at impact.ai yourself, from the two variables in `.env`:

```sh
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<the value of IMPACT_ENDPOINT>
OTEL_EXPORTER_OTLP_TRACES_HEADERS=authorization=Bearer%20<the value of IMPACT_API_KEY>
```

## Develop

`make test-setup` runs the tests (`node --test`): a fake impact.ai that speaks the setup protocol, fake coding agents on
the PATH, and folders of their own. The command is plain JavaScript (ES modules), because Node.js does not strip types
in `node_modules`; types are in JSDoc. Publishing to npm is a separate, manual step.
