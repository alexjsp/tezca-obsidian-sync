# Agent guidance

## Commits

- Commit subjects become the release notes ([docs/development.md](docs/development.md#release-notes)), so write them as one plain sentence for the people using Tezca: what they can now do, or what no longer goes wrong. Start server-only changes with `Server:`, test-only ones with `Tests:`.
- For a change to the plugin or server nobody will notice (a refactor, a comment), add a `Release-note: none` trailer to the commit message. `just release-notes` shows what the next release's notes would be.

## Tests

- `just test` runs the plugin tests (vitest, including real-server tests) and the Go tests with `-race`. Run these freely.
- **Ask before running the end-to-end suite** (`just e2e`, anything under `e2e/`, or any script that launches Obsidian via wdio-obsidian-service). It opens several real Obsidian windows that keep coming to the front and take keyboard focus, which interrupts whatever the user is doing. Get approval for each run, say which specs you want to run and why, and keep the run as narrow as possible (`just e2e <filter>`).
- `just sim` (the headless simulator) doesn't open windows and is fine to run.
