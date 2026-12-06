#!/bin/sh
# Builds Bluesky's reference group host (bluesky-social/group-host 0.14.0) to run in Terrarium's sandbox, in a checkout of it: ./build.sh <checkout>
#
# The host asks others' servers (a member's PDS, an app's client metadata) through atproto-client's guarded client, which ignores HTTPS_PROXY, and trusts only the certificate authorities compiled into it. Terrarium hands it a proxy and the proxy's authority, so two changes: the guarded client takes the proxy from the environment as the host's other clients already do (atproto-client.patch, on a copy of atproto-client 0.12.0 from cargo's cache), and every client also trusts the system's authorities, which SSL_CERT_FILE names (group-host.patch). Nothing else changes: the host still asks only https, at the addresses its guard allows.
#
# Then it puts terrarium-group-host beside the binary: what Terrarium starts, which stops the host when Terrarium closes its input, as wsl.exe passes on where it passes no signal.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
checkout=$(cd "${1:?usage: build.sh <group-host checkout>}" && pwd)
cd "$checkout"

if ! grep -q '^version = "0.14.0"' Cargo.toml; then
  echo "These patches are for group-host 0.14.0: check out its tag (git checkout v0.14.0)." >&2
  exit 1
fi

# atproto-client, as cargo fetched it, beside the host, patched.
cargo fetch --quiet
registry=${CARGO_HOME:-$HOME/.cargo}/registry/src
source=$(find "$registry" -maxdepth 2 -type d -name atproto-client-0.12.0 | head -n 1)

if [ -z "$source" ]; then
  echo "cargo fetched no atproto-client 0.12.0 into $registry." >&2
  exit 1
fi

if [ ! -d vendor/atproto-client ]; then
  mkdir -p vendor
  cp -R "$source" vendor/atproto-client
  patch -p1 -d vendor/atproto-client < "$here/atproto-client.patch"
  patch -p1 < "$here/group-host.patch"
fi

cargo build --release -p group-host
cp "$here/terrarium-group-host" target/release/terrarium-group-host
chmod +x target/release/terrarium-group-host
echo "Built $checkout/target/release/terrarium-group-host"
