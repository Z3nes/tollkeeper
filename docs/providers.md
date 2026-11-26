# Provider Plugin Architecture

Tollkeeper uses a single `ProviderPlugin` interface (`src/providers/plugin.ts`) for both built-in providers (`codex`, `claude`, `antigravity`) and user-defined declarative CLI providers (`generic-cli`).

## Built-in Providers

| Provider ID | Sandbox Mode | Tool Surface | Quota Source | Surfaces |
| --- | --- | --- | --- | --- |
| `codex` | `os-sandbox` (Windows MXC AppContainer) | `native-allowed` (inside MXC) | `codexbar` | `toolless-exec`, `native-exec` |
| `claude` | `host-only` | `mcp-host-only` | `codexbar` | `native-readonly`, `native-worker-hosttool` |
| `antigravity` | `host-only` | `mcp-host-only` | `codexbar` | `native-readonly`, `native-worker-hosttool` |

Built-in adapters are wired in `src/providers/builtin-plugins.ts` and preserve all existing session, qualification, and coexistence guarantees.

---

## Adding a Provider Without Writing Code (`generic-cli`)

Any headless agent CLI that accepts a prompt (via `stdin` or a temporary file) and supports MCP host-tool injection can be added with a JSON manifest.

1. Copy one of the shipped community examples in `providers/`:
   - `providers/gemini-cli.example.json`
   - `providers/ollama-local.example.json`
2. Set `command` to the absolute `.exe` path (shell scripts such as `.cmd`, `.bat`, or `.ps1` are refused).
3. Configure `argsTemplate`, `promptDelivery` (`"stdin"` or `"file"`), `outputFormat` (`"jsonl"` or `"text"`), `mcpConfigInjection`, `modelFlag`, `effortFlag`, `donePattern`, and `errorPattern`.
4. Set `"enabled": true` when you are ready to qualify it.
5. Register the manifest path in `tollkeeper.config.json` under `"customProviders"`.

### Manifest Fields

| Field | Required | Description |
| --- | --- | --- |
| `schemaVersion` | Yes | Must be `1`. |
| `kind` | Yes | Must be `"generic-cli"`. |
| `id` | Yes | Lowercase identifier (`a-z`, `0-9`, `-`), not colliding with built-ins. |
| `displayName` | Yes | Human-readable label shown in CLI and Dashboard. |
| `enabled` | Yes | Must be `true` to take a role; community examples ship with `false`. |
| `status` | Yes | Descriptive badge (e.g., `"community / not qualified"`). |
| `command` | Yes | Absolute path to a Windows `.exe`. |
| `argsTemplate` | Yes | Array of CLI args; supports `{model}`, `{effort}`, `{promptFile}`, `{mcpConfig}`, `{cwd}`. |
| `promptDelivery` | Yes | `"stdin"` or `"file"`. |
| `outputFormat` | Yes | `"jsonl"` or `"text"`. |
| `mcpConfigInjection` | Yes | `{ "method": "flag" \| "env" \| "none", "flag"?, "envVar"? }`. |
| `modelFlag` / `effortFlag` | No | Optional flags appended if not already in `argsTemplate`. |
| `donePattern` / `errorPattern` | No | Regular expressions used by the streaming parser to detect completion or failure. |
| `requiredHelpFlags` | No | Flags verified against `--help` during offline qualification. |
| `models` | Yes | Array of `{ family, efforts, models }` entries. |

---

## Writing a TypeScript Provider Adapter

Implement `ProviderPlugin` from `src/providers/plugin.ts`:

- `id`, `displayName`, `builtin`
- `toolSurface`: `'mcp-host-only'` or `'native-allowed'`
- `sandboxMode`: `'os-sandbox'` (only if backed by an OS-level sandbox with conformance proofs) or `'host-only'`
- `quotaSource`: `'codexbar' | 'none' | 'custom'`
- `processOwnership`: Windows Job Object enforcement and allowed child image basenames
- `detect(config, scratch, signal)`: returns `{ executable, version, sha256 }`
- `buildHeadlessLaunch(...)` & `parseOutputLine(line)`: headless command construction + streaming event parser
- `discoverModels(config)`: family + effort groupings
- `qualification`: offline checks + live smoke support

---

## Qualification & Security Implications

1. **No unqualified provider may take a role.**
   Every provider binary is identified by its exact `(version, sha256)` pair in `.state/provider-versions.json` (gitignored, machine-local). If a binary updates or changes hash, it must be re-qualified before dispatch.
2. **Host-only sandbox rules apply to all `generic-cli` providers.**
   A declarative provider cannot claim `os-sandbox` mode. It always runs with:
   - `sandboxMode: "host-only"` (disposable workspace copy, never the original repo);
   - `toolSurface: "mcp-host-only"` (native shell/file tools should be disabled via CLI flags, routing workspace mutations and verification commands through Tollkeeper's Host MCP server);
   - Windows Job Object containment so only Tollkeeper-owned child processes are terminated on timeout or abort;
   - Patch-only delivery: the Host independently verifies the workspace diff and runs build/test commands before producing a patch for `tollkeeper apply`.
3. **Community examples are not audited or qualified.**
   `providers/gemini-cli.example.json` and `providers/ollama-local.example.json` are disabled by default and provided solely as starting templates. Review the target CLI's flags and sandbox/tool-disabling behavior carefully before enabling them on real repositories.
