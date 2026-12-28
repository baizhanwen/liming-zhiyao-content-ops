# 利明智耀平台运维后台

正式运维账号保存在 Linux 服务器。GitHub 保存代码和部署模板，开发机只用于开发和演练。更换电脑只需恢复 SSH 访问并使用原账号、密码和手机验证器。不同服务器分别开通，不同步任何验证凭据。

## 技术人员直接查看

公司管理员（老板）可在工作台查看自家公司的整体概况（工作进度台、数据报告与公司设置），不显示「平台运维」菜单。

技术人员由公司管理员在「成员与权限」中邀请或调整角色创建。使用原工作台地址和账号登录，点击左侧「公司设置」下方的「平台运维」，即可查看只读运行概览，包括全平台视频分析队列、并发上限、CPU、内存、媒体盘和服务状态。技术人员同时保留「公司设置」（含模型与 TikHub 配置，不可修改公司名称），以及被分配企业空间的业务模块权限。无需桌面启动器、SSH、独立运维账号或额外动态码。

工作台每次读取 `GET /api/platform-ops?organizationId=…` 都校验当前账号、公司和技术人员身份。公司管理员与普通员工没有菜单，直接请求接口也会被拒绝（403）。返回内容仅含主机及队列汇总，不含具体任务、公司名称、人员信息或操作日志。技术人员失去权限后，下次请求会清除已显示的数据。

下面的独立后台继续提供服务事件、操作审计和授权管理。使用工作台运行概览时可以跳过这些步骤。

## 首次开通独立运维后台

先由主机管理员完成下方的「服务器安装」。将命令里的 `admin@server` 换成有 sudo 权限的 SSH 用户和服务器地址。在自己的终端执行一次，Windows PowerShell、macOS 和 Linux 都可使用。

```sh
ssh -t -o ExitOnForwardFailure=yes -L 127.0.0.1:13100:127.0.0.1:3100 admin@server sudo /usr/local/sbin/liming-ops
```

1. 通过 SSH 验证后，保持终端打开。点击终端中的一次性链接或完整复制到这台电脑的浏览器。不要复制到聊天、工单、GitHub 或录屏中。
2. 页面已填好首个账号 `liming.ops`。用手机验证器扫描二维码，设置至少 12 位的独立密码，输入 6 位动态码，点击「开通并登录」。默认只读。
3. 退出后台，回到终端按回车关闭连接。完成开通后重复执行同一命令只显示登录地址，不重置密码和权限。已停用的账号同样会阻止重新开通首个账号。

链接自签发起 30 分钟内有效。浏览器会将链接中的凭据换成仅保存在当前页面内存的临时凭证，并清除地址栏中的凭据。二维码仅可领取一次。若首次开通前关闭或刷新了页面，重新执行上面的命令，使用新二维码。其他人的邀请或重置由主机管理员重新签发。原有的手动激活码仍可通过「已有激活码，手动输入」使用。

## 日常登录独立运维后台

普通运维人员只需获准连接该 SSH 隧道，无需 sudo 或代码仓库权限。使用 SSH 用户名替换 `operator`，保持终端运行，打开 [运维登录](http://127.0.0.1:13100/)。输入运维账号、密码和新一组动态码。结束后退出后台并在终端按 Ctrl+C。

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:13100:127.0.0.1:3100 operator@server
```

推荐由主机管理员给只读运维人员配置仅允许转发至 `127.0.0.1:3100` 的独立 SSH 身份，禁用交互式 shell 和其他转发。不要把服务器管理员的 SSH 私钥分给其他人。

- 服务器的业务进程和运维进程分别使用 3000 和 3100。浏览器的 13100 只用于 SSH 本地转发，服务器不监听 13100。客户域名、反向代理、安全组均不开放运维端口。端口转发失败时请勿继续打开链接。
- 后台严格核对 Host 和 Origin。更改转发端口时，同步修改服务和管理脚本中的 `LIMING_OPS_TUNNEL_PORT` 以及 SSH 命令的本机端口。服务监听端口 `LIMING_OPS_PORT` 与 SSH 目标端口保持一致。
- 工作台账号、GitHub 身份、SSH 身份及独立运维账号各自独立。技术人员只能通过工作台查看只读运行概览。运维登录会话刷新页面后失效。

## 权限与数据

| 身份 | 能力 |
| --- | --- |
| 客户成员 | 本人有权访问的业务内容、当前项目中的个人队列统计和分析可用性 |
| 公司管理员 | 自己公司的成员、模型配置、配额、用量、公司审计与整体业务概况（不含平台运维） |
| 技术人员 | 被分配企业空间的业务权限、公司设置（含模型与 TikHub 配置，不可修改公司名称）及全平台只读运行概览 |
| 只读运维 | CPU、内存、媒体盘、数据库、服务事件、任务汇总、异常提示与运维审计 |
| 已授权运维 | 额外允许指定的服务操作，每次需要新动态码。Linux 还需要主机单独启用重启权限 |

运维账号没有客户项目、素材、文案、报告、模型密钥或任意命令执行入口。单独的主机管理员负责签发和停用账号。客户首次开通码、邀请链接和公司管理员身份均不能取得独立运维账号权限。私有化交付由主机所有者决定是否启用，源码没有默认账号密码或厂商预留登录方式。

## 服务器安装

在 [Linux 部署](linux-server.md) 完成后执行。示例使用 Node.js 24、systemd、runuser 和 sudo。主机管理员从已验收的版本安装命令入口。应用代码在 `liming-ops` 服务用户身份下运行。运维账号库和验证器加密密钥分别保存在 `/var/lib/liming-ops/operators.sqlite` 和 `/var/lib/liming-ops/totp.key`，权限分别为 0600，目录为 0700。业务目录 `/var/lib/liming` 保持 0700。两个目录都应位于持久盘上、代码目录外。

```sh
cd /opt/liming/current
id liming-ops >/dev/null 2>&1 || sudo useradd --system --user-group --home-dir /var/lib/liming-ops --shell /usr/sbin/nologin liming-ops
sudo install -d -o liming-ops -g liming-ops -m 0700 /var/lib/liming-ops
sudo install -m 0644 server/liming-ops.service /etc/systemd/system/
sudo install -o root -g root -m 0755 server/liming-ops.sh /usr/local/sbin/liming-ops
sudo systemctl daemon-reload
sudo systemctl enable --now liming-ops
sudo systemctl is-active liming-ops
```

升级时保留 `/var/lib/liming-ops`，随版本重新安装命令入口和服务模板并执行 `sudo systemctl restart liming-ops`。从旧版升级还需在维护窗口更新 `liming.service` 并重启工作台，确保发布运行汇总。重启工作台会使已有客户登录失效。升级前未完成的绑定若无法继续，请重新签发。不要在 GitHub Actions 中执行开通命令。

## 邀请和管理其他运维人员

仅主机管理员可以在服务器私有终端执行下列命令。按需单独执行，将 `colleague.ops` 换成对方的独立账号。

| 操作 | 服务器命令 |
| --- | --- |
| 查看已开通账号 | `sudo /usr/local/sbin/liming-ops list` |
| 邀请只读运维 | `sudo /usr/local/sbin/liming-ops invite colleague.ops` |
| 撤销原凭据并重新绑定 | `sudo /usr/local/sbin/liming-ops reset colleague.ops` |
| 允许受限控制 | `sudo /usr/local/sbin/liming-ops grant colleague.ops` |
| 恢复只读权限 | `sudo /usr/local/sbin/liming-ops revoke colleague.ops` |
| 停用账号或撤销待开通邀请 | `sudo /usr/local/sbin/liming-ops disable colleague.ops` |

`invite` 不覆盖已开通账号。通过受控渠道把本人的一次性链接交给相应人员，对方先建立上面的日常 SSH 隧道再使用链接。签发新链接后旧链接立即失效。授权、撤权、重置和停用会使该账号旧会话失效。重置后必须用新链接绑定验证器，权限恢复为只读。

## 状态监控

运行概览顶部的「视频分析队列」汇总全平台的排队中、处理中、停止中和未结束任务数。排队中包含可重新领取的待恢复任务。最长等待从本次入队开始计算，待恢复任务从原租约到期开始计算。已领取且租约有效的任务计入处理中。未结束任务占用同一台主机的 50 个名额，满额会提示「队列已满」。仍占名额但无法归类的任务在「并发与提醒」中单独提示。页面每 10 秒刷新，队列卡片显示业务数据的实际采样时间。没有有效数据时显示「—」。

「并发与提醒」显示当前并发上限、配置上限和调节原因。当前上限降到 1 后，仍可能短暂看到多个任务执行中。调度器会让这些任务自然结束，随后按新的上限领取。上限由 Web 服务每 5 秒重算，运维页读取最近一份汇总，详情见[视频队列与内存](linux-server.md#41-视频队列与内存)。技术人员与独立运维账号均可查看这些汇总指标。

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

只给指定账号授权，执行 `sudo /usr/local/sbin/liming-ops grant maintainer`。授权后重新登录。控制操作需要未使用过的新动态码。系统会拒绝最近采样显示正在执行或正在停止分析的重启请求。采样存在延迟，仍需选择维护窗口。重启工作台会使客户登录失效，并影响关联分析服务。「已受理」表示命令已提交，需结合概览和服务事件确认恢复。撤销个人权限用 `revoke`。完全关闭时移除服务覆盖项和相应主机授权。

## 日常检查

- 登录会话只放在当前页面内存，最长 60 分钟。每个账号一次只保留一个有效会话。连续失败会触发限流。动态码标准见 [RFC 6238](https://www.rfc-editor.org/rfc/rfc6238)。
- 账号库 `operators.sqlite` 与二次验证密钥 `totp.key` 要配对保管。丢失密钥不可用新密钥直接替代。运维审计记录账号签发、权限变更、验证、登录退出、页面访问及控制操作结果。签发和改权记录中显示的是目标运维账号，执行者由主机审计确认。
- 登录失败先确认主机和验证器时间同步。连续使用同一动态码会被拒绝。服务详情过期时检查 `systemctl status liming liming-analyzer liming-ops` 和汇总文件的更新时间与组权限。
- 后台与业务进程位于同一台服务器。整台主机断电时后台也会离线。

## Windows 开发演练

仅开发机使用仓库根目录的 `start-ops.bat` 与 `setup-ops.bat`。先启动开发后台，再运行开通脚本，访问终端链接。开发后台监听 [http://127.0.0.1:3100](http://127.0.0.1:3100)。它和经 SSH 转发的服务器后台可以并存，正式账号和开发账号互不通用。开发机无需一直开机。

开发目录为 `%LOCALAPPDATA%\LimingZhiyao\ops\<项目标识>`。在 `program` 中使用 `npm run ops:local:account -- list` 查看开发账号。主机管理员可按需将 `list` 替换为 `grant liming.ops`、`revoke liming.ops` 或 `reset liming.ops --link`。安装依赖和启停本机分析服务需要额外授权。更新代码后若提示版本不匹配，等待任务结束，再用 `stop-local.bat` 和 `start-local.bat` 重启开发工作台。独立后台的控制台按 Ctrl+C 停止。

一次性凭证的使用和时效设计参考 [OWASP 指引](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)。本地端口转发参数见 [OpenSSH 手册](https://man.openbsd.org/ssh.1)。
