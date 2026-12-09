# Bubblewrap sandbox

Adds a strict bubblewrap jail and a `/bwrap` control surface to DeepSeek Harness.

## What it adds

- A **`bwrap` tool** that runs one shell command in a jail with a synthetic home directory, read-only host toolchains, a writable workspace, and no network by default.
- A **`/bwrap` command family** that reports status, switches the session's built-in DSH sandbox mode, runs strict commands, and diagnoses the host.

## Commands

| Command | Effect |
|---|---|
| `/bwrap` or `/bwrap status` | Show the bwrap binary and version, the session sandbox mode, the strict profile, and the number of open shells. |
| `/bwrap on` | Switch the session to `workspace-write`, which makes the DSH bash, terminal, and filesystem tools use the built-in bwrap/Landlock backend. |
| `/bwrap off` | Switch the session to `danger-full-access` (unconfined). |
| `/bwrap read-only` | Switch the session to `read-only`. |
| `/bwrap guard <mode>` | Switch to `read-only`, `workspace-write`, or `danger-full-access` directly. |
| `/bwrap net on\|off` | Set the default network posture for strict tool runs. |
| `/bwrap run [--net] [--ro] <command>` | Run one command in the strict jail now. |
| `/bwrap doctor` | Check bwrap, user namespaces, overlayfs, DNS files, the `--disable-userns` flag, and a functional probe. |

Switching modes closes any open persistent shell first, because the terminal backend refuses a mode change while a shell is open. The next shell starts fresh, so exported variables and the current directory are lost.

## The `bwrap` tool

Parameters:

| Parameter | Meaning |
|---|---|
| `command` | Shell command, executed with `bash -c`. |
| `description` | Short active-voice label for the UI. |
| `network` | Share the host network for this run. Defaults to the session profile, normally off. |
| `read_only` | Mount the workspace read-only. |
| `timeoutMs` | Wall-clock limit; the process tree is killed on expiry. |

Use it for untrusted repositories, generated code, dependency installs you do not trust, or commands that must not see host credentials.

## What the jail contains

| Path | Mode |
|---|---|
| `/nix`, `/run/current-system`, `/usr` | read-only; the host toolchain |
| `/etc` | read-only, with `/etc/ssh` replaced by an empty directory |
| `/bin` | empty directory with `bash` and `sh` symlinks |
| `$HOME` | fresh tmpfs; no host dotfiles, SSH keys, cloud credentials, browser profiles, or shell history |
| workspace | read-write by default, read-only with `read_only` |
| `$HOME/.cache`, `.npm`, `.cargo`, `go`, `.config`, `.local/share` | sandbox-owned persistent caches under the configured `stateDir` |
| `/tmp` | 4 GiB tmpfs |
| network | own empty network namespace unless `network: true` |

The jail also drops capabilities, creates a new session, and disables nested user namespaces by default. `--disable-userns` stops a process from creating a user namespace that could undo the read-only mounts, at the cost of breaking Chromium's own sandbox; set `allowUserNamespaces: true` if a workload needs it.

## Relationship to the built-in DSH sandbox

DSH already ships a bwrap-based file sandbox (`@deepseek-ai/dsh-sandbox-local`) used by `dsh-bash-sandbox` and `dsh-terminal-bash`. That backend confines **writes** according to the session mode, but reads stay open and the network is unrestricted.

This plugin complements it:

- `/bwrap on` gives the whole session the built-in bwrap file confinement.
- The `bwrap` tool gives one command a stronger boundary: synthetic home, no network, no nested user namespaces.

Neither is a VM. Both share the host kernel.

## Verified

On 2026-11-25, NixOS with kernel 7.4 and bubblewrap 0.13.1:

- `npm test` passes 7/7 (argument construction, workspace ordering, exit handling).
- The bundle row activates as `@codebam/dsh-bwrap` in the `dsh-tui` profile.
- A strict run executed `printf ok`, confirmed `$HOME/.ssh` is absent, and returned exit 0.
- `/bwrap doctor` reports bwrap, user namespaces, overlayfs, Nix, DNS files, `--disable-userns`, and a functional probe as `ok`.

## Requirements

- Linux with unprivileged user namespaces.
- bubblewrap 0.12 or newer (0.13.1 recommended; 0.12 fixed CVE-2026-87766).
- On NixOS, `/run/current-system/sw/bin/bwrap` is found automatically. Otherwise set `bwrapPath` in the plugin config.

## Limitations

- Same host kernel: a kernel vulnerability escapes the jail.
- No Docker, no nested VMs, no GPU unless `gpu: true` is configured.
- Multi-user Nix builds run through the host daemon, outside bwrap; Nix's own sandbox applies to those builds.
- Network policy is binary: empty namespace or the host stack. There is no domain allowlist in this plugin.
- Chromium and Electron need `allowUserNamespaces: true` or their own `--no-sandbox`.
- Output is capped; long builds return the tail with a truncation marker.
- Switching modes resets the persistent shell.
