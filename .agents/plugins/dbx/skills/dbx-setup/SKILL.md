---
name: dbx-setup
description: "Install and verify the DBX database client stack for coding agents: DBX Desktop (connection manager), @dbx-app/cli, the official agent skill via dbx agent setup, and @dbx-app/mcp-server. Use when the user needs first-time setup, upgrades, doctor diagnostics, or help choosing CLI vs MCP."
---

# Set up DBX for coding agents

DBX stores connection profiles once; the desktop app, CLI, and MCP server reuse them. Agents should install the pieces the workflow needs, then verify with `dbx doctor --json` or an MCP `dbx_list_connections` call.

## 1. DBX Desktop (connection manager)

Download from https://github.com/t8y2/dbx/releases/latest or https://dbxio.com.

- macOS Homebrew: `brew install --cask dbx`
- Windows Scoop: `scoop bucket add dbx https://github.com/t8y2/scoop-bucket && scoop install dbx`
- Windows WinGet: see the repository README Install section
- Docker / self-hosted Web: see the README Self-Hosted section; agents then point CLI/MCP at `DBX_WEB_URL`

Create or import the databases the user cares about inside DBX before expecting CLI or MCP listings to succeed.

## 2. CLI

```bash
npm install -g @dbx-app/cli
# or
brew tap t8y2/tap && brew install dbx-cli
```

Native archives are also published on `packages-v*` GitHub Releases (`dbx-cli-<platform>.tar.gz` / `.zip`). Verify checksums from `CLI-SHA256SUMS` when installing offline.

Install the bundled official CLI skill for shell-capable agents:

```bash
dbx agent setup
dbx agent status
```

Default skill path: `~/.agents/skills/dbx`. Use `--skills-dir` when the agent reads a different root. `--force` overwrites unmanaged or locally edited skill files.

## 3. MCP server

```bash
npx -y @dbx-app/mcp-server
# or
npm install -g @dbx-app/mcp-server
```

Wire the documented config:

```json
{
  "mcpServers": {
    "dbx": { "command": "npx", "args": ["-y", "@dbx-app/mcp-server"] }
  }
}
```

Configure allowlists and execution mode in **DBX Settings → MCP**. For Web backends set `DBX_WEB_URL` / `DBX_WEB_PASSWORD`. For Windows portable builds set `DBX_DATA_DIR` to the `data` folder that contains `dbx.db`.

## 4. Verify

```bash
dbx doctor --json
dbx capabilities --json
dbx connections list --json
```

If `dbx` is missing, install the CLI. If connections are empty, open Desktop (or Web) and add them. If MCP starts but lists nothing, check `DBX_DATA_DIR` / `DBX_WEB_URL` and the MCP allowlist.

## Which surface to use

| Goal | Prefer |
| --- | --- |
| Shell scripts, Codex CLI pipelines, JSON/CSV pipes | `dbx` CLI (+ `dbx` skill) |
| IDE agents with MCP tool calling | MCP server (+ `dbx-mcp` skill) |
| Open a table visually / show results in UI | Desktop via `dbx open` or MCP `dbx_open_table` / `dbx_execute_and_show` |
| Redis interactive / stateful SQL sessions | MCP (CLI `dbx query` is single-statement) |

## Safety defaults

- CLI queries and MCP `dbx_query` are read-only by default.
- Never enable writes or dangerous SQL unless the user approves the exact statement.
- Do not bypass DBX policy with another driver or raw credential use.
- Do not print passwords, tokens, or secret payloads from storage.

After setup, follow the `dbx` skill for CLI workflows and the `dbx-mcp` skill for MCP tools.
