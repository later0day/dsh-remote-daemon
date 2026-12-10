# dsh-remote-daemon

用于把 Linux ECS、Linux 服务器或 macOS 主机接入 DSH 远程控制 Hub 的轻量独立 daemon。远程机器只运行 daemon；主机清单、远程项目、会话、MCP、权限和浏览器 UI 仍由中心端外部 DSH 插件提供。

[English](README.md)

## 支持的平台

| 平台 | 保活机制 | 推荐项目根目录 |
| --- | --- | --- |
| Linux ECS/服务器 | systemd | `/srv/dsh-projects` |
| 有用户登录的 macOS | 用户级 LaunchAgent | `~/DSHProjects` |
| 无人值守 macOS 主机 | 系统级 LaunchDaemon | `/Users/Shared/DSHProjects` |

要求 Node.js `^24.22.3`。Node.js 和 `node-pty` 同时支持 Apple Silicon 与 Intel Mac。

## 网络要求

远程主机只需能够出站访问 DSH 公网入口的 TCP 443，不需要为了 DSH 开放入站 SSH 端口。可信内网测试之外必须使用 `wss://`。

daemon 会发送心跳，并在网络断开后使用带完整随机抖动的指数退避自动重连。超过 Hub 配置的租约时间后，主机会显示为 Offline；恢复连接后无需重新注册即可回到 Online。

## 中心端准备

Hub 的 `remoteRoots` 必须包含各平台实际使用的绝对项目根目录，可以同时配置 Linux 和 macOS 路径。daemon 会忽略服务账号无法访问或本机不存在的条目，但必须至少保留一个可访问根目录：

```yaml
remoteRoots:
  - /srv/dsh-projects
  - /Users/Shared/DSHProjects
```

通过 MCP 管理端生成一次性注册令牌：

```json
create_host_enrollment({
  "label": "ecs-prod-01",
  "ttlSeconds": 600
})
```

返回的令牌只能使用一次并且会很快过期。设备密钥在远程主机本地生成；注册令牌不会写入 daemon 状态文件。

## 一键安装器

`scripts/install.sh` 是可用的生产安装器。发布时会替换其中的 `__DSH_REMOTE_SERVER__`、`__DSH_REMOTE_PACKAGE_URL__` 和 `__DSH_REMOTE_PACKAGE_SHA256__` 默认值；也可以始终通过命令行显式传入这些值。

### Linux

Linux 安装 systemd 系统服务，因此需要以 root 运行安装器：

```sh
curl -fsSL https://dsh.example/remote/install.sh | sudo bash -s -- \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "ecs-prod-01"
```

### 用户级 macOS

```sh
curl -fsSL https://dsh.example/remote/install.sh | bash -s -- \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "mac-workstation"
```

### 无人值守 macOS

```sh
curl -fsSL https://dsh.example/remote/install.sh | sudo bash -s -- \
  --system \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "mac-mini-build"
```

使用尚未替换占位符的安装脚本时，需要显式提供分发信息：

```sh
bash scripts/install.sh \
  --server 'wss://dsh.example/remote/v1' \
  --package-url 'https://dsh.example/remote/dsh-remote-daemon-0.1.0.tgz' \
  --package-sha256 "$PACKAGE_SHA256" \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label 'ecs-prod-01'
```

选项：

- `--token <token>`：一次性注册令牌；仅在本机没有身份状态时必需，并且不会持久化。
- `--label <label>`：首次注册时使用的设备标签。
- `--server <wss-url>`：Hub WebSocket 地址；安装器强制使用 TLS。
- `--package-url <https-url>` 与 `--package-sha256 <hex>`：经过校验的 daemon tarball 来源。
- `--ca-file <path>`：将私有 CA 复制到 root 拥有、服务可读的配置位置，并配置 `NODE_EXTRA_CA_CERTS`。
- `--project-root <absolute-path>`：覆盖 `/srv/dsh-projects`、`~/DSHProjects` 或 `/Users/Shared/DSHProjects` 默认项目根目录；拒绝 `/`。新建目录归服务账号所有；已有目录绝不会被安装器改 owner 或 mode，且必须已允许服务账号读、写和遍历。
- `--system`：在 macOS 上安装系统 LaunchDaemon，而不是用户 LaunchAgent。
- `--dry-run`：输出检测到的平台路径和完整 systemd/plist 内容，不下载或修改任何文件。
- `--platform <linux-x64|linux-arm64|darwin-x64|darwin-arm64>`：仅供 dry-run 验证时覆盖平台检测。

安装器从 `nodejs.org` 下载对应平台的 Node.js 24.22.3，并使用内置 SHA-256 校验。它把 Node 保存在 DSH 私有安装目录中，不替换也不依赖系统 Node.js；生成的服务只会在自身 `PATH` 前添加该私有运行时，因此没有系统 Node.js 的主机也能执行远程 Workspace 辅助操作。`node-pty`、`ws` 等运行时依赖以精确版本打入已校验的 daemon 包，安装时不会再从 npm registry 解析可变依赖。Linux 上缺少 `node-pty` 所需的 `python3`、`make` 或 C++ 编译器时，安装器会通过 apt、dnf、yum、apk 或 zypper 自动安装。安装器还会在 npm 安装前校验 daemon 包，仅在 `state.json` 不存在时注册，配置开机/登录自启与崩溃恢复，并等待当前 daemon 进程记录成功连接 Hub。终止性的撤销或认证拒绝会正常退出，服务管理器不会反复拉起。重复执行会升级运行时、包和服务，保留已有设备身份，并在下载升级包时自动复用已安装的私有 CA。

生成 Hub `distributionDir` 分发目录：

```sh
npm run build:distribution -- --output ./dist/remote
```

输出包含 `install.sh`、自包含的 daemon tarball，以及带有 `kind` 安全标记、`version`、`packageFile`、`sha256` 的 `manifest.json`。构建器只会替换带有该标记的目录，并在新分发就位前保留可恢复的旧目录。

## 私有 CA 首次引导

安装器能够复制 CA 之前，首次 `curl` 本身必须先信任安装脚本端点。两个阶段都需要显式指定 CA：

```sh
curl --fail --silent --show-error --location \
  --cacert /secure/bootstrap/dsh-root-ca.pem \
  https://dsh.internal/remote/install.sh | sudo bash -s -- \
    --ca-file /secure/bootstrap/dsh-root-ca.pem \
    --token "$ONE_TIME_ENROLLMENT_TOKEN" \
    --label 'ecs-private-01'
```

用户级 macOS 去掉 `sudo`；系统 LaunchDaemon 保留 `sudo` 并增加 `--system`。CA 在 Linux 复制到 `/etc/dsh-remote/ca.pem`，LaunchAgent 复制到 `~/.dsh-remote/ca.pem`，LaunchDaemon 复制到 `/Library/Application Support/DSH Remote/ca.pem`。不得使用 `curl -k` 或 `NODE_TLS_REJECT_UNAUTHORIZED=0`。

## 手动安装

注册时，状态目录权限为 `0700`，私钥状态文件权限为 `0600`。默认状态文件为 `$DSH_REMOTE_HOME/state.json`；未设置该变量时使用 `~/.dsh-remote/state.json`。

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

`enroll` 会原子写入设备身份后退出。随后由服务管理器启动 `run`。SIGINT/SIGTERM 会正常关闭 WebSocket。

## Linux systemd

创建专用服务用户和目录：

```sh
sudo useradd --system --home /var/lib/dsh-remote --shell /usr/sbin/nologin dsh-remote
sudo install -d -o dsh-remote -g dsh-remote -m 700 /var/lib/dsh-remote
sudo install -d -o dsh-remote -g dsh-remote -m 755 /srv/dsh-projects
```

用 `dsh-remote` 用户完成一次注册，然后安装：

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

`Restart=on-failure` 会在进程异常退出时重新拉起，但不会对抗管理员主动停止或设备被中心端撤销。普通网络中断由 daemon 内部处理，通常不会退出进程。

## macOS 用户级 LaunchAgent

需要访问当前登录用户项目时使用 LaunchAgent：

- 身份状态：`~/.dsh-remote`
- 项目目录：`~/DSHProjects`
- 配置文件：`~/Library/LaunchAgents/ai.deepseek.dsh-remote.plist`
- 配置：`RunAtLoad=true`；`KeepAlive` 仅重启非正常退出，终止性撤销正常退出后保持停止

LaunchAgent 在用户登录时启动，注销时停止：

```sh
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/ai.deepseek.dsh-remote.plist
launchctl enable "gui/$(id -u)/ai.deepseek.dsh-remote"
launchctl kickstart -k "gui/$(id -u)/ai.deepseek.dsh-remote"
launchctl print "gui/$(id -u)/ai.deepseek.dsh-remote"
```

## macOS 系统级 LaunchDaemon

无人值守 Mac mini 或构建机使用 LaunchDaemon：

- 配置文件：`/Library/LaunchDaemons/ai.deepseek.dsh-remote.plist`
- 服务账户：隐藏的非特权 `_dshremote` 用户和组
- root 拥有的运行时、包和 CA：`/Library/Application Support/DSH Remote`
- 服务拥有的身份状态：`/Library/Application Support/DSH Remote/State`
- 服务拥有的项目目录：`/Users/Shared/DSHProjects`
- 开机启动，不依赖用户登录；仅在非正常退出时重启

```sh
sudo launchctl bootstrap system /Library/LaunchDaemons/ai.deepseek.dsh-remote.plist
sudo launchctl enable system/ai.deepseek.dsh-remote
sudo launchctl kickstart -k system/ai.deepseek.dsh-remote
sudo launchctl print system/ai.deepseek.dsh-remote
```

不要默认使用 Desktop、Documents、Downloads、Mail、Photos 等受 TCC 保护的位置。如果业务必须访问这些目录，管理员需要给实际执行的 daemon/Node 二进制授予“完全磁盘访问权限”；launchd 本身不能绕过 macOS 隐私控制。

## 私有 TLS 证书

优先使用具有公网可信证书的域名。Hub 使用私有 CA 或自签名证书时，使用上文的 `--ca-file` 首次引导；安装器只复制 CA 证书，并在生成的服务中设置 `NODE_EXTRA_CA_CERTS`。不得使用 `NODE_TLS_REJECT_UNAUTHORIZED=0` 或 `curl -k`；Node 与 daemon 下载均在安装前完成来源认证和 SHA-256 校验。

## 验证

远程主机执行：

```sh
dsh-remote-daemon status
```

中心端在 **设置 → 远程连接** 中确认对应标签为 **Online**，然后在允许的根目录下创建远程项目。远程项目当前使用 Standard Agent 模式；read、write、edit、glob、grep、Bash 和 PTY 都在远程主机执行。明确请求远程 PTC 时会安全拒绝。

## 更新

更新时必须保留 `$DSH_REMOTE_HOME/state.json`。删除或替换该文件会产生新的设备身份，必须重新注册。升级 daemon 包后重启服务：

```sh
sudo systemctl restart dsh-remote-daemon
launchctl kickstart -k "gui/$(id -u)/ai.deepseek.dsh-remote"
sudo launchctl kickstart -k system/ai.deepseek.dsh-remote
```

## 撤销与卸载

下线设备前先在中心端撤销主机。撤销会关闭活动连接，并阻止已保存身份再次连接。随后停止并禁用本地服务、卸载 daemon 包；只有确定不再需要该设备身份时才删除状态目录。项目文件永远不会自动删除。

## 安全说明

- 设备密钥在远端本地生成，私钥不会离开远程主机。
- 一次性注册令牌只在注册期间发送，不写入状态或日志。
- POSIX 平台上，daemon 会拒绝读取组用户或其他用户可访问的状态文件。
- `remoteRoots` 是路由隔离边界，不是操作系统沙箱。
- 应尽量使用专用非特权用户运行 daemon。
- `status` 只输出非敏感元数据和公钥指纹。
