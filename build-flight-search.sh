#!/bin/sh
set -eu

case ${1-} in
  ''|--test) ;;
  *) echo 'Usage: sh scripts/build-flight-search.sh [--test]' >&2; exit 2 ;;
esac
if [ "$#" -gt 1 ]; then
  echo 'Usage: sh scripts/build-flight-search.sh [--test]' >&2
  exit 2
fi

cd "$(dirname "$0")/.."
build=.data/flight-search
mkdir -p "$build"
scratch=$(mktemp -d "$build/.build.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
trap 'exit 1' HUP INT TERM

json_sha=aaf127c04cb31c406e5b04a63f1ae89369fccde6d8fa7cdda1ed4f32dfc5de63
check_header() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi | awk -v hash="$json_sha" '$1 == hash { verified = 1 } END { exit !verified }'
}

if ! test -f "$build/json.hpp" || ! check_header "$build/json.hpp"; then
  curl --fail --silent --show-error --location --proto '=https' --max-time 60 \
    https://raw.githubusercontent.com/nlohmann/json/v3.12.0/single_include/nlohmann/json.hpp \
    --output "$scratch/json.hpp"
  if ! check_header "$scratch/json.hpp"; then
    echo 'The nlohmann/json download did not match the official release checksum.' >&2
    exit 1
  fi
  mv "$scratch/json.hpp" "$build/json.hpp"
fi

executable=worker
case $(uname -s) in MINGW*|MSYS*|CYGWIN*) executable=worker.exe ;; esac
compile() {
  "${CXX:-c++}" -std=c++20 -O2 -Wall -Wextra -Wpedantic -I "$build" backend/flight-search.cpp "$@" -lcurl
}
compile backend/flight-search-main.cpp -o "$scratch/$executable"
mv "$scratch/$executable" "$build/$executable"
printf 'Built the C++ flight search worker at %s/%s\n' "$build" "$executable"

if [ "${1-}" = --test ]; then
  compile backend/flight-search.test.cpp -o "$scratch/test-worker"
  "$scratch/test-worker"
fi
