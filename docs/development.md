# Developing Tezca

## Repository

| Path | What |
|---|---|
| [`server/`](../server/) | Go relay server ([README](../server/README.md)) |
| [`plugin/`](../plugin/) | Obsidian plugin (TypeScript) |
| [`proto/`](../proto/) | Protobuf wire schema, codegen script and cross-language test vectors |
| [`sim/`](../sim/) | Headless multi-client simulator against the real server |
| [`e2e/`](../e2e/) | End-to-end tests in real Obsidian ([README](../e2e/README.md)) |
| [`deploy/`](../deploy/) | Dockerfile and compose recipes |
| [`docs/`](.) | [research](research.md), [plan](plan.md), [protocol](protocol.md) |

Commands use [just](https://github.com/casey/just) and pnpm (`just` lists them).

## Run it locally

```sh
pnpm install
just server        # unclaimed server on :8080; claim at http://localhost:8080/claim?code=dev
just build         # plugin → plugin/main.js, manifest.json, styles.css
just install-plugin ~/path/to/vault
```

## Tests

```sh
just check         # typecheck + lint + test: what a change should pass before it lands
just test          # plugin tests (incl. against the real server) and Go tests with -race
just typecheck     # tsc --noEmit for plugin/, sim/ and e2e/
just lint          # gofmt and go vet for server/
just sim           # randomized multi-client simulation against the real server
just e2e [filter]  # real Obsidian windows; slow and takes over the screen (see e2e/README.md)
```

`just gen` regenerates protobuf code (needs `protoc`; `protoc-gen-go` is pinned as a Go tool in `server/go.mod` and `protoc-gen-es` in the root `package.json`), and `just gen-check` fails if the checked-in code is stale. `pnpm -C plugin vectors` regenerates the signature test vectors.

## Releasing

```sh
just release 0.3.3
```

This runs `just check`, has you read the release notes, bumps the plugin version, builds, commits, pushes and creates the GitHub release (BRAT installs from it). The version goes into `plugin/manifest.json`, which is copied to `manifest.json` at the root: Obsidian's plugin directory reads that copy, and `just check` fails if the two differ. It also adds the version to `versions.json` with the manifest's `minAppVersion`, which is how Obsidian picks an older release for someone whose app is too old for the latest (raise `minAppVersion` in `plugin/manifest.json` and the root copy when a change needs a newer Obsidian). Publishing the release also builds the server image for amd64 and arm64 and pushes it to `ghcr.io/alexjsp/tezca-server` (`.github/workflows/docker.yml`). The first time, make the package public in GitHub (**Packages → tezca-server → Package settings → Change visibility**) so Unraid and Docker can pull it without logging in.

### Release notes

Commits go straight to `main`, and their subjects are the release notes, so write them for the people using Tezca: what they can do now, or what no longer goes wrong ("A note renamed and then deleted elsewhere stays deleted"). [`scripts/release-notes`](../scripts/release-notes) turns the commits since the last tag into notes:

- **Which commits:** those that change what ships, the plugin (`plugin/src`, `styles.css`, `manifest.json`, the recovery script) or the server image (`server/` but its tests, and `deploy/Dockerfile`). Docs, tests, e2e, the simulator, deploy recipes and tooling make no note, and neither do `Release x.y.z`, `Tests: …` and `E2E: …` commits.
- **Plugin or Server:** a commit that only changes the server, or whose subject starts `Server:`, goes under **Server**; the rest under **Plugin**. If any server change is in, the notes open with **Server update needed**.
- **Overriding a subject:** a `Release-note:` trailer in the commit message replaces it: `Release-note: none` for something nobody will notice (a refactor), or the note's own words when the subject doesn't read well as one.

```sh
just release-notes 0.6.0   # print what the next release's notes would be; changes nothing
```

`just release` adds that draft to the top of [CHANGELOG.md](../CHANGELOG.md), shows it, and asks whether to publish, edit or stop. **Edit** opens CHANGELOG.md (in a Hammock editor pane when run in Hammock, otherwise `$VISUAL` or `$EDITOR`); tidy the draft there: merge notes about one feature, drop internal ones, reword. **Publish** commits CHANGELOG.md with the release and uses that version's section as the GitHub Release's notes. **Stop** leaves the edited notes in CHANGELOG.md, uncommitted, and the next `just release` of that version picks them up rather than drafting again.

To release without the prompt (from a script, or an agent with no terminal), tidy the notes first with `scripts/release-notes draft 0.7.0` and an edit of CHANGELOG.md, then run `just release 0.7.0 --yes`: it publishes that version's notes as they stand in CHANGELOG.md (drafting them if there are none) without asking. Without `--yes` and without a terminal, `just release` stops before doing anything.

## Deploying your own build to Unraid

`just deploy-unraid` builds the server on the Unraid box and restarts it, from a local `.env` (copy `.env.example`). The [Unraid template](https://github.com/alexjsp/unraid-community-apps/blob/main/templates/tezca.xml) is the way for everyone else.
