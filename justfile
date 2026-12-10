default:
  @just --list

# Machine-specific recipes, if this checkout has any (gitignored)
import? "local.just"

# Install workspace dependencies
install:
  pnpm install

# Build the Obsidian plugin (plugin/main.js)
build:
  pnpm -C plugin build

# Run plugin, server and protocol tests
test:
  pnpm -C plugin test
  go -C server test -race ./...

# Typecheck the plugin, simulator and e2e specs
typecheck:
  pnpm -C plugin exec tsc --noEmit
  pnpm -C sim exec tsc --noEmit
  pnpm -C e2e exec tsc --noEmit

# Check Go formatting and run go vet
lint:
  #!/usr/bin/env bash
  set -euo pipefail
  unformatted=$(gofmt -l server)
  [ -z "$unformatted" ] || { echo "gofmt needed:" >&2; echo "$unformatted" >&2; exit 1; }
  go -C server vet ./...

# Regenerate protobuf code (needs protoc; the Go and TS plugins are pinned)
gen:
  ./proto/gen.sh

# Fail if the generated protobuf code is out of date with proto/
gen-check: gen
  git diff --exit-code -- server/internal/pb plugin/src/proto

# Fail if manifest.json at the root (what Obsidian's plugin directory reads) differs from plugin/manifest.json
manifest-check:
  @cmp -s manifest.json plugin/manifest.json || { echo "manifest.json differs from plugin/manifest.json; copy plugin/manifest.json over it" >&2; exit 1; }

# Everything a change should pass before it lands: typecheck, lint, manifests and tests
check: typecheck lint manifest-check test

# Randomized multi-client simulation against the real server
sim *args="--runs 5 --steps 200 --clients 4":
  pnpm -C sim start {{args}}

# Run the server locally (unclaimed; claim at http://localhost:8080/claim?code=dev)
[no-exit-message]
server:
  TEZCA_CLAIM_CODE=dev TEZCA_DATA_DIR=${TEZCA_DATA_DIR:-/tmp/tezca} go -C server run ./cmd/tezca-server

# Build and (re)start the server on Unraid
deploy-unraid:
  ./scripts/deploy-unraid

# Build the plugin and install it into a vault's .obsidian/plugins/tezca-sync
install-plugin vault: build
  mkdir -p {{quote(vault)}}/.obsidian/plugins/tezca-sync
  cp plugin/main.js plugin/manifest.json plugin/styles.css {{quote(vault)}}/.obsidian/plugins/tezca-sync/

# Publish a plugin release to GitHub (BRAT installs/updates from these), after you've read its notes.
# Usage: just release 0.1.1, or just release 0.1.1 --yes to publish the notes in CHANGELOG.md without asking
release version *flags: (_release-preflight version flags) check
  #!/usr/bin/env bash
  set -euo pipefail
  v={{quote(version)}}
  notes=$(mktemp)
  scripts/release-notes draft "$v"
  yes={{ if flags == "--yes" { "1" } else { "" } }}
  while :; do
    scripts/release-notes show "$v" > "$notes"
    printf '\n── Release notes for %s (CHANGELOG.md) ──\n\n' "$v"
    cat "$notes"
    echo
    [ -n "$yes" ] && break
    read -r -p "Publish $v with these notes? [p]ublish, [e]dit, [s]top: " answer < /dev/tty
    case "$answer" in
      p|publish) break ;;
      e|edit) scripts/release-notes edit ;;
      *) echo "Stopped. The notes stay in CHANGELOG.md for the next try."; exit 1 ;;
    esac
  done
  jq --arg v "$v" '.version = $v' plugin/manifest.json > plugin/manifest.json.tmp && mv plugin/manifest.json.tmp plugin/manifest.json
  cp plugin/manifest.json manifest.json # the copy Obsidian's plugin directory reads
  # versions.json tells Obsidian which release to offer an older app: this one needs the manifest's minAppVersion.
  jq --arg v "$v" --arg min "$(jq -r .minAppVersion plugin/manifest.json)" '.[$v] = $min' versions.json > versions.json.tmp && mv versions.json.tmp versions.json
  jq --arg v "$v" '.version = $v' plugin/package.json > plugin/package.json.tmp && mv plugin/package.json.tmp plugin/package.json
  pnpm -C plugin build
  pnpm -C plugin build:recover
  if ! git diff --quiet; then git commit -qam "Release $v"; fi
  git push origin main
  gh release create "$v" --target main --title "$v" --notes-file "$notes" \
    plugin/main.js plugin/manifest.json plugin/styles.css plugin/dist/tezca-recover.mjs

# Print the release notes the commits since the last release would make, changing nothing (scripts/release-notes)
release-notes version="Unreleased":
  @scripts/release-notes generate {{quote(version)}}

# Refuse a release from the wrong place or one that reuses a version (runs before the checks)
[private]
_release-preflight version flags="":
  #!/usr/bin/env bash
  set -euo pipefail
  v={{quote(version)}}
  case {{quote(flags)}} in
    ""|--yes) ;;
    *) echo "unknown option {{flags}} (the only one is --yes)" >&2; exit 1 ;;
  esac
  # Without --yes the notes are confirmed at a prompt, which needs a terminal.
  if [ -z {{quote(flags)}} ] && ! { : < /dev/tty; } 2>/dev/null; then
    echo "no terminal to confirm the release notes at; run with --yes to publish what's in CHANGELOG.md" >&2; exit 1
  fi
  [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version must look like 1.2.3, got '$v'" >&2; exit 1; }
  [ "$(git branch --show-current)" = main ] || { echo "releases are cut from main" >&2; exit 1; }
  # CHANGELOG.md may hold the notes a stopped release left for the next try.
  [ -z "$(git status --porcelain -- . ':!CHANGELOG.md')" ] || { echo "working tree not clean" >&2; exit 1; }
  git fetch -q origin main
  [ "$(git rev-list --count main..origin/main)" = 0 ] || { echo "local main is behind origin/main; pull first" >&2; exit 1; }
  if git rev-parse -q --verify "refs/tags/$v" >/dev/null || [ -n "$(git ls-remote --tags origin "refs/tags/$v")" ]; then
    echo "tag $v already exists" >&2; exit 1
  fi
  if gh release view "$v" >/dev/null 2>&1; then echo "release $v already exists" >&2; exit 1; fi

# Drive real (sandboxed) Obsidian end-to-end; slow, run when a change needs it. `just e2e core` runs specs/*core*
e2e filter="": build
  cd e2e && E2E_FILTER={{quote(filter)}} pnpm exec mocha
