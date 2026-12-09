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

Hub 的 `remoteRoots` 必须包含各平台实际使用的绝对项目根目录，可以同时配置 Linux 和 macOS 路径：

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

## 一键安装约定

正式产品的接入体验应当只有一条命令。以下接口需要先发布安装脚本和 daemon 包分发端点；当前未发布的 `0.1.0` 开发构建尚未提供该公网安装端点。

### Linux 或用户级 macOS

```sh
curl -fsSL https://dsh.example/remote/install.sh | bash -s -- \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "ecs-prod-01"
```

### 无人值守 macOS

```sh
curl -fsSL https://dsh.example/remote/install.sh | sudo bash -s -- \
  --system \
  --token "$ONE_TIME_ENROLLMENT_TOKEN" \
  --label "mac-mini-build"
```

安装脚本必须自动完成：

1. 识别 Linux/macOS 和 x64/arm64。
2. 安装或选择 Node.js 24.22.3，不能静默覆盖不兼容的系统运行时。
3. 下载并校验 daemon 包。
4. Hub 使用私有证书时安装指定 CA。
5. 创建权限受限的状态目录和项目根目录。
6. 执行一次注册，且不持久化注册令牌。
7. 按平台安装并启动 systemd、LaunchAgent 或 LaunchDaemon。
8. 配置开机/登录自启和进程崩溃恢复。
9. 等待 daemon 健康，并在失败时输出可操作的诊断信息。
10. 重复执行时支持幂等升级，同时保留已有设备身份。

安装脚本完成初始化后应退出。进程保活由 systemd/launchd 负责，WSS 断线重连由 daemon 自己负责。

## 当前手动安装方式

在安装器和包分发端点发布之前，需要先构建或取得 tarball：

```sh
npm install --global ./dsh-remote-daemon-0.1.0.tgz
```

注册时，状态目录权限为 `0700`，私钥状态文件权限为 `0600`。默认状态文件为 `$DSH_REMOTE_HOME/state.json`；未设置该变量时使用 `~/.dsh-remote/state.json`。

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

`Restart=on-failure` 会在进程异常退出时重新拉起，但不会对抗管理员主动停止或设备被中心端撤销。普通网络中断由 daemon 内部处理，通常不会退出进程。

## macOS 用户级 LaunchAgent

需要访问当前登录用户项目时使用 LaunchAgent：

- 身份状态：`~/.dsh-remote`
- 项目目录：`~/DSHProjects`
- 配置文件：`~/Library/LaunchAgents/ai.deepseek.dsh-remote.plist`
- 配置：`RunAtLoad=true`、`KeepAlive=true`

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
- 身份状态：`/Library/Application Support/DSH Remote`
- 项目目录：`/Users/Shared/DSHProjects`
- 开机启动，不依赖用户登录

```sh
sudo launchctl bootstrap system /Library/LaunchDaemons/ai.deepseek.dsh-remote.plist
sudo launchctl enable system/ai.deepseek.dsh-remote
sudo launchctl kickstart -k system/ai.deepseek.dsh-remote
sudo launchctl print system/ai.deepseek.dsh-remote
```

不要默认使用 Desktop、Documents、Downloads、Mail、Photos 等受 TCC 保护的位置。如果业务必须访问这些目录，管理员需要给实际执行的 daemon/Node 二进制授予“完全磁盘访问权限”；launchd 本身不能绕过 macOS 隐私控制。

## 私有 TLS 证书

优先使用具有公网可信证书的域名。Hub 使用私有 CA 或自签名证书时，只把 CA 证书复制到远程主机，并配置：

```sh
NODE_EXTRA_CA_CERTS=/etc/dsh-remote/dsh-ca.pem
```

不得使用 `NODE_TLS_REJECT_UNAUTHORIZED=0`，也不能把永久性的 `curl -k` 作为安装方案。下载的包必须在执行前完成来源认证和完整性校验。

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
