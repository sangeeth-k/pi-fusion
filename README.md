# pi-fusion

`pi-fusion` is a Pi 1.12 extension for using a lead model with a persistent coding sidekick and role-based foreground/background subagents.

## Install

| Platform | Default Pi agent directory |
| --- | --- |
| Linux | `~/.pi/agent` |
| macOS | `~/.pi/agent` |
| Windows | `%USERPROFILE%\.pi\agent` |

Install this checkout into the active profile:

```sh
npm install
npm run install:profile
```

The installed entry point is `<agentDir>/extensions/pi-fusion/index.ts`. Pass `--agent-dir <directory>` or set `PI_CODING_AGENT_DIR` to use a custom profile; the CLI flag takes precedence. After copying or removing an extension while Pi is running, use `/reload`.

For an external checkout, load one copy directly:

```sh
pi -e ./index.ts
```

Do not also install another copy into the same profile.

## Provider setup

Start with Sign in with ChatGPT:

```text
/login openai
/login vercel-ai-gateway
/login baseten
```

Choose “Sign in with ChatGPT” for `/login openai`. The optional `openai-codex` provider can be selected for all GPT presets and role models with `/fusion chatgpt-provider openai-codex`; authenticate it with `/login openai-codex`. Changing this setting does not switch the currently active Solo or Fusion model. For Vercel AI Gateway, create a key restricted to Token Pass where possible. An unavailable model is shown as unavailable rather than silently replaced.

## Commands

- `/fusion` opens Solo, Fusion, Favorites, Subagents, Settings, and Status.
- `/fusion solo <preset|provider/id[:effort]>` selects solo mode.
- `/fusion pair <pairKey>` or `/fusion pair <leadRef> <sidekickRef>` selects a lead/sidekick pair.
- `/fusion chatgpt-provider <openai|openai-codex>` changes the GPT provider; without an argument, it opens the selector.
- `/fusion effort <lead|sidekick|roleName> <level>` changes thinking effort.
- `/fusion subagents` and `/fusion subagents max <n>` configure role availability and concurrency.
- `/fusion lead-tools <full|read-only>` controls write and shell tools available to the lead.
- `/fusion favorites`, `/fusion jobs`, `/fusion stats`, `/fusion status`, `/fusion path`, and `/fusion off` manage or inspect the current setup.

The `fusion_sidekick` tool is available only in Fusion mode. `fusion_subagent` and `fusion_jobs` are available when at least one role is enabled. Writable agents take the workspace writer lock; read-only roles cannot edit or write, and only the tester role may use a shell.

## Configuration

Configuration and state live under `<agentDir>/fusion/`:

- `config.json` — model presets, active mode, favorites, lead tool policy, handoff timeout, and subagent roles.
- `sessions/` — persistent sidekick and subagent transcripts, separated by project and Pi session.
- `logs/` — redacted lifecycle, duration, usage, and error metadata. Brief and task bodies are stored only as length and digest.
- `locks/` — cross-process workspace writer locks.

Configuration contains model references and preferences, never API credentials. The default subagent concurrency is 5 and is clamped to 1–16. If config JSON is corrupt, it is backed up as `config.json.bak-<timestamp>` and defaults are loaded.

## Testing

```sh
npm install
npm run typecheck
npm test
npm run test:integration
npm run test:native
FUSION_LIVE=1 npm run test:live
```

The integration suite uses Pi RPC mode and test-only scripted `streamSimple` providers registered under the built-in `openai`, `openai-codex`, `vercel-ai-gateway`, and `baseten` IDs. Pi 1.12 accepts these registrations with a replacement model list, so both default and alternate GPT preset IDs can be exercised without live credentials. Set `PI_BIN` to the resolved Pi CLI JavaScript entry point when testing a non-default installation. Live tests require provider credentials and never print their values.

## Support matrix

| Platform | Node | Pi | Status |
| --- | --- | --- | --- |
| Linux x64 (Ubuntu, Intel Xeon) | 22.24 | 1.12.0 | Native tests pass |
| macOS Apple Silicon (macOS 26.6, M4 Pro) | 24.21 | 1.12.0 | Native tests pass |
| Windows x64 (Server 2022, Intel Xeon) | 24.22 | 1.12.0 | Native tests pass |
| macOS Intel | 22.19+ | 1.12.0 | Untested: run `npm run test:native` |
| Live providers | — | 1.12.0 | Untested: run `FUSION_LIVE=1 npm run test:live` with your logins |
