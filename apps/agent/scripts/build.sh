#!/usr/bin/env bash
set -euo pipefail

app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$app_dir"

default_version="$(sed -n 's/^var Version = "\(.*\)"/\1/p' internal/buildinfo/version.go)"
version="${VERSION:-$default_version}"
out_dir="${OUT_DIR:-$app_dir/dist}"
target="${1:-${BUILD_TARGETS:-all}}"
mkdir -p "$out_dir"

module_path="$(go list -m)"
ldflags="-s -w -X ${module_path}/internal/buildinfo.Version=${version}"
if [ -n "${COMMIT:-}" ]; then
  ldflags="${ldflags} -X ${module_path}/internal/buildinfo.Commit=${COMMIT}"
fi
if [ -n "${BUILD_TIMESTAMP:-}" ]; then
  ldflags="${ldflags} -X ${module_path}/internal/buildinfo.BuildTimestamp=${BUILD_TIMESTAMP}"
fi

names=()

build() {
  local platform="$1"
  local arch="$2"
  local extension="${3:-}"
  local output="$out_dir/monitoring-agent-go-${version}-${platform}-${arch}${extension}"
  echo "building ${output}"
  CGO_ENABLED=0 GOOS="$platform" GOARCH="$arch" \
    go build -trimpath -buildvcs=false -mod=readonly -ldflags "$ldflags" \
    -o "$output" ./cmd/monitoring-agent
  magic="$(head -c 4 "$output" | od -An -tx1 | tr -d ' \n')"
  if [ "$platform" = "windows" ]; then
    case "$magic" in
      4d5a*) ;;
      *)
        echo "error: $output is not a Windows PE executable (magic $magic)" >&2
        exit 1
        ;;
    esac
  elif [ "$magic" != "7f454c46" ]; then
    echo "error: $output is not a Linux ELF executable (magic $magic)" >&2
    exit 1
  fi
  metadata="$(go version -m "$output")"
  for expected in "GOOS=$platform" "GOARCH=$arch" "CGO_ENABLED=0"; do
    if ! printf '%s\n' "$metadata" | grep -qF "$expected"; then
      echo "error: $output Go build metadata is missing $expected" >&2
      exit 1
    fi
  done
  names+=("$(basename "$output")")
}

case "$target" in
  all)
    build linux amd64 ""
    build linux arm64 ""
    build windows amd64 ".exe"
    ;;
  linux)
    build linux amd64 ""
    build linux arm64 ""
    ;;
  windows)
    build windows amd64 ".exe"
    ;;
  *)
    echo "usage: $0 [all|linux|windows]" >&2
    exit 2
    ;;
esac

(
  cd "$out_dir"
  sha256sum "${names[@]}" >SHA256SUMS
)
if command -v file >/dev/null 2>&1; then
  for name in "${names[@]}"; do
    file "$out_dir/$name"
  done
fi
echo "artifacts written to $out_dir"
