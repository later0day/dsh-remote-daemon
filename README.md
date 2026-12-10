# dsh-remote-daemon

A small standalone daemon that enrolls a Linux or macOS machine with a DSH remote-control hub, authenticates with an Ed25519 device key, and keeps an outbound WSS connection alive. The remote machine runs only this daemon; inventory, projects, sessions, MCP, permissions, and browser UI stay in external DSH plugins.

[中文](README.zh-CN.md)

## Supported platforms

| Platform | Service manager | Recommended project root |
| --- | --- | --- |
| Linux ECS/server | systemd | `/srv/dsh-projects` |
| macOS interactive workstation | per-user LaunchAgent | `~/DSHProjects` |
| unattended macOS host | system LaunchDaemon | `/Users/Shared/DSHProjects` |

Node.js `^24.22.3` is required. Both Apple Silicon and Intel macOS are supported by the Node.js and `node-pty` dependencies.

## Network requirements

The remote host needs outbound TCP 443 access to the DSH public endpoint. It does not need an inbound SSH port for DSH operation. Use `wss://` outside trusted local test environments.

The daemon maintains heartbeats and reconnects with exponential full jitter after network loss. The hub marks a host offline after its configured lease expires; reconnecting restores it without re-enrollment.

## Hub preparation

The hub's `remoteRoots` must include the absolute project root used on each remote platform. Multiple platform-specific roots may coexist; the daemon ignores entries that do not exist or cannot be traversed by its service account, but at least one accessible root must remain:

```yaml
remoteRoots:
  - /srv/dsh-projects
  - /Users/Shared/DSHProjects
```

Create a one-time enrollment through the MCP admin tool:

```json
create_host_enrollment({
  "label": "ecs-prod-01",
  "ttlSeconds": 600
})
```

The returned token is single-use and short-lived. Enrollment generates the device key on the remote host; the token is never persisted in daemon state.

## One-command installer

`scripts/install.sh` is the production installer. Release publishing replaces its `__DSH_REMOTE_SERVER__`, `__DSH_REMOTE_PACKAGE_URL__`, and `__DSH_REMOTE_PACKAGE_SHA256__` defaults. The same values can always be supplied explicitly.

### Linux

Linux installs a systemd system service and therefore runs the installer as root:

```sh
curl -fsSL https://dsh.example/remote/install.sh | sudo bash -s -- \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "ecs-prod-01"
```

### Per-user macOS

```sh
curl -fsSL https://dsh.example/remote/install.sh | bash -s -- \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "mac-workstation"
```

### Unattended macOS

```sh
curl -fsSL https://dsh.example/remote/install.sh | sudo bash -s -- \
  --system \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "mac-mini-build"
```

For an unpublished installer whose placeholders have not been replaced, pass the distribution coordinates explicitly:

```sh
bash scripts/install.sh \
  --server 'wss://dsh.example/remote/v1' \
  --package-url 'https://dsh.example/remote/dsh-remote-daemon-0.1.0.tgz' \
  --package-sha256 "$PACKAGE_SHA256" \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label 'ecs-prod-01'
```

Options:

- `--token <token>`: one-time enrollment token. It is required only when no identity state exists and is never persisted.
- `--label <label>`: label for first enrollment.
- `--server <wss-url>`: Hub WebSocket URL; the installer requires TLS.
- `--package-url <https-url>` and `--package-sha256 <hex>`: verified daemon tarball source.
- `--ca-file <path>`: copy a private CA into the root-owned, service-readable configuration location and set `NODE_EXTRA_CA_CERTS`.
- `--project-root <absolute-path>`: override `/srv/dsh-projects`, `~/DSHProjects`, or `/Users/Shared/DSHProjects`. `/` is rejected. A newly created directory is owned by the service account; an existing directory is never re-owned or re-moded and must already be readable, writable, and searchable by that account.
- `--system`: select a macOS system LaunchDaemon instead of a per-user LaunchAgent.
- `--dry-run`: print detected platform paths and the complete systemd/plist definition without downloading or changing anything.
- `--platform <linux-x64|linux-arm64|darwin-x64|darwin-arm64>`: override detection for dry-run validation only.

The installer downloads the platform-specific Node.js 24.22.3 archive from `nodejs.org`, verifies its pinned SHA-256, and keeps it private under the DSH installation directory. It never replaces or depends on system Node.js; the generated service prepends only this private runtime to its own `PATH` so remote Workspace helpers work on hosts without system Node.js. Runtime dependencies, including exact `node-pty` and `ws` versions, are bundled in the verified daemon tarball, so installation does not resolve mutable versions from the npm registry. On Linux it installs missing `python3`, `make`, and C++ compiler prerequisites for `node-pty` through apt, dnf, yum, apk, or zypper. It verifies the daemon package before npm installation, enrolls only when `state.json` is absent, configures boot/login startup and crash recovery, and waits for the current daemon process to log a successful Hub connection. A terminal revocation or authentication rejection exits successfully so the service manager does not fight it. Rerunning the installer upgrades the runtime/package/service while preserving the existing device identity and automatically reuses an installed private CA when downloading the upgrade package.

Build the Hub `distributionDir` payload with:

```sh
npm run build:distribution -- --output ./dist/remote
```

The output contains `install.sh`, the self-contained daemon tarball, and `manifest.json` with a `kind` safety marker plus `version`, `packageFile`, and `sha256`. The builder replaces only directories carrying that marker and keeps a recoverable previous directory until the new distribution is in place.

## Private-CA bootstrap

The initial `curl` must trust the installer endpoint before the installer can copy that CA. Bootstrap both stages explicitly:

```sh
curl --fail --silent --show-error --location \
  --cacert /secure/bootstrap/dsh-root-ca.pem \
  https://dsh.internal/remote/install.sh | sudo bash -s -- \
    --ca-file /secure/bootstrap/dsh-root-ca.pem \
    --token "$ONE_TIME_ENROLLMENT_TOKEN" \
    --label 'ecs-private-01'
```

For per-user macOS, omit `sudo`; for a system LaunchDaemon, retain `sudo` and add `--system`. The CA is copied to `/etc/dsh-remote/ca.pem` on Linux, `~/.dsh-remote/ca.pem` for a LaunchAgent, or `/Library/Application Support/DSH Remote/ca.pem` for a LaunchDaemon. Never use `curl -k` or `NODE_TLS_REJECT_UNAUTHORIZED=0`.

## Manual installation

Enrollment creates the state directory with mode `0700` and the private-key state file with mode `0600`. The default path is `$DSH_REMOTE_HOME/state.json`, or `~/.dsh-remote/state.json` when that variable is unset.

```sh
npm install --global ./dsh-remote-daemon-0.1.0.tgz
DSH_REMOTE_HOME=/var/lib/dsh-remote \
NODE_EXTRA_CA_CERTS=/etc/dsh-remote/ca.pem \
dsh-remote-daemon enroll \
  --server wss://dsh.example/remote/v1 \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "build-host-7"

dsh-remote-daemon run
dsh-remote-daemon status
```

`enroll` exits after atomically saving the device identity. Start `run` afterwards. SIGINT and SIGTERM close the WebSocket cleanly.

## Linux systemd service

Create a dedicated service user and directories:

```sh
sudo useradd --system --home /var/lib/dsh-remote --shell /usr/sbin/nologin dsh-remote
sudo install -d -o dsh-remote -g dsh-remote -m 700 /var/lib/dsh-remote
sudo install -d -o dsh-remote -g dsh-remote -m 755 /srv/dsh-projects
```

Enroll once as `dsh-remote`, then install:

```ini
# /etc/systemd/system/dsh-remote-daemon.service
[Unit]
Description=DSH remote daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=dsh-remote
Group=dsh-remote
Environment=DSH_REMOTE_HOME=/var/lib/dsh-remote
Environment=NODE_EXTRA_CA_CERTS=/etc/dsh-remote/ca.pem
ExecStart=/usr/local/bin/dsh-remote-daemon run
Restart=on-failure
RestartSec=5s
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/dsh-remote /srv/dsh-projects

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now dsh-remote-daemon
sudo systemctl status dsh-remote-daemon
sudo journalctl -u dsh-remote-daemon -f
```

`Restart=on-failure` recovers crashes without fighting an intentional stop or a terminal revocation. Network interruptions are handled inside the daemon and normally do not exit the process.

## macOS LaunchAgent

Use a LaunchAgent when the daemon should access the signed-in user's projects. Store identity under `~/.dsh-remote`, projects under `~/DSHProjects`, and install `~/Library/LaunchAgents/ai.deepseek.dsh-remote.plist` with `RunAtLoad` enabled. `KeepAlive` restarts unsuccessful exits, but leaves a successful terminal revocation stopped.

A LaunchAgent starts at login and stops at logout. Load it with:

```sh
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/ai.deepseek.dsh-remote.plist
launchctl enable "gui/$(id -u)/ai.deepseek.dsh-remote"
launchctl kickstart -k "gui/$(id -u)/ai.deepseek.dsh-remote"
```

Inspect it with:

```sh
launchctl print "gui/$(id -u)/ai.deepseek.dsh-remote"
```

## macOS LaunchDaemon

Use a LaunchDaemon for an unattended Mac mini or build host. The installer creates the hidden, unprivileged `_dshremote` user and group, installs root-owned runtime/package/CA files under `/Library/Application Support/DSH Remote`, keeps service-owned identity in `/Library/Application Support/DSH Remote/State`, and uses `/Users/Shared/DSHProjects` as the service-owned project root. The plist is installed at `/Library/LaunchDaemons/ai.deepseek.dsh-remote.plist`; it starts during boot and does not require an interactive login.

Avoid Desktop, Documents, Downloads, Mail, Photos, and other TCC-protected locations. If those paths are required, an administrator must grant Full Disk Access to the exact daemon/Node executable; launchd alone cannot bypass macOS privacy controls.

Load and inspect the service with:

```sh
sudo launchctl bootstrap system /Library/LaunchDaemons/ai.deepseek.dsh-remote.plist
sudo launchctl enable system/ai.deepseek.dsh-remote
sudo launchctl kickstart -k system/ai.deepseek.dsh-remote
sudo launchctl print system/ai.deepseek.dsh-remote
```

## Private TLS certificates

Prefer a public DNS name with a publicly trusted certificate. When the Hub uses a private or self-signed CA, use the installer's `--ca-file` bootstrap documented above. It copies only the CA certificate and sets `NODE_EXTRA_CA_CERTS` in the generated service. Do not use `NODE_TLS_REJECT_UNAUTHORIZED=0` or `curl -k`; Node and daemon downloads are authenticated and SHA-256-verified before installation.

## Verification

On the remote host:

```sh
dsh-remote-daemon status
```

On the DSH host, confirm that Settings → Remote connection shows the expected label as **Online**, then create a remote project under an allowed root. Remote projects currently use Standard Agent mode; core read, write, edit, glob, grep, Bash, and PTY operations execute on the remote host. Explicit remote PTC requests fail closed.

## Updates

An update must preserve `$DSH_REMOTE_HOME/state.json`; replacing that file creates a new device identity and requires enrollment again. Upgrade the package, then restart the service:

```sh
sudo systemctl restart dsh-remote-daemon             # Linux
launchctl kickstart -k "gui/$(id -u)/ai.deepseek.dsh-remote"  # macOS user
sudo launchctl kickstart -k system/ai.deepseek.dsh-remote       # macOS system
```

## Revocation and removal

Revoke the host centrally before decommissioning it. Revocation closes the active connection and prevents the stored identity from reconnecting. Then stop and disable the local service, remove the daemon package, and delete its state only when the device identity is no longer needed. Project files are never deleted automatically.

## Security notes

- Device keys are generated locally and the private key never leaves the remote host.
- The one-time enrollment token is sent only during enrollment and is not written to state or logs.
- On POSIX, the daemon refuses state files accessible by group or other users.
- `remoteRoots` is a routing confinement boundary, not an operating-system sandbox.
- Run as a dedicated unprivileged user whenever possible.
- `status` prints only non-secret metadata and the public-key fingerprint.
