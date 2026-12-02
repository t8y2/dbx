---
name: dbx-mcp
description: "Configure and use the DBX MCP server (@dbx-app/mcp-server) so coding agents can list DBX connections, explore schemas, run safe SQL/Redis/MongoDB operations, and open tables in DBX Desktop. Use when the user asks to wire MCP, query databases through Model Context Protocol, or troubleshoot dbx-mcp-server."
---

# DBX MCP Server

Use the official DBX MCP server to reach databases already configured in DBX. The npm package `@dbx-app/mcp-server` launches a Rust `dbx-mcp` binary; Node.js is only the launcher.

## Install and configure

Preferred client config (documented run command):

```json
{
  "mcpServers": {
    "dbx": {
      "command": "npx",
      "args": ["-y", "@dbx-app/mcp-server"]
    }
  }
}
```

Global install alternative:

```bash
npm install -g @dbx-app/mcp-server
```

Then run `dbx-mcp-server` (or `mcp-server`) as the MCP command. Do not install with `--no-optional`; platform binaries ship as npm optional dependencies.

This repository ships the same config in root `.mcp.json` for Claude Code and Codex plugins.

## Operating modes

- **Local (default):** reads DBX connection storage and executes supported connections in-process. DBX Desktop does not need to stay open for native SQL/Redis/MongoDB paths.
- **Web / Docker:** set `DBX_WEB_URL` (and `DBX_WEB_PASSWORD` when the Web login requires a password) in the MCP client env.
- **Portable Windows:** set `DBX_DATA_DIR` to the `data` directory next to `DBX.exe` (the folder that contains `dbx.db`), not to the file itself.

Access policy lives in **DBX Settings → MCP** (connection allowlist plus Read only / Data read/write / Full access). Client configs do not need permission env vars to grant access. `DBX_MCP_ALLOW_WRITES=0` or `false` can only force the current process read-only; it never widens a saved policy.

## Tool workflow

1. Call `dbx_list_connections` (or read resource `dbx://connections`) and confirm the target connection with the user when more than one fits.
2. Use `dbx_list_databases`, `dbx_list_tables`, `dbx_describe_table`, or `dbx_get_schema_context` before inventing table or column names.
3. Prefer `dbx_query` for a single read-only SQL statement. Use `dbx_execute_query` when the task needs broader SQL/MongoDB shell execution (default 100 rows, `max_rows` up to 1000).
4. Use `dbx_execute_redis_command` for Redis and MongoDB shell commands through `dbx_execute_query` when applicable.
5. Use `dbx_open_session` / `dbx_close_session` only when a pinned stateful SQL session is required.
6. `dbx_open_table` and `dbx_execute_and_show` require a running DBX Desktop instance.
7. Never store passwords in connection notes; listings may surface notes to MCP clients.

## Safety

- Treat DBX MCP policy, connection scopes, production protections, and database privileges as hard upper bounds.
- Do not bypass a blocked write/DDL by switching to another client or inventing credentials.
- Salesforce writes are a two-step confirm flow (`dbx_salesforce_prepare_write` then `dbx_salesforce_apply_write`) and need the per-connection Allow DML switch.
- Prefer the CLI skill (`dbx`) for shell-only workflows; use MCP when the agent speaks MCP tools/resources.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Optional platform package missing | Reinstall without `--no-optional`; check `node -p 'process.platform + "-" + process.arch'` |
| Alpine / musl Linux | Published Linux packages need glibc; Alpine is unsupported |
| `dbx.db` not found | Set `DBX_DATA_DIR` to the directory containing `dbx.db` |
| Desktop UI tools fail | Start DBX Desktop; queries can still run without it on supported native connections |
| Agent/JDBC databases fail | Install the matching agent and JRE from DBX Driver Manager |
| `better-sqlite3` / Node ABI errors | Upgrade `@dbx-app/mcp-server`; current runtime is Rust and does not use that addon |

Details: [packages/mcp-server/README.md](../../packages/mcp-server/README.md) and https://dbxio.com.
