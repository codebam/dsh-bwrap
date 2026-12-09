# @codebam/dsh-bwrap

Bubblewrap sandbox control for [DeepSeek Harness](https://github.com/deepseek-ai): a strict `bwrap` tool plus a `/bwrap` command family.

## What it does

- Intercepts regular `bash` tool calls via `tools/execute` and runs each command in a fresh bubblewrap jail (synthetic `$HOME`, read-only host toolchains, writable workspace, no network by default) whenever enabled (`wrapBash: true`).
- Exposes an explicit `bwrap` tool for per-call `network`, `read_only`, or `timeoutMs` overrides.
- Switches the session's jail and built-in DSH sandbox mode (`read-only`, `workspace-write`, `danger-full-access`) from `/bwrap on | off | read-only`.
- Reports status and diagnoses the host with `/bwrap doctor`.

## Install

Install the directory through **Plugins → Add plugin** (or `plugin_manager` `install_bundle` from an agent session). Bundles are per-profile: install into each profile that should have it — `web` for the Web UI, `dsh-tui` for the TUI, `headless` for one-shot runs. The bundle patch inserts one row:

```yaml
- insert:
    - id: bwrap
      name: '@codebam/dsh-bwrap'
```

## Use

```text
/bwrap status
/bwrap on                 # workspace-write for the whole session
/bwrap run -- npm ci      # one run in the strict jail
/bwrap doctor
```

The model-facing tool appears as `bwrap`:

```json
{ "command": "npm test", "description": "Run the test suite", "network": false }
```

## Configuration

The row config accepts:

| Field | Default | Meaning |
|---|---|---|
| `bwrapPath` | `bwrap` | Binary path; falls back to `/run/current-system/sw/bin/bwrap`. |
| `stateDir` | `~/.local/state/agent-sandbox` | Sandbox-owned caches, never the host's caches. |
| `wrapBash` | `true` | Intercept regular `bash` tool calls and run each in a fresh `bwrap` jail. |
| `defaultNetwork` | `false` | Default network posture for strict runs. |
| `allowUserNamespaces` | `false` | Allow nested user namespaces (needed by Chromium/Electron). |
| `gpu` | `false` | Expose `/dev/dri` and `/dev/kfd`. |
| `maxOutputChars` | `60000` | Output retained per stream. |
| `timeoutMs` | `120000` | Default wall-clock limit. |

## Profile persistence

`plugin_manager` installs into the running profile (`dsh-tui` here) and marks the bundle active immediately. This profile is managed by home-manager, so add the bundle to the Nix profile definition as well if it must survive a rebuild.

## Design notes

- No imports from DSH packages: the plugin uses only `ctx.commands`, `ctx.tools`, `ctx.systemPrompt`, and optional `ctx.get('sandboxPolicy')` / `ctx.get('terminals')`. That keeps it resilient across harness versions.
- The strict profile mounts `$HOME` as a tmpfs **before** the workspace bind, so a workspace inside the home directory stays visible.
- Caches live under `stateDir`, not the host's `~/.cache`, so a compromised build cannot poison caches the host later uses.
- `/bwrap on` closes open terminal sessions before appending the `sandbox/mode` event; the terminal backend otherwise refuses the switch.

## Limitations

Same kernel, no Docker, no nested VMs, binary network policy, no snapshots. See [`docs/DETAIL.md`](docs/DETAIL.md).

## License

MIT
