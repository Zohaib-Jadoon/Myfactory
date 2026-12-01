# Self-Hosted GitHub Actions Runner Management

Myfactory integrates centralized management for local Windows and WSL2 Ubuntu self-hosted GitHub Actions runners (`D:\GitHub-Runners`).

## Architecture

- **Windows runners**: `D:\GitHub-Runners\windows\<repo>` (Windows Services under `NT AUTHORITY\NETWORK SERVICE` or non-elevated `ScheduledTask` when accessing user-scoped Android SDKs). Labels: `[self-hosted, Windows, X64, local-ci]`.
- **WSL2 Ubuntu Linux runners**: `/opt/github-runners/<repo>` inside WSL2 `Ubuntu` (`systemd` services under user `cp`, metadata mirrored in `D:\GitHub-Runners\linux\<repo>\metadata.json`). Labels: `[self-hosted, Linux, X64, local-ci]`.
- **Preserved GeoAttend runners**: `D:\actions-runner`, `D:\actions-runner-mobile`, `D:\actions-runner-web` remain untouched with label `geoattend-windows`.
- **Public repo isolation**: Public repositories stay on GitHub-hosted runners (0 billed minutes) to protect the host from untrusted fork pull requests.
- **Concurrency & resource limits**: Windows (`job-gate-start.ps1` / `job-gate-complete.ps1`) and Linux (`job-gate-start.sh` / `job-gate-complete.sh`) hooks serialize heavy builds and run worker jobs at `BelowNormal` / `nice +10`. WSL2 memory is capped in `%USERPROFILE%\.wslconfig`.

## Commands

```bash
# Discover all owned repositories, workflows, runners, and secret names
factory runners discover

# Inspect local service/task status and live GitHub online status
factory runners status [--repo <name>]

# Control runners (all or single repo)
factory runners start [--repo <name>]
factory runners stop [--repo <name>]
factory runners restart [--repo <name>]

# Validate or migrate a workflow file safely
factory runners validate --file .github/workflows/ci.yml
factory runners migrate --file .github/workflows/ci.yml --os windows --write

# Register & install a runner for a new private repository (one command)
factory runners onboard --repo <repo-name> --os windows --project <local-path> --migrate

# Diagnostics, logs, updates, cleanup, and safe removal
factory runners logs [--repo <name>] [--lines 25]
factory runners diagnose [--repo <name>]
factory runners update
factory runners cleanup [--days 14] [--dry-run]
factory runners remove --name <runner-name> --confirm
```
