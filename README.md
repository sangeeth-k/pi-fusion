# pi-fusion

`pi-fusion` is a provider-neutral Pi extension for a lead model, a persistent sidekick, and role-based subagents. Inspired by Devin CLI Fusion, it keeps planning and review with the lead while delegating bounded work to cheaper or specialized models; you choose every model explicitly.

## Requirements

- Node.js 22.19 or newer
- Pi 1.12 or newer

## Install and update

From a terminal:

```sh
git clone https://github.com/sangeeth-k/pi-fusion.git
cd pi-fusion
npm ci
npm run install:profile
```

To update an existing checkout:

```sh
git pull
npm ci
npm run install:profile
```

Then run `/reload` in Pi. The install script copies the extension into the active profile. Use `--agent-dir <directory>` or `PI_CODING_AGENT_DIR` for another profile; the CLI flag takes precedence. You can instead load a checkout directly with `pi -e ./index.ts`, but do not load both copies in one profile.

## Quick start

1. Sign in to any provider with `/login <provider>`.
2. Run `/fusion`.
3. On first use, choose a lead model and effort, then a sidekick model and effort. Confirm the pair to start Fusion; optionally save it as a favorite.

The extension never changes a provider or model behind your back. If a saved choice needs authentication, it tells you to run `/login <provider>`.

## How the roles work

- **Lead** talks with you, plans, makes key decisions, and reviews work. In Fusion mode, it can call the sidekick and enabled subagents.
- **Sidekick** carries out the lead's instructions in a persistent child session. Its history stays separate from the lead and from other model choices.
- **Subagents** are named roles such as explorer, reviewer, or tester. Run them in the foreground or as background jobs, then inspect, cancel, or resume jobs.
- **Writer lock** serializes workspace changes by writable agents. A role with `edit`, `write`, or confirmed shell access is writable and must hold the lock.
- **Read-only roles** cannot edit or write files. Explorer and reviewer shell access requires confirmation. The lead can also use `read-only` tools to remove its write and shell tools.

## Commands

| Command | What it does | Example |
| --- | --- | --- |
| `/fusion` | Open first-run setup or the main menu | `/fusion` |
| `/fusion solo` | Choose a model for Solo mode | `/fusion solo` |
| `/fusion solo <favorite>` | Apply a Solo favorite | `/fusion solo my-reviewer` |
| `/fusion pair` | Choose lead and sidekick models | `/fusion pair` |
| `/fusion pair <lead> <sidekick>` | Apply explicit `provider/model[:effort]` choices | `/fusion pair provider/lead:high provider/helper:medium` |
| `/fusion swap` | Exchange lead and sidekick, preserving each effort | `/fusion swap` |
| `/fusion mode` | Toggle Solo and Fusion | `/fusion mode` |
| `/fusion favorites` | Apply or remove a favorite | `/fusion favorites` |
| `/fusion subagents` | Configure roles and tool permissions | `/fusion subagents` |
| `/fusion subagents max <n>` | Set concurrent jobs (1–16) | `/fusion subagents max 4` |
| `/fusion jobs` | Inspect, cancel, or resume jobs | `/fusion jobs` |
| `/fusion status` | Show roles, signed-in providers, jobs, and usage | `/fusion status` |
| `/fusion stats` | Alias for Status | `/fusion stats` |
| `/fusion effort <role> <level>` | Change a role's thinking effort | `/fusion effort lead high` |
| `/fusion lead-tools <full\|read-only>` | Set the lead's tool access | `/fusion lead-tools read-only` |
| `/fusion timeout <minutes>` | Set the handoff timeout | `/fusion timeout 30` |
| `/fusion path` | Show the loaded extension path | `/fusion path` |

Effort levels depend on the selected model. Favorites use `/fusion solo <key>` or `/fusion pair <key>`.

## Keyboard shortcuts

The defaults are `alt+f` to toggle modes and `alt+s` to swap roles. Edit them in **Settings → Keyboard shortcuts**; changes take effect after `/reload`. On macOS, Terminal or iTerm2 must send Option as Meta/Esc+ for Alt shortcuts to work. Otherwise, choose different keys in Settings.

## Settings and files

Everything is stored under `<agentDir>/fusion/`:

- `config.json`: active mode, model references and effort, favorites, last-used choices, shortcuts, timeout, and subagent settings.
- `sessions/`: persistent sidekick and subagent transcripts, separated by project and session.
- `logs/`: redacted lifecycle metadata, timing, usage, and errors. Briefs and task bodies are not logged; only lengths and digests are recorded.
- `locks/`: workspace writer-lock records.

No API credentials are stored in settings, transcripts, logs, or handoffs. Config files are written with restrictive permissions where supported. Invalid settings are backed up before defaults are loaded.

## Security

Use only providers and models you trust. The lead can delegate file changes only to roles explicitly allowed to write; those agents must acquire the workspace lock. Read-only roles are validated to exclude file-writing tools, and explorer/reviewer shell access requires confirmation. Sidekick and job prompts are bounded to the requested task and do not inherit the parent's conversation transcript. Credential-like fields are stripped from configuration, and secrets are not written to logs.

## Testing

| Command | Coverage | Credentials? |
| --- | --- | --- |
| `npm run typecheck` | TypeScript checks | No |
| `npm test` | Unit tests for config, policy, model helpers, status formatting, and paths | No |
| `npm run test:integration` | Pi RPC, fake providers, handoffs, jobs, reload, and removal | No |
| `npm run test:native` | Native environment, typecheck, unit, and integration checks | No |
| `FUSION_LIVE=1 npm run test:live` | Checks configured Solo models and Fusion pairs against live providers | Yes |

The live runner reads favorites and last-used models from the active profile. You can supply a pair explicitly:

```sh
FUSION_LIVE=1 npm run test:live -- --lead provider/lead:high --sidekick provider/helper:medium
```

Unauthenticated providers are reported as untested. If no choices are configured, the runner prints `untested: no models configured` and exits successfully.

## Troubleshooting

- **No models:** sign in with `/login <provider>`, then run `/fusion` again.
- **A favorite needs login:** use the provider shown in the message, run `/login <provider>`, and retry.
- **A shortcut does not fire:** configure Option/Alt to send Meta/Esc+ in your terminal, change the key in Settings, and run `/reload`.
- **The extension is not loaded:** run `/fusion path` to see the loaded entry, then install the profile or load the checkout with `pi -e ./index.ts`.

## Uninstall

From the checkout, run:

```sh
npm run install:profile -- --uninstall
```

This removes the installed extension directory. Remove `<agentDir>/fusion/` separately if you also want to delete saved settings, sessions, logs, and locks.

## Support matrix

| Platform | Node | Pi | Status |
| --- | --- | --- | --- |
| Linux x64 (Ubuntu, Intel Xeon) | 22.24 | 1.12.0 | Native tests pass |
| macOS Apple Silicon (macOS 26.6, M4 Pro) | 24.21 | 1.12.0 | Native tests pass |
| Windows x64 (Server 2022, Intel Xeon) | 24.22 | 1.12.0 | Native tests pass |
| macOS Intel | 22.19+ | 1.12.0 | Native tests pass (user-run) |
| Live providers | — | 1.12.0 | Untested: run `FUSION_LIVE=1 npm run test:live` with your logins |
