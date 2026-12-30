# Security Policy

opencode-powerline is a TUI plugin that runs inside [OpenCode](https://opencode.ai). It displays live session metrics and, for some providers, reads your existing provider credentials from OpenCode (or the environment) to query the provider's own usage API.

## Supported versions

The project is pre-1.0. Security fixes land on `main` and in the latest published version; older releases are not patched separately.

| Version | Supported |
| --- | --- |
| Latest `main` / latest release | Yes |
| Older versions | No |

## Reporting a vulnerability

Please **do not** open a public issue, discussion, or pull request for a suspected vulnerability.

Report it privately through GitHub's vulnerability reporting:

**https://github.com/z01L/opencode-powerline/security/advisories/new**

(Repository → **Security** → **Report a vulnerability**.)

Include as much of the following as you can:

- a description of the issue and its impact;
- steps to reproduce, or a minimal proof of concept;
- affected version or commit, and your OS / Node.js / OpenCode versions;
- any suggested fix, if you have one.

Never include real API keys, tokens, or other credentials in a report. Use redacted or test values.

This is a small, unfunded project maintained on a best-effort basis. You can expect an initial acknowledgement when possible, and I will coordinate disclosure with you through the private advisory. Please allow time for a fix before publishing details.

## Scope

In scope:

- credential handling by this plugin, including reading keys via OpenCode's credential surface or environment variables;
- destinations that receive credentials or request data (see below);
- disclosure of credentials or other sensitive data through rendering, logging, errors, or shared state;
- dependency or supply-chain issues introduced by this repository's code or pinned dependencies.

Out of scope:

- vulnerabilities in OpenCode itself, the terminal, or a provider's API — report those to the respective project or provider;
- a user's own leaked, revoked, or overly permissive API keys;
- issues that require an already compromised host, account, or OpenCode process;
- social engineering or physical access.

## How the plugin handles credentials and network access

This is the intended security model; deviations from it are worth reporting.

- **Credentials are read, never stored.** Keys come from OpenCode's credential store (the active entry for the provider) or, if none is stored, from the documented environment variables (`CMD_API_KEY`, `AI_GATEWAY_API_KEY`, `VERCEL_OIDC_TOKEN`).
- **Credentials go only to the canonical provider origin**, as a `Bearer` header over HTTPS:
  - `https://api.commandcode.ai` — CommandCode billing reads;
  - `https://ai-gateway.vercel.sh` — Vercel AI Gateway credits reads.
  A user-configured base URL or proxy is not used for these calls.
- **Model catalog reads** go to `https://models.opencode.ai` and carry no credentials.
- **Nothing is logged or sent elsewhere.** The plugin has no telemetry, does not write keys to disk, and does not spawn processes. Failed requests return no data and keep the last reading on the line.
- **No outbound requests beyond the above.** The plugin adds no other network traffic.

If you find code or behavior that contradicts any of these statements, please report it privately using the process above.
