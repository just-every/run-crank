#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --help ]]; then
  printf '%s\n' 'Build Crank as a regular user with pnpm install --frozen-lockfile and pnpm build.' \
    'Prepare /etc/crank/settings.json, /etc/crank/tls.key and /etc/crank/tls.crt as described in docs/LINUX-HOSTING.md.' \
    'Install or update one Crank service on this host with sudo bash scripts/installer/install-linux.sh "$(command -v node)".'
  exit
fi

if [[ $# != 1 || $1 != /* || ! -x $1 || $EUID != 0 || $(uname -s) != Linux || ! -d /run/systemd/system ]]; then
  printf '%s\n' 'Run as root on a systemd Linux host with the absolute path to the pinned Node executable. See --help.' >&2
  exit 1
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "$script_dir/../.."
if [[ $("$1" --version) != "v$(<.node-version)" ]]; then
  printf '%s\n' 'Use the Node version in .node-version.' >&2
  exit 1
fi
if [[ ! -f dist/server/wrangler.json || ! -d dist/client || ! -r node_modules/miniflare/package.json || ! -r node_modules/wrangler/package.json ]]; then
  printf '%s\n' 'Install the pinned dependencies and build Crank before installing the service. See --help.' >&2
  exit 1
fi
for name in settings.json tls.key tls.crt; do
  file=/etc/crank/$name
  if [[ ! -f $file || -L $file || $(stat -c '%u %a' -- "$file") != '0 600' ]]; then
    printf 'Install %s as a regular root-owned file with mode 0600.\n' "$file" >&2
    exit 1
  fi
done

# Serialize release switches. The running unit keeps its own working directory
# until systemd stops it. Persistent state and credentials stay outside releases.
exec 9>/run/lock/crank-install.lock
flock 9
install -d -m 0755 /opt/crank /opt/crank/releases
release=$(mktemp -d /opt/crank/releases/release.XXXXXXXX)
trap 'rm -rf -- "$release"' EXIT
install -d "$release/dist" "$release/migrations" "$release/scripts/installer"
cp -R -- dist/server dist/client "$release/dist/"
cp -R -- migrations/core "$release/migrations/"
cp -R -- node_modules package.json "$release/"
install -m 0644 scripts/installer/linux-service.mjs "$release/scripts/installer/"
install -m 0755 -- "$1" "$release/node"
chmod -R a+rX,go-w -- "$release"
install -m 0644 scripts/installer/crank.service /etc/systemd/system/crank.service
ln -s -- "$release" "$release/current"
mv -Tf -- "$release/current" /opt/crank/current
trap - EXIT

systemctl daemon-reload
systemctl restart crank.service
systemctl enable crank.service
printf '%s\n' 'Crank is installed. Check your HTTPS origin at /health.'
