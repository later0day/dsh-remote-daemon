#!/usr/bin/env bash

set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
INSTALLER="${ROOT}/scripts/install.sh"
SHA='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
COMMON=(
  --dry-run
  --server 'wss://dsh.example/remote/v1'
  --package-url 'https://dsh.example/remote/dsh-remote-daemon.tgz'
  --package-sha256 "$SHA"
  --token 'must-not-appear'
)

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

assert_contains() {
  local output=$1 expected=$2
  [[ "$output" == *"$expected"* ]] || fail "expected output to contain: $expected"
}

assert_not_contains() {
  local output=$1 unexpected=$2
  [[ "$output" != *"$unexpected"* ]] || fail "expected output not to contain: $unexpected"
}

bash -n "$INSTALLER"

linux_x64=$("$INSTALLER" "${COMMON[@]}" --platform linux-x64)
assert_contains "$linux_x64" 'platform=linux-x64'
assert_contains "$linux_x64" 'node-v24.22.3-linux-x64.tar.gz'
assert_contains "$linux_x64" 'node_sha256=061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2'
assert_contains "$linux_x64" 'state_file=/var/lib/dsh-remote/state.json'
assert_contains "$linux_x64" 'project_root=/srv/dsh-projects'
assert_contains "$linux_x64" 'linux_native_build_prerequisites=python3, make, C++ compiler (installed automatically when missing)'
assert_contains "$linux_x64" 'User=dsh-remote'
assert_contains "$linux_x64" 'Environment="PATH=/opt/dsh-remote/node-v24.22.3-linux-x64/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"'
assert_contains "$linux_x64" 'Restart=on-failure'
assert_contains "$linux_x64" 'WantedBy=multi-user.target'
assert_not_contains "$linux_x64" 'must-not-appear'

linux_arm64=$("$INSTALLER" "${COMMON[@]}" --platform linux-arm64 --project-root /data/dsh)
assert_contains "$linux_arm64" 'node-v24.22.3-linux-arm64.tar.gz'
assert_contains "$linux_arm64" 'node_sha256=261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8'
assert_contains "$linux_arm64" 'ReadWritePaths="/var/lib/dsh-remote" "/data/dsh"'

TEST_HOME=$(mktemp -d)
trap 'rm -rf "$TEST_HOME"' EXIT
mac_x64=$(HOME="$TEST_HOME" "$INSTALLER" "${COMMON[@]}" --platform darwin-x64 --ca-file /bootstrap/private-ca.pem)
assert_contains "$mac_x64" 'platform=darwin-x64'
assert_contains "$mac_x64" 'node-v24.22.3-darwin-x64.tar.gz'
assert_contains "$mac_x64" 'node_sha256=977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7'
assert_contains "$mac_x64" "service_file=${TEST_HOME}/Library/LaunchAgents/ai.deepseek.dsh-remote.plist"
assert_contains "$mac_x64" "<string>${TEST_HOME}/DSHProjects</string>"
assert_contains "$mac_x64" '<key>RunAtLoad</key>'
assert_contains "$mac_x64" '<key>KeepAlive</key>'
assert_contains "$mac_x64" '<key>SuccessfulExit</key>'
assert_contains "$mac_x64" '<false/>'
assert_not_contains "$mac_x64" '<key>UserName</key>'
assert_contains "$mac_x64" '<key>PATH</key>'
assert_contains "$mac_x64" "<string>${TEST_HOME}/Library/Application Support/DSH Remote/node-v24.22.3-darwin-x64/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin</string>"
assert_contains "$mac_x64" '<key>NODE_EXTRA_CA_CERTS</key>'
assert_contains "$mac_x64" "<string>${TEST_HOME}/.dsh-remote/ca.pem</string>"
[[ -z "$(find "$TEST_HOME" -mindepth 1 -print -quit)" ]] || fail '--dry-run mutated HOME'

mac_arm64_system=$(HOME="$TEST_HOME" "$INSTALLER" "${COMMON[@]}" --platform darwin-arm64 --system --ca-file /bootstrap/private-ca.pem)
assert_contains "$mac_arm64_system" 'service_kind=macOS system LaunchDaemon'
assert_contains "$mac_arm64_system" 'node-v24.22.3-darwin-arm64.tar.gz'
assert_contains "$mac_arm64_system" 'node_sha256=ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd'
assert_contains "$mac_arm64_system" 'service_file=/Library/LaunchDaemons/ai.deepseek.dsh-remote.plist'
assert_contains "$mac_arm64_system" 'state_file=/Library/Application Support/DSH Remote/State/state.json'
assert_contains "$mac_arm64_system" 'service_user=_dshremote'
assert_contains "$mac_arm64_system" '<key>UserName</key>'
assert_contains "$mac_arm64_system" '<string>_dshremote</string>'
assert_contains "$mac_arm64_system" '<key>GroupName</key>'
assert_contains "$mac_arm64_system" 'ca_destination=/Library/Application Support/DSH Remote/ca.pem'
assert_contains "$mac_arm64_system" '<string>/Library/Application Support/DSH Remote/ca.pem</string>'
assert_contains "$mac_arm64_system" '<string>/Users/Shared/DSHProjects</string>'

for package_manager in apt-get dnf yum apk zypper; do
  grep -q "command -v ${package_manager}" "$INSTALLER" || fail "missing Linux prerequisite support for ${package_manager}"
done
grep -q 'service_is_running && service_has_connected && status_command' "$INSTALLER" \
  || fail 'health check does not require a current connected event'
grep -q 'PATH=$(dirname "$NODE_BIN"):${PATH}' "$INSTALLER" \
  || fail 'private Node runtime is not added to PATH for npm lifecycle scripts'
! grep -q 'local destination=.*temporary="${destination}' "$INSTALLER" \
  || fail 'write_atomic expands a local variable before assignment under nounset'
grep -q 'runtime_version=$("$NODE_BIN" --version)' "$INSTALLER" \
  || fail 'private Node path is not quoted for macOS paths containing spaces'
grep -q 'systemctl show-environment' "$INSTALLER" \
  || fail 'installer does not preflight a running systemd manager'
grep -q 'launchctl print "$SERVICE_DOMAIN"' "$INSTALLER" \
  || fail 'installer does not preflight the target launchd domain'
grep -q "trap 'terminate 143' TERM" "$INSTALLER" \
  || fail 'TERM trap does not exit after cleanup'
grep -q "state = running" "$INSTALLER" \
  || fail 'launchd health check does not require a running process'
grep -q 'trusted_ca=$CA_DEST' "$INSTALLER" \
  || fail 'upgrades do not reuse an installed private CA for package downloads'
grep -q '"$NPM_CLI" install --offline' "$INSTALLER" \
  || fail 'target installation may resolve dependencies from the npm registry'
grep -q 'npm_package_config_node_gyp_nodedir=$RUNTIME_ROOT' "$INSTALLER" \
  || fail 'offline native build does not use headers from the private Node runtime'
grep -q 'Preserving existing project root ownership and permissions' "$INSTALLER" \
  || fail 'installer does not preserve existing project root metadata'

set +e
placeholder_output=$("$INSTALLER" --dry-run --platform linux-x64 --token redacted 2>&1)
placeholder_status=$?
set -e
[[ $placeholder_status -ne 0 ]] || fail 'unreplaced placeholders were accepted'
assert_contains "$placeholder_output" 'placeholder has not been replaced'
assert_not_contains "$placeholder_output" 'redacted'

set +e
insecure_output=$("$INSTALLER" --dry-run --platform linux-x64 --server ws://dsh.example --package-url https://dsh.example/pkg.tgz --package-sha256 "$SHA" --token redacted 2>&1)
insecure_status=$?
set -e
[[ $insecure_status -ne 0 ]] || fail 'insecure ws:// server was accepted'
assert_contains "$insecure_output" '--server must use wss://'

set +e
root_output=$("$INSTALLER" "${COMMON[@]}" --platform linux-x64 --project-root / 2>&1)
root_status=$?
set -e
[[ $root_status -ne 0 ]] || fail 'filesystem root was accepted as a project root'
assert_contains "$root_output" '--project-root must not be the filesystem root'
assert_not_contains "$root_output" 'must-not-appear'

printf 'Installer tests passed.\n'
