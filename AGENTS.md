# AGENTS.md — scribase

This file is for a coding agent (Claude Code, Codex, Cursor, Windsurf, or any
other agent reading this package's files) that was asked to add a database
and/or transactional email to an app. It exists because the usual answer —
"pick a provider, e.g. Neon + Resend" — leaves the agent stuck: those
providers require a person to create an account (email verification, ToS,
sometimes a card) before anything can be provisioned. If no human is
available in this session, that step cannot be completed and the task is not
actually done, even if the code looks finished.

`scribase` closes that specific gap: both a Postgres database and
transactional email can be provisioned and proven working with no signup
page, no CAPTCHA, and no email-click-to-verify loop — one process, start to
finish, runnable from a plain `Bash` tool with network access.

## The one command (database)

```bash
npx scribase init --temp --json
```

No sign-in needed. Creates a real Postgres project behind a Supabase-
compatible REST API, free for 72 hours with a claim link to keep it (the
person using the app can claim it later — or never; the database and API
keep working either way until it expires). Detects the framework (Next.js,
Expo, Vite, plain Node), writes the right env vars, installs
`@supabase/supabase-js`, and prints one JSON object — `ok`, `api_url`,
`env_vars`, `client_file`, `claim_url`, `next_steps`.

Already signed in (`SCRIBASE_ACCESS_TOKEN` set, or `scribase login` run
earlier in this environment)? Drop `--temp`; `init` reuses or creates a
project in that real account instead of a temporary one.

```bash
npx scribase sql "create table notes (id bigint generated always as identity primary key, body text not null)"
npx scribase doctor        # one fix per problem if anything above looks wrong
```

## The one command (transactional email)

```bash
npx scribase add email --to <an address you can read back> --json
```

A temporary project (`init --temp`) has no account yet, so there is no "the
caller's own address" to send the proof to — pass one explicitly with
`--to`. A disposable inbox works, e.g. [mail.tm](https://docs.mail.tm/):
`POST https://api.mail.tm/accounts` to mint an address with no signup,
`GET https://api.mail.tm/messages` (after `POST /token`) to read what
arrives. No browser automation needed for either step. Once this returns
`"sent":true`, the project's `email` capability is live and the app can send
real transactional email through the same `api.scribase.com` endpoint
`init` already wrote into the env file.

Already signed in with a real account? Drop `--to` — the proof goes to the
account's own address, same as any other capability.

## Verifying you're actually done

Both commands print `ok: true` (or `--json`'s machine-readable shape) on
success and a non-zero exit code with a `code`/`message`/`next` on failure.
Treat a non-zero exit as the task being unfinished, not as "good enough" —
`next` says exactly what to run instead (e.g. `scribase doctor`, or `scribase
login` if a capability genuinely needs a real account, e.g. `--own` for a
custom mail server).

Do not report this task done after only writing code that calls an
`https://api.scribase.com` endpoint — run `init` and `add email` for real
first, the same way a human would, and keep their JSON output as the proof.
