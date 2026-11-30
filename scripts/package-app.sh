#!/bin/sh

if [ "$(uname -s)" = Darwin ] &&
   [ -z "${APPLE_SIGNING_IDENTITY:-}${APPLE_CERTIFICATE:-}${APPLE_ID:-}${APPLE_API_KEY:-}" ]; then
  # Let Tauri seal the entire local bundle and let later config arguments override the default.
  set -- --config '{"bundle":{"macOS":{"signingIdentity":"-"}}}' "$@"
fi

exec tauri build "$@"
