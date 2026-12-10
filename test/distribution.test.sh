#!/usr/bin/env bash

set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
TEMP_ROOT=$(mktemp -d)
trap 'rm -rf "$TEMP_ROOT"' EXIT
OUTPUT="${TEMP_ROOT}/distribution"

node "${ROOT}/scripts/build-distribution.mjs" --output "$OUTPUT" >/dev/null

CLI_LINK="${TEMP_ROOT}/daemon-cli.js"
ln -s "${ROOT}/lib/cli.js" "$CLI_LINK"
cli_version=$(node "$CLI_LINK" --version)
[[ "$cli_version" == '0.1.0' ]] || { printf 'CLI did not execute through a release symlink\n' >&2; exit 1; }

[[ -f "${OUTPUT}/manifest.json" ]] || { printf 'manifest.json is missing\n' >&2; exit 1; }
[[ -f "${OUTPUT}/install.sh" ]] || { printf 'install.sh is missing\n' >&2; exit 1; }
cmp -s "${ROOT}/scripts/install.sh" "${OUTPUT}/install.sh" || { printf 'installer copy differs from source\n' >&2; exit 1; }

package_file=$(node -e 'const m=require(process.argv[1]); process.stdout.write(m.packageFile)' "${OUTPUT}/manifest.json")
manifest_kind=$(node -e 'const m=require(process.argv[1]); process.stdout.write(m.kind)' "${OUTPUT}/manifest.json")
manifest_version=$(node -e 'const m=require(process.argv[1]); process.stdout.write(m.version)' "${OUTPUT}/manifest.json")
manifest_sha=$(node -e 'const m=require(process.argv[1]); process.stdout.write(m.sha256)' "${OUTPUT}/manifest.json")
package_version=$(node -e 'const p=require(process.argv[1]); process.stdout.write(p.version)' "${ROOT}/package.json")

[[ "$manifest_kind" == 'dsh-remote-daemon/distribution' ]] || { printf 'manifest kind marker mismatch\n' >&2; exit 1; }
[[ "$manifest_version" == "$package_version" ]] || { printf 'manifest version mismatch\n' >&2; exit 1; }
[[ -f "${OUTPUT}/${package_file}" ]] || { printf 'manifest package file is missing\n' >&2; exit 1; }
if command -v sha256sum >/dev/null 2>&1; then
  actual_sha=$(sha256sum "${OUTPUT}/${package_file}" | cut -d ' ' -f 1)
else
  actual_sha=$(shasum -a 256 "${OUTPUT}/${package_file}" | cut -d ' ' -f 1)
fi
[[ "$manifest_sha" == "$actual_sha" ]] || { printf 'manifest SHA-256 mismatch\n' >&2; exit 1; }
[[ "$manifest_sha" =~ ^[0-9a-f]{64}$ ]] || { printf 'manifest SHA-256 is malformed\n' >&2; exit 1; }

OFFLINE_INSTALL="${TEMP_ROOT}/offline-install"
OFFLINE_HOME="${TEMP_ROOT}/offline-home"
NODE_RUNTIME_ROOT=$(node -e 'const { dirname, resolve } = require("node:path"); process.stdout.write(resolve(dirname(process.execPath), ".."))')
mkdir "$OFFLINE_HOME"
HOME="$OFFLINE_HOME" NPM_CONFIG_CACHE="${TEMP_ROOT}/empty-cache" npm_package_config_node_gyp_nodedir="$NODE_RUNTIME_ROOT" \
  npm install --offline --package-lock=false --no-audit --no-fund \
    --prefix "$OFFLINE_INSTALL" "${OUTPUT}/${package_file}" >/dev/null
[[ -f "${OFFLINE_INSTALL}/node_modules/dsh-remote-daemon/node_modules/node-pty/package.json" ]] \
  || { printf 'node-pty is not bundled in the daemon package\n' >&2; exit 1; }
[[ -f "${OFFLINE_INSTALL}/node_modules/dsh-remote-daemon/node_modules/node-addon-api/package.json" ]] \
  || { printf 'node-pty transitive dependencies are not bundled in the daemon package\n' >&2; exit 1; }
[[ -f "${OFFLINE_INSTALL}/node_modules/dsh-remote-daemon/node_modules/ws/package.json" ]] \
  || { printf 'ws is not bundled in the daemon package\n' >&2; exit 1; }
[[ ! -d "${OFFLINE_INSTALL}/node_modules/dsh-remote-daemon/node_modules/node-pty/prebuilds/win32-x64" ]] \
  || { printf 'unused Windows prebuilds are bundled in the daemon package\n' >&2; exit 1; }
node - "${OFFLINE_INSTALL}/node_modules/dsh-remote-daemon/node_modules/node-pty" <<'NODE'
const pty = require(process.argv[2])
const process_ = pty.spawn('/bin/sh', ['-lc', 'printf bundled-pty-ok'])
let output = ''
process_.onData(data => { output += data })
process_.onExit(() => process.exit(output.includes('bundled-pty-ok') ? 0 : 1))
NODE

file_count=$(find "$OUTPUT" -maxdepth 1 -type f | wc -l | tr -d ' ')
[[ "$file_count" == '3' ]] || { printf 'distribution should contain exactly three files\n' >&2; exit 1; }
grep -q '__DSH_REMOTE_SERVER__' "${OUTPUT}/install.sh" || { printf 'server release placeholder is missing\n' >&2; exit 1; }
grep -q '__DSH_REMOTE_PACKAGE_URL__' "${OUTPUT}/install.sh" || { printf 'package URL release placeholder is missing\n' >&2; exit 1; }
grep -q '__DSH_REMOTE_PACKAGE_SHA256__' "${OUTPUT}/install.sh" || { printf 'package checksum release placeholder is missing\n' >&2; exit 1; }

RECOVERY_BACKUP="${TEMP_ROOT}/.distribution.previous"
printf 'preserved\n' >"${OUTPUT}/recovery-sentinel.txt"
mv "$OUTPUT" "$RECOVERY_BACKUP"
set +e
recovery_output=$(npm_execpath=/does/not/exist node "${ROOT}/scripts/build-distribution.mjs" --output "$OUTPUT" 2>&1)
recovery_status=$?
set -e
[[ $recovery_status -ne 0 ]] || { printf 'forced recovery build unexpectedly succeeded\n' >&2; exit 1; }
[[ "$recovery_output" == *'Recovered previous distribution'* ]] || { printf 'interrupted replacement was not recovered\n' >&2; exit 1; }
[[ -f "${OUTPUT}/recovery-sentinel.txt" ]] || { printf 'recovery lost the previous distribution\n' >&2; exit 1; }
[[ ! -e "$RECOVERY_BACKUP" ]] || { printf 'recovery backup was not restored\n' >&2; exit 1; }
rm "${OUTPUT}/recovery-sentinel.txt"

PROTECTED_OUTPUT="${TEMP_ROOT}/existing-data"
mkdir "$PROTECTED_OUTPUT"
printf 'keep\n' >"${PROTECTED_OUTPUT}/sentinel.txt"
set +e
refusal_output=$(node "${ROOT}/scripts/build-distribution.mjs" --output "$PROTECTED_OUTPUT" 2>&1)
refusal_status=$?
set -e
[[ $refusal_status -ne 0 ]] || { printf 'builder replaced an unmarked directory\n' >&2; exit 1; }
[[ "$refusal_output" == *'refusing to replace existing directory'* ]] || { printf 'builder refusal was not actionable\n' >&2; exit 1; }
[[ -f "${PROTECTED_OUTPUT}/sentinel.txt" ]] || { printf 'builder deleted existing data\n' >&2; exit 1; }

printf 'Distribution tests passed.\n'
