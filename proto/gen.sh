#!/usr/bin/env bash
# Regenerate protobuf code for the Go server and the TS plugin (`just gen`).
# Requires protoc and workspace deps installed (pnpm install). protoc-gen-go is pinned as a
# tool in server/go.mod and protoc-gen-es in the root package.json, so neither needs installing.
set -euo pipefail
cd "$(dirname "$0")"
ROOT=$(cd .. && pwd)
# `go tool -n` builds the pinned plugin if needed and prints its path, which protoc can exec.
PROTOC_GEN_GO=$(go -C "$ROOT/server" tool -n protoc-gen-go)
mkdir -p "$ROOT/server/internal/pb" "$ROOT/plugin/src/proto"
protoc -I . \
  --plugin=protoc-gen-go="$PROTOC_GEN_GO" \
  --go_out="$ROOT/server/internal/pb" --go_opt=paths=source_relative \
  tezca/v1/sync.proto
# source_relative puts it under tezca/v1; flatten into internal/pb
mv "$ROOT/server/internal/pb/tezca/v1/sync.pb.go" "$ROOT/server/internal/pb/sync.pb.go"
rm -rf "$ROOT/server/internal/pb/tezca"
protoc -I . \
  --plugin=protoc-gen-es="$ROOT/node_modules/.bin/protoc-gen-es" \
  --es_out="$ROOT/plugin/src/proto" --es_opt=target=ts,import_extension=none \
  tezca/v1/sync.proto
echo "generated"
