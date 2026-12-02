# dsh-remote-daemon

A small standalone daemon that enrolls a machine with a DSH remote-control hub, authenticates with an Ed25519 device key, and maintains an application heartbeat.

## Install

Node.js `^24.22.3` is required.

```sh
npm install --global dsh-remote-daemon
```

## Enroll and run

Enrollment creates the state directory with mode `0700` and the private-key state file with mode `0600`. The default path is `$DSH_REMOTE_HOME/state.json`, or `~/.dsh-remote/state.json` when that variable is unset.

```sh
dsh-remote-daemon enroll \
  --server wss://hub.example/remote-control \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "build-host-7"

dsh-remote-daemon run
dsh-remote-daemon status
```

`enroll` exits after atomically saving the device identity, so the one-time token does not remain visible in a long-running process command line. Start `run` afterwards (normally through systemd); it reconnects automatically with exponential full jitter. SIGINT and SIGTERM close the WebSocket cleanly.

## systemd

Enroll once as the service user with `DSH_REMOTE_HOME=/var/lib/dsh-remote`, then install a unit similar to:

```ini
[Unit]
Description=DSH remote daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=dsh-remote
Group=dsh-remote
Environment=DSH_REMOTE_HOME=/var/lib/dsh-remote
ExecStart=/usr/bin/dsh-remote-daemon run
Restart=on-failure
RestartSec=5s
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/dsh-remote

[Install]
WantedBy=multi-user.target
```

## Security

Use `wss://` outside trusted local test environments. Device keys are generated locally; challenge authentication signs a deterministic protocol payload with Ed25519. The one-time enrollment token is sent only during enrollment and is never written to state or logs. On POSIX, the daemon refuses to read a state file accessible by group or other users. `status` prints only non-secret metadata and the public-key fingerprint.
