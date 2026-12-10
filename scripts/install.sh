#!/usr/bin/env bash

set -euo pipefail
umask 022

NODE_VERSION='24.22.3'
NODE_BASE_URL="https://nodejs.org/dist/v${NODE_VERSION}"
DEFAULT_SERVER='__DSH_REMOTE_SERVER__'
DEFAULT_PACKAGE_URL='__DSH_REMOTE_PACKAGE_URL__'
DEFAULT_PACKAGE_SHA256='__DSH_REMOTE_PACKAGE_SHA256__'
SERVICE_LABEL='ai.deepseek.dsh-remote'

SERVER="$DEFAULT_SERVER"
PACKAGE_URL="$DEFAULT_PACKAGE_URL"
PACKAGE_SHA256="$DEFAULT_PACKAGE_SHA256"
TOKEN=''
LABEL=''
CA_FILE=''
PROJECT_ROOT=''
SYSTEM_INSTALL=0
DRY_RUN=0
PLATFORM_OVERRIDE=''
SERVICE_USER='dsh-remote'
SERVICE_GROUP='dsh-remote'
TEMP_DIR=''
LOCK_DIR=''
LEGACY_STATE_FILE=''

log() {
  printf '%s\n' "$*"
}

warn() {
  printf 'Warning: %s\n' "$*" >&2
}

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: install.sh [options]

Install dsh-remote-daemon with a private Node.js runtime and a supervised service.

Options:
  --token <token>             One-time enrollment token (required for a new identity)
  --label <label>             Device label used during first enrollment
  --server <wss-url>          DSH remote Hub URL
  --package-url <https-url>   Daemon npm tarball URL
  --package-sha256 <sha256>   Expected daemon tarball SHA-256
  --ca-file <path>            Private CA PEM copied into the service configuration
  --project-root <path>       Absolute project root to create for the service
  --system                    Install a macOS system LaunchDaemon (Linux is always system)
  --dry-run                   Print paths and service content without downloads or changes
  --platform <os-arch>        Dry-run platform override: linux-x64, linux-arm64,
                              darwin-x64, or darwin-arm64
  -h, --help                  Show this help

The --server, --package-url, and --package-sha256 defaults are release-time
placeholders. An unpublished script must receive all three options explicitly.
USAGE
}

require_value() {
  if [[ $# -lt 2 || -z "$2" ]]; then
    die "option $1 requires a value"
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --token)
      require_value "$@"
      TOKEN=$2
      shift 2
      ;;
    --label)
      require_value "$@"
      LABEL=$2
      shift 2
      ;;
    --server)
      require_value "$@"
      SERVER=$2
      shift 2
      ;;
    --package-url)
      require_value "$@"
      PACKAGE_URL=$2
      shift 2
      ;;
    --package-sha256)
      require_value "$@"
      PACKAGE_SHA256=$2
      shift 2
      ;;
    --ca-file)
      require_value "$@"
      CA_FILE=$2
      shift 2
      ;;
    --project-root)
      require_value "$@"
      PROJECT_ROOT=$2
      shift 2
      ;;
    --system)
      SYSTEM_INSTALL=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --platform)
      require_value "$@"
      PLATFORM_OVERRIDE=$2
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      [[ $# -eq 0 ]] || die "unexpected argument: $1"
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

case "$SERVER" in
  __DSH_REMOTE_*__) die 'installer server placeholder has not been replaced; pass --server' ;;
esac
case "$PACKAGE_URL" in
  __DSH_REMOTE_*__) die 'installer package URL placeholder has not been replaced; pass --package-url' ;;
esac
case "$PACKAGE_SHA256" in
  __DSH_REMOTE_*__) die 'installer package SHA-256 placeholder has not been replaced; pass --package-sha256' ;;
esac

case "$SERVER" in
  wss://*) ;;
  *) die '--server must use wss://' ;;
esac
case "${SERVER#wss://}" in
  *@*) die '--server must not contain credentials' ;;
esac
case "$PACKAGE_URL" in
  https://*) ;;
  *) die '--package-url must use https://' ;;
esac
case "${PACKAGE_URL#https://}" in
  *@*) die '--package-url must not contain credentials' ;;
esac
if [[ ${#PACKAGE_SHA256} -ne 64 || "$PACKAGE_SHA256" == *[!0-9a-fA-F]* ]]; then
  die '--package-sha256 must be exactly 64 hexadecimal characters'
fi
PACKAGE_SHA256=$(printf '%s' "$PACKAGE_SHA256" | tr 'A-F' 'a-f')

if [[ -n "$PLATFORM_OVERRIDE" && $DRY_RUN -ne 1 ]]; then
  die '--platform may only be used with --dry-run'
fi

if [[ -n "$PLATFORM_OVERRIDE" ]]; then
  case "$PLATFORM_OVERRIDE" in
    linux-x64) OS='linux'; ARCH='x64' ;;
    linux-arm64) OS='linux'; ARCH='arm64' ;;
    darwin-x64) OS='darwin'; ARCH='x64' ;;
    darwin-arm64) OS='darwin'; ARCH='arm64' ;;
    *) die "unsupported --platform value: $PLATFORM_OVERRIDE" ;;
  esac
else
  case "$(uname -s)" in
    Linux) OS='linux' ;;
    Darwin) OS='darwin' ;;
    *) die "unsupported operating system: $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) ARCH='x64' ;;
    arm64|aarch64) ARCH='arm64' ;;
    *) die "unsupported architecture: $(uname -m)" ;;
  esac
fi

case "$OS-$ARCH" in
  linux-x64) NODE_SHA256='061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2' ;;
  linux-arm64) NODE_SHA256='261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8' ;;
  darwin-x64) NODE_SHA256='977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7' ;;
  darwin-arm64) NODE_SHA256='ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd' ;;
  *) die "unsupported platform: $OS-$ARCH" ;;
esac
NODE_ARCHIVE="node-v${NODE_VERSION}-${OS}-${ARCH}.tar.gz"
NODE_URL="${NODE_BASE_URL}/${NODE_ARCHIVE}"

if [[ "$OS" == 'linux' ]]; then
  INSTALL_ROOT='/opt/dsh-remote'
  STATE_ROOT='/var/lib/dsh-remote'
  CA_DEST='/etc/dsh-remote/ca.pem'
  SERVICE_FILE='/etc/systemd/system/dsh-remote-daemon.service'
  SERVICE_KIND='systemd system service'
  [[ -n "$PROJECT_ROOT" ]] || PROJECT_ROOT='/srv/dsh-projects'
else
  if [[ $SYSTEM_INSTALL -eq 1 ]]; then
    INSTALL_ROOT='/Library/Application Support/DSH Remote'
    STATE_ROOT="${INSTALL_ROOT}/State"
    LEGACY_STATE_FILE="${INSTALL_ROOT}/state.json"
    CA_DEST="${INSTALL_ROOT}/ca.pem"
    SERVICE_FILE="/Library/LaunchDaemons/${SERVICE_LABEL}.plist"
    LOG_ROOT='/Library/Logs/DSH Remote'
    SERVICE_DOMAIN='system'
    SERVICE_KIND='macOS system LaunchDaemon'
    SERVICE_USER='_dshremote'
    SERVICE_GROUP='_dshremote'
    [[ -n "$PROJECT_ROOT" ]] || PROJECT_ROOT='/Users/Shared/DSHProjects'
  else
    [[ -n "${HOME:-}" ]] || die 'HOME is required for a per-user macOS installation'
    INSTALL_ROOT="${HOME}/Library/Application Support/DSH Remote"
    STATE_ROOT="${HOME}/.dsh-remote"
    CA_DEST="${STATE_ROOT}/ca.pem"
    SERVICE_FILE="${HOME}/Library/LaunchAgents/${SERVICE_LABEL}.plist"
    LOG_ROOT="${HOME}/Library/Logs/DSH Remote"
    SERVICE_DOMAIN="gui/$(id -u)"
    SERVICE_KIND='macOS per-user LaunchAgent'
    [[ -n "$PROJECT_ROOT" ]] || PROJECT_ROOT="${HOME}/DSHProjects"
  fi
fi

case "$PROJECT_ROOT" in
  /*) ;;
  *) die '--project-root must be an absolute path' ;;
esac
if [[ "$PROJECT_ROOT" == *$'\n'* || "$PROJECT_ROOT" == *$'\r'* ]]; then
  die '--project-root must not contain newlines'
fi
if [[ "$PROJECT_ROOT" == '/' ]]; then
  die '--project-root must not be the filesystem root'
fi
if [[ -L "$PROJECT_ROOT" || ( -e "$PROJECT_ROOT" && ! -d "$PROJECT_ROOT" ) ]]; then
  die "existing project root is not a real directory: $PROJECT_ROOT"
fi
PROJECT_ROOT_EXISTS=0
if [[ -d "$PROJECT_ROOT" ]]; then
  PROJECT_ROOT_EXISTS=1
fi

RUNTIME_ROOT="${INSTALL_ROOT}/node-v${NODE_VERSION}-${OS}-${ARCH}"
NODE_BIN="${RUNTIME_ROOT}/bin/node"
NPM_CLI="${RUNTIME_ROOT}/lib/node_modules/npm/bin/npm-cli.js"
PACKAGE_ROOT="${INSTALL_ROOT}/packages/${PACKAGE_SHA256}"
CURRENT_LINK="${INSTALL_ROOT}/current"
DAEMON_CLI="${CURRENT_LINK}/node_modules/dsh-remote-daemon/lib/cli.js"
SERVICE_PATH="${RUNTIME_ROOT}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
STATE_FILE="${STATE_ROOT}/state.json"
CA_ENABLED=0
if [[ -n "$CA_FILE" || -f "$CA_DEST" ]]; then
  CA_ENABLED=1
fi

systemd_escape() {
  local value=$1
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  value=${value//%/%%}
  printf '%s' "$value"
}

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"
}

render_systemd() {
  local state_root project_root node_bin daemon_cli ca_dest service_path
  state_root=$(systemd_escape "$STATE_ROOT")
  project_root=$(systemd_escape "$PROJECT_ROOT")
  node_bin=$(systemd_escape "$NODE_BIN")
  daemon_cli=$(systemd_escape "$DAEMON_CLI")
  ca_dest=$(systemd_escape "$CA_DEST")
  service_path=$(systemd_escape "$SERVICE_PATH")
  cat <<EOF
[Unit]
Description=DSH remote daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
UMask=0077
Environment="DSH_REMOTE_HOME=${state_root}"
Environment="DSH_REMOTE_PROJECT_ROOT=${project_root}"
Environment="PATH=${service_path}"
EOF
  if [[ $CA_ENABLED -eq 1 ]]; then
    printf 'Environment="NODE_EXTRA_CA_CERTS=%s"\n' "$ca_dest"
  fi
  cat <<EOF
ExecStart="${node_bin}" "${daemon_cli}" run
Restart=on-failure
RestartSec=5s
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
ReadWritePaths="${state_root}" "${project_root}"

[Install]
WantedBy=multi-user.target
EOF
}

render_plist() {
  local label node_bin daemon_cli state_root project_root ca_dest service_path stdout_log stderr_log
  label=$(xml_escape "$SERVICE_LABEL")
  node_bin=$(xml_escape "$NODE_BIN")
  daemon_cli=$(xml_escape "$DAEMON_CLI")
  state_root=$(xml_escape "$STATE_ROOT")
  project_root=$(xml_escape "$PROJECT_ROOT")
  ca_dest=$(xml_escape "$CA_DEST")
  service_path=$(xml_escape "$SERVICE_PATH")
  stdout_log=$(xml_escape "${LOG_ROOT}/stdout.log")
  stderr_log=$(xml_escape "${LOG_ROOT}/stderr.log")
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
EOF
  if [[ $SYSTEM_INSTALL -eq 1 ]]; then
    cat <<EOF
  <key>UserName</key>
  <string>${SERVICE_USER}</string>
  <key>GroupName</key>
  <string>${SERVICE_GROUP}</string>
EOF
  fi
  cat <<EOF
  <key>ProgramArguments</key>
  <array>
    <string>${node_bin}</string>
    <string>${daemon_cli}</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>DSH_REMOTE_HOME</key>
    <string>${state_root}</string>
    <key>DSH_REMOTE_PROJECT_ROOT</key>
    <string>${project_root}</string>
    <key>PATH</key>
    <string>${service_path}</string>
EOF
  if [[ $CA_ENABLED -eq 1 ]]; then
    cat <<EOF
    <key>NODE_EXTRA_CA_CERTS</key>
    <string>${ca_dest}</string>
EOF
  fi
  cat <<EOF
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Background</string>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${stdout_log}</string>
  <key>StandardErrorPath</key>
  <string>${stderr_log}</string>
</dict>
</plist>
EOF
}

render_service() {
  if [[ "$OS" == 'linux' ]]; then
    render_systemd
  else
    render_plist
  fi
}

if [[ $DRY_RUN -eq 1 ]]; then
  log 'DSH remote daemon installation plan'
  log "platform=${OS}-${ARCH}"
  log "service_kind=${SERVICE_KIND}"
  log "node_version=${NODE_VERSION}"
  log "node_url=${NODE_URL}"
  log "node_sha256=${NODE_SHA256}"
  log "package_url=${PACKAGE_URL}"
  log "package_sha256=${PACKAGE_SHA256}"
  if [[ "$OS" == 'linux' ]]; then
    log 'linux_native_build_prerequisites=python3, make, C++ compiler (installed automatically when missing)'
  fi
  log "install_root=${INSTALL_ROOT}"
  log "runtime_root=${RUNTIME_ROOT}"
  log "package_root=${PACKAGE_ROOT}"
  log "state_file=${STATE_FILE}"
  log "project_root=${PROJECT_ROOT}"
  log "service_file=${SERVICE_FILE}"
  if [[ "$OS" == 'linux' || $SYSTEM_INSTALL -eq 1 ]]; then
    log "service_user=${SERVICE_USER}"
    log "service_group=${SERVICE_GROUP}"
  fi
  if [[ -n "$CA_FILE" ]]; then
    log "ca_source=${CA_FILE}"
    log "ca_destination=${CA_DEST}"
  else
    log 'ca_source=(system trust store)'
  fi
  if [[ -f "$STATE_FILE" ]]; then
    log 'enrollment=preserve existing identity'
  elif [[ -n "$LEGACY_STATE_FILE" && -f "$LEGACY_STATE_FILE" ]]; then
    log "enrollment=migrate and preserve existing identity from ${LEGACY_STATE_FILE}"
  elif [[ -n "$TOKEN" ]]; then
    log 'enrollment=create identity with supplied token (token redacted)'
  else
    log 'enrollment=requires --token because no existing identity was found'
  fi
  log '--- service content ---'
  render_service
  log '--- end service content ---'
  exit 0
fi

if [[ $(id -u) -ne 0 && ( "$OS" == 'linux' || $SYSTEM_INSTALL -eq 1 ) ]]; then
  die "${SERVICE_KIND} installation must run as root"
fi
if [[ "$OS" == 'darwin' && $SYSTEM_INSTALL -eq 0 && $(id -u) -eq 0 ]]; then
  die 'a per-user LaunchAgent must run without sudo; use --system for a LaunchDaemon'
fi
if [[ -n "$CA_FILE" && ( ! -f "$CA_FILE" || ! -r "$CA_FILE" ) ]]; then
  die "--ca-file is not a readable regular file: $CA_FILE"
fi
if [[ -L "$CA_DEST" || ( -e "$CA_DEST" && ( ! -f "$CA_DEST" || ! -r "$CA_DEST" ) ) ]]; then
  die "existing private CA is not a readable regular file: $CA_DEST"
fi
if [[ -L "$STATE_FILE" || ( -e "$STATE_FILE" && ! -f "$STATE_FILE" ) ]]; then
  die "existing device state is not a regular file: $STATE_FILE"
fi
if [[ -n "$LEGACY_STATE_FILE" && ( -L "$LEGACY_STATE_FILE" || ( -e "$LEGACY_STATE_FILE" && ! -f "$LEGACY_STATE_FILE" ) ) ]]; then
  die "legacy device state is not a regular file: $LEGACY_STATE_FILE"
fi
if [[ ! -f "$STATE_FILE" && ! ( -n "$LEGACY_STATE_FILE" && -f "$LEGACY_STATE_FILE" ) && -z "$TOKEN" ]]; then
  die '--token is required because no existing device identity was found'
fi

for command in curl tar install mktemp mv mkdir rm ln; do
  command -v "$command" >/dev/null 2>&1 || die "required command not found: $command"
done
if [[ "$OS" == 'linux' ]]; then
  for command in systemctl journalctl runuser getent; do
    command -v "$command" >/dev/null 2>&1 || die "required systemd installation command not found: $command"
  done
  systemctl show-environment >/dev/null 2>&1 \
    || die 'systemd is not running; refusing to modify this host or consume an enrollment token'
  if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    command -v groupadd >/dev/null 2>&1 || die 'groupadd is required to create the service account'
    command -v useradd >/dev/null 2>&1 || die 'useradd is required to create the service account'
  fi
else
  command -v launchctl >/dev/null 2>&1 || die 'launchctl is required for macOS service installation'
  launchctl print "$SERVICE_DOMAIN" >/dev/null 2>&1 \
    || die "launchd domain is unavailable: $SERVICE_DOMAIN; refusing to modify this host or consume an enrollment token"
  if [[ $SYSTEM_INSTALL -eq 1 ]]; then
    command -v dscl >/dev/null 2>&1 || die 'dscl is required to create the macOS service account'
    command -v sudo >/dev/null 2>&1 || die 'sudo is required to run commands as the macOS service account'
  fi
fi
if command -v sha256sum >/dev/null 2>&1; then
  SHA_COMMAND='sha256sum'
elif command -v shasum >/dev/null 2>&1; then
  SHA_COMMAND='shasum'
else
  die 'sha256sum or shasum is required for checksum verification'
fi

cleanup() {
  if [[ -n "$TEMP_DIR" && -d "$TEMP_DIR" ]]; then
    rm -rf "$TEMP_DIR"
  fi
  if [[ -n "$LOCK_DIR" && -d "$LOCK_DIR" ]]; then
    rmdir "$LOCK_DIR" 2>/dev/null || true
  fi
}
terminate() {
  local status=$1
  trap - HUP INT TERM
  exit "$status"
}
trap cleanup EXIT
trap 'terminate 129' HUP
trap 'terminate 130' INT
trap 'terminate 143' TERM

mkdir -p "$INSTALL_ROOT"
chmod 0755 "$INSTALL_ROOT"
LOCK_DIR="${INSTALL_ROOT}/.install-lock"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  die "another installer is running (lock: $LOCK_DIR)"
fi
TEMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/dsh-remote-install.XXXXXX")
chmod 0700 "$TEMP_DIR"

file_sha256() {
  if [[ "$SHA_COMMAND" == 'sha256sum' ]]; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

fetch() {
  local url=$1 destination=$2 use_private_ca=${3:-0} trusted_ca=''
  local curl_args=(--fail --silent --show-error --location --proto '=https' --tlsv1.2)
  if [[ $use_private_ca -eq 1 ]]; then
    if [[ -n "$CA_FILE" ]]; then
      trusted_ca=$CA_FILE
    elif [[ -f "$CA_DEST" ]]; then
      trusted_ca=$CA_DEST
    fi
  fi
  if [[ -n "$trusted_ca" ]]; then
    curl_args+=(--cacert "$trusted_ca")
  fi
  curl "${curl_args[@]}" --output "$destination" "$url"
}

verify_file() {
  local path=$1 expected=$2 name=$3 actual
  actual=$(file_sha256 "$path")
  if [[ "$actual" != "$expected" ]]; then
    die "$name checksum mismatch: expected $expected, got $actual"
  fi
}

if [[ ! -x "$NODE_BIN" ]]; then
  log "Downloading private Node.js ${NODE_VERSION} runtime for ${OS}-${ARCH}..."
  NODE_DOWNLOAD="${TEMP_DIR}/${NODE_ARCHIVE}"
  fetch "$NODE_URL" "$NODE_DOWNLOAD"
  verify_file "$NODE_DOWNLOAD" "$NODE_SHA256" 'Node.js runtime'
  EXTRACT_ROOT="${TEMP_DIR}/node"
  mkdir "$EXTRACT_ROOT"
  tar -xzf "$NODE_DOWNLOAD" -C "$EXTRACT_ROOT"
  [[ -x "${EXTRACT_ROOT}/node-v${NODE_VERSION}-${OS}-${ARCH}/bin/node" ]] || die 'Node.js archive has an unexpected layout'
  rm -rf "$RUNTIME_ROOT"
  mv "${EXTRACT_ROOT}/node-v${NODE_VERSION}-${OS}-${ARCH}" "$RUNTIME_ROOT"
else
  runtime_version=$("$NODE_BIN" --version)
  [[ "$runtime_version" == "v${NODE_VERSION}" ]] || die "private runtime at $NODE_BIN has unexpected version $runtime_version"
  log "Private Node.js ${NODE_VERSION} runtime is already installed."
fi

linux_build_tools_available() {
  command -v python3 >/dev/null 2>&1 \
    && command -v make >/dev/null 2>&1 \
    && { command -v c++ >/dev/null 2>&1 || command -v g++ >/dev/null 2>&1; }
}

ensure_linux_build_tools() {
  [[ "$OS" == 'linux' ]] || return 0
  linux_build_tools_available && return 0

  log 'Installing Linux native-module build prerequisites...'
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y python3 make g++
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y python3 make gcc-c++
  elif command -v yum >/dev/null 2>&1; then
    yum install -y python3 make gcc-c++
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache python3 make g++
  elif command -v zypper >/dev/null 2>&1; then
    zypper --non-interactive install python3 make gcc-c++
  else
    die 'node-pty requires native build tools on Linux; install python3, make, and a C++ compiler, then rerun the installer'
  fi
  linux_build_tools_available || die 'Linux build prerequisite installation completed but python3, make, or a C++ compiler is still unavailable'
}

if [[ ! -f "${PACKAGE_ROOT}/node_modules/dsh-remote-daemon/lib/cli.js" ]]; then
  ensure_linux_build_tools
  log 'Downloading and verifying dsh-remote-daemon package...'
  PACKAGE_DOWNLOAD="${TEMP_DIR}/dsh-remote-daemon.tgz"
  fetch "$PACKAGE_URL" "$PACKAGE_DOWNLOAD" 1
  verify_file "$PACKAGE_DOWNLOAD" "$PACKAGE_SHA256" 'daemon package'
  PACKAGE_STAGE="${INSTALL_ROOT}/packages/.${PACKAGE_SHA256}.$$"
  mkdir -p "$(dirname "$PACKAGE_STAGE")"
  rm -rf "$PACKAGE_STAGE"
  mkdir "$PACKAGE_STAGE"
  env "PATH=$(dirname "$NODE_BIN"):${PATH}" "npm_package_config_node_gyp_nodedir=$RUNTIME_ROOT" \
    "$NODE_BIN" "$NPM_CLI" install --offline --omit=dev --no-audit --no-fund --prefix "$PACKAGE_STAGE" "$PACKAGE_DOWNLOAD"
  [[ -f "${PACKAGE_STAGE}/node_modules/dsh-remote-daemon/lib/cli.js" ]] || die 'installed daemon package does not contain lib/cli.js'
  rm -rf "$PACKAGE_ROOT"
  mv "$PACKAGE_STAGE" "$PACKAGE_ROOT"
else
  log 'Verified daemon package version is already installed.'
fi

NEXT_LINK="${INSTALL_ROOT}/.current.$$"
ln -s "$PACKAGE_ROOT" "$NEXT_LINK"
"$NODE_BIN" -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$NEXT_LINK" "$CURRENT_LINK"

find_available_dscl_id() {
  local record_path=$1 attribute=$2 candidate=499 listing
  listing=$(dscl . -list "$record_path" "$attribute")
  while [[ $candidate -ge 200 ]]; do
    if ! printf '%s\n' "$listing" | grep -Eq "[[:space:]]${candidate}$"; then
      printf '%s' "$candidate"
      return 0
    fi
    candidate=$((candidate - 1))
  done
  die "could not allocate a macOS service account ID for $record_path"
}

ensure_macos_service_account() {
  command -v dscl >/dev/null 2>&1 || die 'dscl is required to create the macOS service account'
  if ! dscl . -read "/Groups/${SERVICE_GROUP}" >/dev/null 2>&1; then
    local gid
    gid=$(find_available_dscl_id /Groups PrimaryGroupID)
    dscl . -create "/Groups/${SERVICE_GROUP}"
    dscl . -create "/Groups/${SERVICE_GROUP}" RealName 'DSH Remote Daemon'
    dscl . -create "/Groups/${SERVICE_GROUP}" PrimaryGroupID "$gid"
    dscl . -create "/Groups/${SERVICE_GROUP}" Password '*'
  fi

  if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    local uid gid_record gid
    uid=$(find_available_dscl_id /Users UniqueID)
    gid_record=$(dscl . -read "/Groups/${SERVICE_GROUP}" PrimaryGroupID)
    gid=${gid_record##*: }
    [[ "$gid" =~ ^[0-9]+$ ]] || die "could not determine ${SERVICE_GROUP} group ID"
    dscl . -create "/Users/${SERVICE_USER}"
    dscl . -create "/Users/${SERVICE_USER}" RealName 'DSH Remote Daemon'
    dscl . -create "/Users/${SERVICE_USER}" UniqueID "$uid"
    dscl . -create "/Users/${SERVICE_USER}" PrimaryGroupID "$gid"
    dscl . -create "/Users/${SERVICE_USER}" NFSHomeDirectory "$STATE_ROOT"
    dscl . -create "/Users/${SERVICE_USER}" UserShell '/usr/bin/false'
    dscl . -create "/Users/${SERVICE_USER}" Password '*'
    dscl . -create "/Users/${SERVICE_USER}" IsHidden 1
  fi

  local actual_group
  actual_group=$(id -gn "$SERVICE_USER")
  [[ "$actual_group" == "$SERVICE_GROUP" ]] || die "existing ${SERVICE_USER} user does not use ${SERVICE_GROUP} as its primary group"
}

existing_project_root_is_usable() {
  if [[ "$OS" == 'linux' ]]; then
    runuser -u "$SERVICE_USER" -- test -r "$PROJECT_ROOT" \
      && runuser -u "$SERVICE_USER" -- test -w "$PROJECT_ROOT" \
      && runuser -u "$SERVICE_USER" -- test -x "$PROJECT_ROOT"
  elif [[ $SYSTEM_INSTALL -eq 1 ]]; then
    sudo -u "$SERVICE_USER" -- test -r "$PROJECT_ROOT" \
      && sudo -u "$SERVICE_USER" -- test -w "$PROJECT_ROOT" \
      && sudo -u "$SERVICE_USER" -- test -x "$PROJECT_ROOT"
  else
    [[ -r "$PROJECT_ROOT" && -w "$PROJECT_ROOT" && -x "$PROJECT_ROOT" ]]
  fi
}

ensure_project_root() {
  if [[ $PROJECT_ROOT_EXISTS -eq 1 ]]; then
    existing_project_root_is_usable \
      || die "existing project root is not readable, writable, and searchable by ${SERVICE_USER}: $PROJECT_ROOT; adjust its ownership or ACL explicitly, then rerun"
    log "Preserving existing project root ownership and permissions at $PROJECT_ROOT."
  elif [[ "$OS" == 'linux' || $SYSTEM_INSTALL -eq 1 ]]; then
    install -d -m 0755 -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$PROJECT_ROOT"
  else
    install -d -m 0755 "$PROJECT_ROOT"
  fi
}

if [[ "$OS" == 'linux' ]]; then
  if ! id -u dsh-remote >/dev/null 2>&1; then
    command -v groupadd >/dev/null 2>&1 || die 'groupadd is required to create the service account'
    command -v useradd >/dev/null 2>&1 || die 'useradd is required to create the service account'
    if ! getent group dsh-remote >/dev/null 2>&1; then
      groupadd --system dsh-remote
    fi
    NOLOGIN=$(command -v nologin || true)
    [[ -n "$NOLOGIN" ]] || NOLOGIN='/usr/sbin/nologin'
    useradd --system --gid dsh-remote --home-dir "$STATE_ROOT" --shell "$NOLOGIN" dsh-remote
  fi
  SERVICE_GROUP=$(id -gn dsh-remote)
  install -d -m 0700 -o dsh-remote -g "$SERVICE_GROUP" "$STATE_ROOT"
  if [[ -f "$STATE_FILE" ]]; then
    chown dsh-remote:"$SERVICE_GROUP" "$STATE_FILE"
    chmod 0600 "$STATE_FILE"
  fi
  ensure_project_root
  install -d -m 0755 /etc/dsh-remote
else
  if [[ $SYSTEM_INSTALL -eq 1 ]]; then
    ensure_macos_service_account
    install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$STATE_ROOT"
    if [[ ! -f "$STATE_FILE" && -f "$LEGACY_STATE_FILE" ]]; then
      mv "$LEGACY_STATE_FILE" "$STATE_FILE"
      log "Migrated existing device identity to $STATE_FILE."
    fi
    if [[ -f "$STATE_FILE" ]]; then
      chown "$SERVICE_USER":"$SERVICE_GROUP" "$STATE_FILE"
      chmod 0600 "$STATE_FILE"
    fi
    ensure_project_root
    install -d -m 0755 -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$LOG_ROOT"
    touch "${LOG_ROOT}/stdout.log" "${LOG_ROOT}/stderr.log"
    chown "$SERVICE_USER":"$SERVICE_GROUP" "${LOG_ROOT}/stdout.log" "${LOG_ROOT}/stderr.log"
    chmod 0644 "${LOG_ROOT}/stdout.log" "${LOG_ROOT}/stderr.log"
  else
    install -d -m 0700 "$STATE_ROOT"
    if [[ -f "$STATE_FILE" ]]; then
      chmod 0600 "$STATE_FILE"
    fi
    ensure_project_root
    install -d -m 0755 "$LOG_ROOT"
  fi
  install -d -m 0755 "$(dirname "$SERVICE_FILE")"
fi

if [[ -n "$CA_FILE" ]]; then
  install -m 0644 "$CA_FILE" "$CA_DEST"
  if [[ "$OS" == 'darwin' && $SYSTEM_INSTALL -eq 1 ]]; then
    chown root:wheel "$CA_DEST"
  fi
  log "Installed private CA at $CA_DEST."
fi

status_command() {
  if [[ "$OS" == 'linux' ]]; then
    runuser -u "$SERVICE_USER" -- env "DSH_REMOTE_HOME=$STATE_ROOT" "$NODE_BIN" "$DAEMON_CLI" status
  elif [[ $SYSTEM_INSTALL -eq 1 ]]; then
    sudo -u "$SERVICE_USER" -- env "DSH_REMOTE_HOME=$STATE_ROOT" "$NODE_BIN" "$DAEMON_CLI" status
  else
    env "DSH_REMOTE_HOME=$STATE_ROOT" "$NODE_BIN" "$DAEMON_CLI" status
  fi
}

if [[ -f "$STATE_FILE" ]]; then
  status_command >/dev/null
  log "Preserving existing device identity in $STATE_FILE."
else
  log 'Enrolling this host (the one-time token will not be stored)...'
  ENROLL_ENV=("DSH_REMOTE_HOME=$STATE_ROOT")
  if [[ $CA_ENABLED -eq 1 ]]; then
    ENROLL_ENV+=("NODE_EXTRA_CA_CERTS=$CA_DEST")
  fi
  ENROLL_ARGS=("$NODE_BIN" "$DAEMON_CLI" enroll --server "$SERVER" --token "$TOKEN")
  if [[ -n "$LABEL" ]]; then
    ENROLL_ARGS+=(--label "$LABEL")
  fi
  if [[ "$OS" == 'linux' ]]; then
    command -v runuser >/dev/null 2>&1 || die 'runuser is required to enroll as the service account'
    runuser -u "$SERVICE_USER" -- env "${ENROLL_ENV[@]}" "${ENROLL_ARGS[@]}"
  elif [[ $SYSTEM_INSTALL -eq 1 ]]; then
    command -v sudo >/dev/null 2>&1 || die 'sudo is required to enroll as the macOS service account'
    sudo -u "$SERVICE_USER" -- env "${ENROLL_ENV[@]}" "${ENROLL_ARGS[@]}"
  else
    env "${ENROLL_ENV[@]}" "${ENROLL_ARGS[@]}"
  fi
  TOKEN=''
  [[ -f "$STATE_FILE" ]] || die 'enrollment completed without creating device state'
fi

write_atomic() {
  local destination=$1 mode=$2 temporary
  temporary="${destination}.tmp.$$"
  cat >"$temporary"
  chmod "$mode" "$temporary"
  mv -f "$temporary" "$destination"
}

SERVICE_INVOCATION_ID=''
LOG_START_BYTES=0
if [[ "$OS" == 'linux' ]]; then
  render_systemd | write_atomic "$SERVICE_FILE" 0644
  systemctl daemon-reload
  systemctl enable dsh-remote-daemon.service
  systemctl restart dsh-remote-daemon.service
  SERVICE_INVOCATION_ID=$(systemctl show dsh-remote-daemon.service --property=InvocationID --value)
else
  render_plist | write_atomic "$SERVICE_FILE" 0644
  if [[ $SYSTEM_INSTALL -eq 1 ]]; then
    chown root:wheel "$SERVICE_FILE"
  fi
  SERVICE_TARGET="${SERVICE_DOMAIN}/${SERVICE_LABEL}"
  launchctl bootout "$SERVICE_TARGET" >/dev/null 2>&1 || true
  if [[ -f "${LOG_ROOT}/stderr.log" ]]; then
    LOG_START_BYTES=$(wc -c <"${LOG_ROOT}/stderr.log" | tr -d ' ')
  fi
  launchctl bootstrap "$SERVICE_DOMAIN" "$SERVICE_FILE"
  launchctl enable "$SERVICE_TARGET"
  launchctl kickstart -k "$SERVICE_TARGET"
fi

service_is_running() {
  if [[ "$OS" == 'linux' ]]; then
    systemctl is-active --quiet dsh-remote-daemon.service
  else
    launchctl print "$SERVICE_TARGET" 2>/dev/null \
      | grep -Eq '^[[:space:]]*state = running[[:space:]]*$'
  fi
}

service_has_connected() {
  if [[ "$OS" == 'linux' ]]; then
    [[ -n "$SERVICE_INVOCATION_ID" ]] || return 1
    journalctl "_SYSTEMD_INVOCATION_ID=${SERVICE_INVOCATION_ID}" --no-pager -o cat 2>/dev/null \
      | grep -Fq ' info connected '
  else
    [[ -f "${LOG_ROOT}/stderr.log" ]] || return 1
    local current_bytes start_byte
    current_bytes=$(wc -c <"${LOG_ROOT}/stderr.log" | tr -d ' ')
    start_byte=$((LOG_START_BYTES + 1))
    if [[ $current_bytes -lt $LOG_START_BYTES ]]; then
      start_byte=1
    fi
    tail -c "+${start_byte}" "${LOG_ROOT}/stderr.log" 2>/dev/null | grep -Fq ' info connected '
  fi
}

log 'Waiting for the daemon to connect to the Hub...'
ready=0
attempt=1
while [[ $attempt -le 30 ]]; do
  if service_is_running && service_has_connected && status_command >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
  attempt=$((attempt + 1))
done

if [[ $ready -ne 1 ]]; then
  warn 'daemon did not become healthy within 30 seconds'
  if [[ "$OS" == 'linux' ]]; then
    systemctl status dsh-remote-daemon.service --no-pager || true
    journalctl -u dsh-remote-daemon.service -n 50 --no-pager || true
  else
    launchctl print "$SERVICE_TARGET" || true
    if [[ -f "${LOG_ROOT}/stderr.log" ]]; then
      tail -n 50 "${LOG_ROOT}/stderr.log" || true
    fi
  fi
  exit 1
fi

log 'DSH remote daemon is installed and running.'
status_command
log "Project root: $PROJECT_ROOT"
log "Service definition: $SERVICE_FILE"
