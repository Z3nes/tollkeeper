# Security Policy

## Supported Versions

Tollkeeper is currently in `0.1.x` development. Security fixes are applied to the `main` branch.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories:
- Go to **Security → Advisories → Report a vulnerability** on `https://github.com/Z3nes/tollkeeper`.

Include:
- A clear description of the issue and potential impact.
- Step-by-step reproduction instructions (or a minimal proof-of-concept).
- Your Windows version, Node.js version, and provider CLI version(s).

## In Scope

The following classes of vulnerabilities are explicitly in scope:

1. **Sandbox escape:** Any bypass of the Windows MXC AppContainer profile (filesystem, network, or process isolation) or Host-only MCP tool restrictions.
2. **Exclusion bypass:** Any way an agent can read, modify, or exfiltrate files matched by `agentExclude` (including private assets replaced by image stand-ins or omitted files) or bypass `path-policy` / `protect` rules.
3. **Credential or token exposure:** Leaking provider login tokens, environment secrets, or local dashboard session tokens into logs, reports, workspace copies, or child process environments.
4. **Process ownership / coexistence violation:** Terminating or interfering with unrelated user-launched provider CLI sessions outside Tollkeeper's Windows Job Object.
5. **Local dashboard authentication or CSRF bypass:** Unauthorized access to `127.0.0.1` API endpoints without a valid session token or via cross-origin requests.

## Out of Scope

- Vulnerabilities inside third-party provider CLIs (`codex.exe`, `claude.exe`, `agy.exe`) themselves — report those directly to their respective vendors.
- Community `generic-cli` manifests that are disabled by default and marked unqualified.
