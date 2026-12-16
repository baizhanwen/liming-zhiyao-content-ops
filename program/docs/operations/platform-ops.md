# 利明智耀平台运维后台

工作台和运维后台是两个独立的进程。默认工作台使用 3000 端口，运维后台只监听 [http://127.0.0.1:3100](http://127.0.0.1:3100)。不要将运维端口转发到客户域名、局域网或公网。运维账号与客户登录相互独立，刷新运维页面需要重新登录。

## 权限与数据

| 身份 | 能力 |
| --- | --- |
| 客户成员 | 本人有权访问的业务内容、当前项目中的个人队列统计和分析可用性 |
| 公司管理员 | 自己公司的成员、模型配置、配额、用量和公司审计 |
| 只读运维 | CPU、内存、媒体盘、数据库、服务事件、任务汇总、异常提示与运维审计 |
| 已授权运维 | 额外允许指定的服务操作，每次需要新动态码。Linux 还需要主机单独启用重启权限 |

运维账号没有客户项目、素材、文案、报告、模型密钥或任意命令执行入口。单独的主机管理员负责签发和停用账号。客户首次开通码、邀请链接和公司管理员身份均不能取得运维权限。私有化交付由主机所有者决定是否启用，源码没有默认账号密码或厂商预留登录方式。

## Windows 源码开发机

1. 安装项目依赖后，双击仓库根目录 `start-ops.bat`，或在 `program` 中运行 `npm run ops:local`。如果端口已运行，直接打开上述地址。独立启动的控制台按 Ctrl+C 停止。只有主机管理员可执行下列本机命令。
2. 若已生成有效的本机激活码，直接使用。否则双击 `setup-ops.bat` 生成 `liming.ops` 的一次性激活码。该脚本只为尚未开通的账号签发，重复签发会使旧码失效。自定义名称用下面的命令。
3. 在运维登录页选择「首次使用或重置账号，前往激活」。输入激活码，在验证器中扫码或手动录入密钥，设置至少 12 位的独立密码，输入 6 位动态码。二维码由本机生成，不要截图转发。首次激活后只有查看权限。
4. 在「运行概览」查看设备、服务和任务状态。主机已启动本地开发工作台时，可查看「本机分析环境」。需要安装依赖、重新检测或启停分析服务时，主机管理员须先执行 `grant`。操作可能下载模型或影响任务，先确认正在运行的任务已结束。

在 `program` 中执行。仅为确实需要管理服务的指定人员授予控制权。

```powershell
npm run ops:local:account -- list
npm run ops:local:account -- invite colleague.ops
npm run ops:local:account -- grant liming.ops
npm run ops:local:account -- revoke liming.ops
npm run ops:local:account -- disable colleague.ops
npm run ops:local:account -- reset liming.ops
```

上表命令按需单独使用。`invite` 签发新账号，`reset` 停用原凭据并重新绑定验证器，两者均生成 30 分钟有效的一次性激活码。默认在当前终端私下显示，追加 `--file` 则写入运维私有目录内的 `activate-账号.txt`，成功激活后自动移除匹配文件。过期码不能使用，过期文件可移除。授权、撤权、重置、停用都会撤销此前的登录会话。重新激活恢复为只读权限。每名运维人员应有单独账号。

Windows 运维目录在 `%LOCALAPPDATA%\LimingZhiyao\ops\<当前项目标识>`，与代码和开发库分开。请使用独立、受保护的 Windows 本机用户。更换项目路径会改变安装标识。开发机只读查询当前项目的 Windows 模拟库；发现多份候选业务库时不会自行选择。更新代码后，若本机环境管理进程版本不匹配，等待任务结束后用 `stop-local.bat` 和 `start-local.bat` 重新启动工作台。停止工作台不会停止独立的运维服务。

## Linux 单机服务

先按照 [Linux 部署手册](linux-server.md) 安装 Node.js 24 和生产依赖。示例中主机用户 `liming` 运行 Web 服务，`liming-ops` 仅运行后台。确保代码目录允许这两个账号读取，业务目录 `/var/lib/liming` 保持 `0700`。升级时在维护窗口替换 Web 服务单元，重启 Web 会使已有客户登录失效。

```sh
cd /opt/liming/current
id liming-ops >/dev/null 2>&1 || sudo useradd --system --user-group --home-dir /var/lib/liming-ops --shell /usr/sbin/nologin liming-ops
sudo install -d -o liming-ops -g liming-ops -m 0700 /var/lib/liming-ops
sudo install -m 0644 server/liming.service server/liming-ops.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl restart liming
sudo systemctl enable --now liming-ops
sudo -u liming-ops env LIMING_OPS_HOME=/var/lib/liming-ops /usr/bin/node server/ops/account.mjs invite maintainer
```

在自己的电脑上建立 `ssh -N -L 3100:127.0.0.1:3100 运维账号@服务器地址`，打开 `http://127.0.0.1:3100` 激活。后台核对 Host 与 Origin，只接收匹配本机监听地址的请求。若开发机已使用 3100，将服务模板的 `LIMING_OPS_PORT` 及隧道两端一起改为另一空闲端口；`PORT` 保持与 Web 端口一致。

`liming.service` 每 15 秒在 `/run/liming-status/summary.json` 原子更新一次汇总，目录 `0750`、汇总文件 `0640`。运维服务通过组读取汇总，系统服务限制它访问客户数据目录。Web 服务停止后后台仍可访问，未取得采样或超过 45 秒的汇总会标为未知。持续检查 `/api/live`，在页面展示本机资源与任务异常，服务状态变化记入“服务事件”。CPU、内存或磁盘使用率到达 90% 时提示，媒体盘可用空间不足 1 GiB 时也会提示。仅展示整理后的状态事件，不返回可能含客户数据的原始进程日志。不包含站外告警推送、定时备份或 OSS。

### 按需开放 Linux 手动重启

Linux 服务模板默认自动处理异常退出。手动重启默认为关闭。需要时由主机管理员核对系统服务名、Node 路径及本机 systemd / polkit 的授权支持。仅授权运维服务用户重启 `liming.service`、`liming-analyzer.service`，不得授予通用 sudo 或 shell 权限。示例规则存为主机上由 root 管理的 `/etc/polkit-1/rules.d/50-liming-ops.rules`，仅在确认允许手动重启后安装。

```js
polkit.addRule(function(action, subject) {
  if (action.id !== "org.freedesktop.systemd1.manage-units" ||
      subject.user !== "liming-ops" || action.lookup("verb") !== "restart") return;
  var unit = action.lookup("unit");
  if (unit === "liming.service" || unit === "liming-analyzer.service") return polkit.Result.YES;
});
```

在 `sudo systemctl edit liming-ops` 中写入下面的服务覆盖项，再运行 `sudo systemctl restart liming-ops`。

```ini
[Service]
Environment=LIMING_OPS_RESTART=1
```

只给指定账号授权，使用上述 `account.mjs` 命令将 `invite maintainer` 改为 `grant maintainer`。授权后重新登录。控制操作需要未使用过的新动态码。系统会拒绝最近采样显示正在执行或正在停止分析的重启请求。采样存在延迟，仍需选择维护窗口。重启工作台会使客户登录失效，并影响关联分析服务。「已受理」表示命令已提交，需结合概览和服务事件确认恢复。撤销个人权限用 `revoke`；完全关闭时移除服务覆盖项和相应主机授权。

## 日常检查

- 登录会话只放在当前页面内存，最长 60 分钟。每个账号一次只保留一个有效会话。连续失败会触发限流。动态码标准见 [RFC 6238](https://www.rfc-editor.org/rfc/rfc6238)。
- 账号库 `operators.sqlite` 与二次验证密钥 `totp.key` 要配对保管。丢失密钥不可用新密钥直接替代。运维审计记录账号签发、权限变更、验证、登录退出、页面访问及控制操作结果。签发和改权记录中显示的是目标运维账号，执行者由主机审计确认。
- 登录失败先确认主机和验证器时间同步。连续使用同一动态码会被拒绝。服务详情过期时检查 `systemctl status liming liming-analyzer liming-ops` 和汇总文件的更新时间与组权限。
- 后台与业务进程位于同一台服务器。整台主机断电时后台也会离线。
