# @dazld/cclsp

[![npm version](https://badge.fury.io/js/@dazld/cclsp.svg)](https://www.npmjs.com/package/@dazld/cclsp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/node/v/@dazld/cclsp.svg)](https://nodejs.org)

> Fork of [ktnyt/cclsp](https://github.com/ktnyt/cclsp) with added `execute_command` support for custom LSP commands.

**cclsp** is an MCP server that bridges Language Server Protocol (LSP) servers with LLM-based coding agents via the Model Context Protocol. It provides robust symbol resolution that handles the line/column imprecision common with AI assistants.

This fork adds `execute_command` — a generic tool for invoking `workspace/executeCommand`, and `codeActions` unlocking the full power of language-server-specific commands (e.g., clojure-lsp's `clean-ns`, `extract-function`, `thread-first`, etc.).

## Quick Start

```bash
npm install -g @dazld/cclsp
```

### 1. Create `cclsp.json` in your project root

```json
{
  "servers": [
    {
      "extensions": ["clj", "cljs", "cljc", "edn"],
      "command": ["clojure-lsp"],
      "rootDir": "/absolute/path/to/your-project"
    }
  ]
}
```

### 2. Create `.mcp.json` in your project root

```json
{
  "mcpServers": {
    "cclsp": {
      "command": "cclsp",
      "env": {
        "CCLSP_CONFIG_PATH": "/absolute/path/to/your-project/cclsp.json"
      }
    }
  }
}
```

### 3. Add to `.gitignore`

Both config files contain absolute paths, so they're machine-specific:

```
.mcp.json
cclsp.json
.lsp/
```

### 4. Restart Claude Code

First run takes ~10-30s for the LSP server to index (cached after that).

## MCP Tools

### Standard LSP Tools

| Tool | What it does |
|---|---|
| `find_definition` | Jump to where a symbol is defined |
| `find_references` | Find all usages, with enclosing symbols and structured locations |
| `resolve_var_surface` | Resolve one fully qualified Clojure Var to its definition and owner-enriched references |
| `resolve_var_surfaces` | Resolve up to four related anchored Vars as one ordered semantic audit |
| `find_workspace_symbols` | Search symbols by name pattern |
| `get_hover` | Type info + docstrings |
| `get_diagnostics` | Errors/warnings for a file |
| `find_implementation` | Find interface implementations |
| `prepare_call_hierarchy` | Set up call hierarchy queries |
| `get_incoming_calls` | Who calls this function? One-shot; no prepare call required |
| `get_outgoing_calls` | What does this function call? Includes external library targets |
| `rename_symbol` | Rename across entire workspace |
| `rename_symbol_strict` | Rename at exact position |
| `get_code_actions` | List available code actions at a position/range |
| `apply_code_action` | Apply a code action by title |
| `inspect_runtime` | Inspect bounded server, workspace, LSP, queue, and outstanding-request state |
| `restart_server` | Restart or reinitialize one exact workspace LSP |

`find_references`, `get_incoming_calls`, and `get_outgoing_calls` return compact
text for people and structured content for agents. Reference results name the
smallest enclosing symbol when document symbols are available. Call results
preserve non-file targets such as symbols inside dependency JARs instead of
failing the whole query.

For `find_references`, use the compact arguments `file` and `symbol`.
`file_path` and `symbol_name` remain accepted as compatibility aliases.
Position-based call-hierarchy tools likewise prefer `file`; `file_path`
remains accepted.

Use `resolve_var_surface` when a downstream structural tool needs the complete
semantic surface for one Clojure Var. Supply `var` as `namespace/name`. The
operation refuses zero or multiple workspace definitions instead of guessing.
Its compact text is for transcripts. Its structured result is the handoff to a
lossless source tool such as clj-surgeon.

In a multi-project server, also supply the caller's `workspace_root`. Each
Clojure server may declare project-relative `sourceRoots`. cclsp maps the Var's
namespace to `.clj`, `.cljc`, and `.cljs` candidates and queries only matching
workspaces. The result separates `requested_workspace_root` from
`authoritative_workspace_root` and records the selection plus every queried
outcome. If any configured Clojure workspace lacks source-root metadata, cclsp
returns `semantic-workspace-metadata-incomplete` without starting another
language server. A complete shortlist is limited to four roots; a larger set
returns `semantic-workspace-shortlist-too-large`. It never claims uniqueness
from a partial workspace search and never fans one miss out to every configured
workspace.

When a lossless source reader already knows the definition, include its exact
`source_anchor` instead of repeating fuzzy workspace-symbol discovery. Use
`resolve_var_surfaces` for one architectural question involving up to four
ordered anchored Vars. Every result is complete or contains its own typed
refusal. A document-symbol timeout recovers only the exact workspace: cclsp
waits for the old process to exit, initializes its replacement, retries once,
and returns the old/new sessions and PIDs in `semantic_recovery`.

Use `inspect_runtime` before reading logs or inspecting processes. With no
arguments it returns the server instance and all configured workspace
summaries. Add `workspace_root` for one workspace or `request_id` for one
active or queued semantic request. The compact result stays transcript-sized;
structured content includes the config hash, LSP session, child PID,
initialization state, outstanding JSON-RPC calls, semantic queue, recoveries,
last initialization error, canonical workspace CWD, active lease count,
last-use time, idle age, eviction eligibility, and the shared pool limits.

The shared server defaults to four concurrently leased workspace roots, eight
warm `clojure-lsp` children, one initialization handshake at a time, and a
ten-minute idle TTL. A fifth active root waits. A ninth resident evicts only an
unleased, initialized worker with no outstanding request, using deterministic
LRU order. The following positive-integer environment variables override the
defaults:

| Variable | Default |
|---|---:|
| `CCLSP_MAX_ACTIVE_WORKSPACES` | `4` |
| `CCLSP_MAX_RESIDENT_WORKSPACES` | `8` |
| `CCLSP_MAX_INITIALIZATIONS` | `1` |
| `CCLSP_IDLE_TTL_MS` | `600000` |

Reap events include the exact canonical CWD and child PID. cclsp removes the
worker from routing before sending `SIGTERM`; initializing, leased, or
outstanding workers are never capacity or TTL victims.

`/healthz` binds readiness to the stateful runtime generation. It returns 503
with `runtime_current=false` and `restart_required=true` when core LSP source
changed after the live runtime was constructed. A root-scoped `restart_server`
can also initialize a configured workspace whose failed child is no longer
running; success waits for the replacement initialization barrier.

### `execute_command` (new in this fork)

Execute any custom LSP command via `workspace/executeCommand`. This unlocks language-server-specific refactoring and code actions that go beyond standard LSP operations.

**Parameters:**

- `file_path`: Path to a file (used to resolve which LSP server to use)
- `command`: The command name (e.g., `"clean-ns"`, `"extract-function"`)
- `arguments`: Command-specific arguments (optional, typically `[file-uri, line, character]`)

**Example — clojure-lsp `clean-ns`:**

```
> Using cclsp.execute_command
  file_path: "src/my_app/core.clj"
  command: "clean-ns"
  arguments: ["file:///path/to/src/my_app/core.clj", 1, 1]

Result: Successfully executed "clean-ns".
Modified files:
- /path/to/src/my_app/core.clj
```

#### clojure-lsp commands available via `execute_command`

| Command | What it does |
|---|---|
| `clean-ns` | Sort/remove unused requires and imports |
| `add-missing-libspec` | Auto-add require for unresolved symbol |
| `extract-function` | Extract expression into a new function |
| `inline-symbol` | Inline a var at its usage sites |
| `thread-first` / `thread-last` | Convert nested calls to threading macros |
| `thread-first-all` / `thread-last-all` | Thread all applicable forms |
| `unwind-thread` / `unwind-all` | Reverse threading |
| `move-to-let` / `expand-let` / `introduce-let` | Let binding refactorings |
| `cycle-coll` | Toggle between `{}` `[]` `()` `#{}` |
| `cycle-privacy` | Toggle public/private |
| `create-test` | Generate test stub for current fn |

This works with any LSP server that supports custom commands — not just clojure-lsp.

### Code Actions

Code actions provide LSP-powered refactorings and quick fixes. Use the two-step workflow:

1. **`get_code_actions`** — discover what's available at a position or range
2. **`apply_code_action`** — apply one by its title

**Example — extract function:**

```
> Using cclsp.get_code_actions
  file_path: "src/core.ts"
  line: 10
  character: 1
  end_line: 25
  end_character: 1

Result: 3 code action(s) available:
  1. Extract function
  2. Extract constant
  3. Move to a new file

> Using cclsp.apply_code_action
  file_path: "src/core.ts"
  line: 10
  character: 1
  end_line: 25
  end_character: 1
  title: "Extract function"

Result: Applying code action: "Extract function"
Modified files:
- /path/to/src/core.ts
```

Code actions work with any LSP server — the available actions depend on what the server supports (e.g., clojure-lsp offers `clean-ns`, `thread-first`, etc. as code actions too).

## Configuration

### Multi-project setup

```json
{
  "servers": [
    {
      "extensions": ["clj", "cljs", "cljc", "edn"],
      "command": ["clojure-lsp"],
      "rootDir": "/path/to/project-a",
      "sourceRoots": ["src", "test", "dev"]
    },
    {
      "extensions": ["clj", "cljs", "cljc", "edn"],
      "command": ["clojure-lsp"],
      "rootDir": "/path/to/project-b",
      "sourceRoots": ["src", "test"]
    },
    {
      "extensions": ["ts", "tsx", "js", "jsx"],
      "command": ["typescript-language-server", "--stdio"],
      "rootDir": "/path/to/project-c"
    }
  ]
}
```

### Configuration options

- `extensions`: Array of file extensions this server handles
- `command`: Command array to spawn the LSP server
- `rootDir`: Working directory for the LSP server (optional, defaults to `.`)
- `sourceRoots`: Project-relative Clojure source roots used to shortlist the
  workspace for fully qualified Var resolution. Omit to require the safe
  all-configured fallback.
- `restartInterval`: Auto-restart interval in minutes (optional)
- `requestTimeout`: Interactive LSP request timeout in milliseconds (optional, default: 30000)
- `initializationTimeout`: Cold LSP initialization timeout in milliseconds (optional, defaults to `requestTimeout`)
- `initializationOptions`: LSP server initialization options (optional)

### Alternative: setup wizard

```bash
npx @dazld/cclsp setup        # project-level config
npx @dazld/cclsp setup --user # user-level config
```

## When to use `restart_server`

| Change type | LSP auto-detects? | Need restart? |
|---|---|---|
| Edit file contents (save) | Yes | No |
| Add new file | Yes | No |
| `git mv` / rename files | No | Yes |
| Delete files | Partial | Yes to be safe |
| Change `deps.edn` (new deps) | No | Yes |

## Development

```bash
make setup       # pinned repo-local Bun; no global Bun required
make check       # lint, typecheck, and the complete unit suite
make dev-http    # restart-on-save MCP at http://127.0.0.1:7890/mcp
make status      # loopback health proof
```

`make dev-http CCLSP_CONFIG_PATH=/absolute/project/cclsp.json` keeps one
loopback Streamable HTTP entrance stable while TypeScript changes reload. The
MCP client reconnects after a reload; the coding-agent process does not need to
restart. A stable Node supervisor owns one Bun HTTP child, waits for the prior
generation to exit, and then starts the replacement. This prevents overlapping
language-server state during reload. Use the ordinary no-argument command for
the original stdio MCP.

The service environment must include every project tool that its language
servers invoke. For Clojure, that includes both `clojure-lsp` and `clojure`.
When launchd or another supervisor starts cclsp, pass the invoking shell's PATH
instead of relying on the supervisor's minimal default. Also supply a UTF-8
locale. The development supervisor and HTTP runtime default missing `LANG` and
`LC_ALL` to `C.UTF-8`, and `/healthz` publishes the effective values. A
language-server child that is alive but has not answered `initialize` is not
ready.

## Credits

Original project by [ktnyt](https://github.com/ktnyt/cclsp). This fork is maintained by [dazld](https://github.com/dazld).

## License

MIT
