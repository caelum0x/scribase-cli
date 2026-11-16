# Changelog

## 0.3.0 (2026-11-16, not yet published)

- The claim line `init` prints, `init --help`, `doctor` and the README now
  match the live sign-up: free for 14 days, no card, and one project stays
  free after that. The old "sign up + card check" wording is gone.
- `init` prints the UTC time a temporary project is deleted next to its claim
  link (`deleted_at_utc` and `keep` in `--json`).

- `npx scribase connect [tool...]` writes the Scribase MCP server into every
  AI coding tool this machine has (Claude Code via `claude mcp add`, Cursor,
  VS Code, Codex, Windsurf, Zed) in one idempotent command. `--dry-run` shows
  what would change; `--tool <id>` (repeatable) configures exactly those
  tools regardless of detection. Never writes a token or secret — every
  client's own MCP OAuth flow runs on first use instead.

## 0.2.0 (2026-11-11)

- `npx scribase init` is temporary-first: with no sign-in it creates a 72-hour
  temporary project and prints a claim link; `--account`, `--watch` and
  `scribase doctor` are new.
- `npx scribase init` prints the project URL and, for a temporary project, the
  claim link as soon as the backend is live, before the Vercel push and the
  client-library install.
- `scribase add <capability>` (analytics, deploy, flags, uptime, ai, billing,
  consent, …) wires one capability into the project and prints proof JSON of
  the first real event.
- `scribase ota deploy|rollback|status` for over-the-air updates, and
  `scribase migrate` runs the real plan/lint/apply route.
- `init` detects SvelteKit and scaffolds its `$env/static/public` client; the
  generated plain-Node client auto-loads `.env`.
- The default region id is `eu-frankfurt` (it names the city, not a hosting
  provider). Projects created with the earlier `oci-eu-frankfurt-1` label keep
  working unchanged.
- `prepublishOnly` runs `scripts/check-npm-tarball.mjs --gitleaks`: the publish
  stops if the tarball holds an env file, a key file, a file outside the allow
  list, or a secret-looking string.
