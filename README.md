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

The hub's `remoteRoots` must include the absolute project root used on each remote platform. Multiple platform-specific roots may coexist:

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

## One-command installer contract

The production onboarding experience is one command. The installer endpoint and package distribution must be published before using this form; they are not included in the unpublished `0.1.0` development build yet.

### Linux or per-user macOS

```sh
curl -fsSL https://dsh.example/remote/install.sh | bash -s -- \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "ecs-prod-01"
```

### Unattended macOS host

```sh
curl -fsSL https://dsh.example/remote/install.sh | sudo bash -s -- \
  --system \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "mac-mini-build"
```

The installer is required to:

1. Detect Linux versus macOS and x64 versus arm64.
2. Install or select Node.js 24.22.3 without replacing an incompatible system runtime silently.
3. Download and verify the daemon package.
4. Install the configured TLS CA when the hub uses a private certificate.
5. Create the state and project directories with restrictive ownership.
6. Enroll once, without storing the enrollment token.
7. Install and start systemd, a LaunchAgent, or a LaunchDaemon as appropriate.
8. Enable boot/login startup and crash recovery.
9. Wait for the daemon to become healthy and print diagnostics on failure.
10. Be idempotent for upgrades while preserving the existing device identity.

The installer exits after setup. Process supervision belongs to systemd or launchd; WSS reconnection belongs to the daemon.

## Manual installation

Until the installer and package endpoint are published, build or obtain the package tarball and install it explicitly:

```sh
npm install --global ./dsh-remote-daemon-0.1.0.tgz
```

Enrollment creates the state directory with mode `0700` and the private-key state file with mode `0600`. The default path is `$DSH_REMOTE_HOME/state.json`, or `~/.dsh-remote/state.json` when that variable is unset.

```sh
DSH_REMOTE_HOME=/var/lib/dsh-remote \
NODE_EXTRA_CA_CERTS=/etc/dsh-remote/dsh-ca.pem \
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
Environment=NODE_EXTRA_CA_CERTS=/etc/dsh-remote/dsh-ca.pem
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

Use a LaunchAgent when the daemon should access the signed-in user's projects. Store identity under `~/.dsh-remote`, projects under `~/DSHProjects`, and install `~/Library/LaunchAgents/ai.deepseek.dsh-remote.plist` with `RunAtLoad` and `KeepAlive` enabled.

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

Use a LaunchDaemon for an unattended Mac mini or build host. Install the plist at `/Library/LaunchDaemons/ai.deepseek.dsh-remote.plist`, keep state in `/Library/Application Support/DSH Remote`, and use `/Users/Shared/DSHProjects` as the confined project root. It starts during boot and does not require an interactive login.

Avoid Desktop, Documents, Downloads, Mail, Photos, and other TCC-protected locations. If those paths are required, an administrator must grant Full Disk Access to the exact daemon/Node executable; launchd alone cannot bypass macOS privacy controls.

Load and inspect the service with:

```sh
sudo launchctl bootstrap system /Library/LaunchDaemons/ai.deepseek.dsh-remote.plist
sudo launchctl enable system/ai.deepseek.dsh-remote
sudo launchctl kickstart -k system/ai.deepseek.dsh-remote
sudo launchctl print system/ai.deepseek.dsh-remote
```

## Private TLS certificates

Prefer a public DNS name with a publicly trusted certificate. When the hub uses a private or self-signed CA, copy only the CA certificate to the remote host and set:

```sh
NODE_EXTRA_CA_CERTS=/etc/dsh-remote/dsh-ca.pem
```

Do not use `NODE_TLS_REJECT_UNAUTHORIZED=0` or a permanent `curl -k` installer. Package downloads must be authenticated and integrity-checked before execution.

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
