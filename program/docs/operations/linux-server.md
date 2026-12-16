# 利明智耀工作台 · Linux 单机部署与升级

服务器版面向一台 Linux 主机、一个 Node.js 24 Web 进程和同机持久云盘上的 SQLite。团队成员用浏览器访问。Windows 的 `start-local.bat`、`start-lan.bat` 仍使用各自的本地开发环境。

## 本次开放范围

- 支持首次开通、密码登录、项目与成员权限、选题、写稿、审核、发布记录和方法库。服务端直接通过 `node:sqlite` 读写本机数据库，兼容原业务层的预编译语句和事务接口。正式进程无需 Cloudflare 账号、D1、Wrangler 或 R2。
- 服务器没有设置媒体存储。需要上传、存取原片或分析视频时会提示存储未配置。此次不搬动开发电脑上的视频，也不默认写入服务器文件系统或 OSS。
- 新服务器从空白业务库开始。原 Windows 的测试账号、`.dev.vars`、`.wrangler/state` 和分析服务运行目录完全分开。新库仅预装仓库授权的方法库。不要把开发库直接改名为服务器库。
- 此包不含 Python 分析服务、媒体模型、外部模型密钥或自动备份。外部模型功能需管理员在设置中单独配置。启用前先确定允许外发的内容。本次没有测量 2 核 2 GB 下的真实业务容量。

## 1. 在发布机生成版本

建议在干净的 Linux 构建环境完成打包，避免占用小型服务器的内存。使用仓库指定提交、Node.js 24 和 npm。下面命令从仓库根目录开始。已有压缩包可直接看下一节。

```sh
cd program
npm ci --no-audit --no-fund
npm run typecheck
npm run build
npm run test:server
npm run server:pack
```

输出为 `deliveries/liming-server-<版本>.tar.gz` 和对应的 `.sha256`。版本含 Git 提交及构建摘要。`dirty` 表示构建时工作区有尚未提交的内容。验收使用临时目录、独立端口和模拟业务数据。仓库的 `.github/workflows/linux-server.yml` 可在 Ubuntu 上重复这一流程并启动解压后的包，不包含自动部署。

`npm run build:worker` 和 `npm run test:lan` 用于 Windows 开发版的 Worker 测试，会重建同一 `dist` 目录，请在独立开发副本中使用。服务器升级始终解压至新目录。

## 2. 分开存放代码、配置和数据库

| 路径示例 | 内容 |
| --- | --- |
| `/opt/liming/releases/版本号` | 此版本代码、编译结果、锁文件、SQL 迁移和运行依赖 |
| `/opt/liming/current` | 指向已验收版本的符号链接 |
| `/var/lib/liming/workbench.sqlite` | 业务数据库，同目录可能出现 `-wal` 和 `-shm` 文件 |
| `/var/lib/liming/runtime.json` | 模型配置加密密钥、服务令牌和首次开通码摘要。单独保护，丢失时无法用新密钥替代 |
| `/var/lib/liming/setup-code.txt` | 仅首次开通使用的随机码，开通后可移出服务器 |
| `/var/lib/liming/process-lock.sqlite` | 单实例锁。进程退出时系统释放锁，保留文件是正常现象 |

使用普通服务账号 `liming`。让它拥有数据目录，目录权限 `0700`，私密文件权限 `0600`。请确认挂载的持久云盘可用。数据目录应放在代码、Git 仓库和可公开访问的目录之外，每一个测试或正式实例单独指定绝对路径 `LIMING_HOME`。运行中的数据库放在本机文件系统上。

下面是新机示例，假设已准备好服务账号、Node 24、npm、tar 和一个只含本次压缩包与校验文件的收件目录。使用具有相应权限的账号准备目录。用实际版本名替换 `release-001`。

```sh
sha256sum -c liming-server-*.sha256
sudo install -d -o liming -g liming -m 0700 /var/lib/liming
sudo install -d -o liming -g liming -m 0755 /opt/liming/releases/release-001
sudo -u liming tar -xzf liming-server-*.tar.gz -C /opt/liming/releases/release-001
cd /opt/liming/releases/release-001
sudo -u liming npm ci --omit=dev --no-audit --no-fund
sudo -u liming env LIMING_HOME=/var/lib/liming npm run server:init
sudo -u liming env LIMING_HOME=/var/lib/liming npm run db:server:status
sudo ln -s /opt/liming/releases/release-001 /opt/liming/current
```

`server:init` 仅供新安装，生成独立密钥并执行全部 SQL。发现已有文件会停止，不覆盖原账号、数据库或密钥。误指向空目录时 `npm start` 和 `db:server:migrate` 都不会创建业务数据库。

## 3. 启动、开通和团队访问

先核对 `command -v node` 指向的实际 Node 24 路径，与 `server/liming.service` 中两处路径保持一致。示例使用 `/usr/bin/node`。按上节约定部署后，可以使用随包模板。

```sh
cd /opt/liming/current
sudo install -m 0644 server/liming.service /etc/systemd/system/liming.service
sudo systemctl daemon-reload
sudo systemctl enable --now liming
curl -fsS http://127.0.0.1:3000/api/live
curl -fsS http://127.0.0.1:3000/api/health
```

也可在服务未运行时，使用 `sudo -u liming env LIMING_HOME=/var/lib/liming npm start` 前台诊断。默认监听 `127.0.0.1:3000`，可用 `PORT` 调整端口。每份数据库只允许一个服务进程。不要同时运行多进程集群。

首次开通先通过 SSH 端口转发访问服务器回环地址。在本人电脑运行 `ssh -L 13000:127.0.0.1:3000 运维账号@服务器地址`，浏览器访问 `http://127.0.0.1:13000`。在受控终端私下查看 `setup-code.txt` 并输入一次性开通码。开通后再次访问确认只显示登录页。禁止把初始化码、令牌或配置文件提交到 Git。

再将团队域名通过 HTTPS 反向代理到回环端口。代理应只接收指定域名，保留该域名作为 Host，覆盖 `X-Forwarded-Proto` 为 `https`，将 `X-Forwarded-Host` 设置为指定域名，关闭公共首次开通 POST 入口。保留首次状态 GET 供前端读取。模板中开启了 `VINEXT_TRUST_PROXY=1` 供本机代理使用。服务器始终关闭开发身份和转发身份登录。

## 4. 验收、升级与回退

- `/api/live` 检查 Web 进程。`/api/health` 核对业务表、迁移历史、校验值与数据库结构，返回实际版本、`databaseEngine=sqlite` 与 `mediaStorage=unconfigured`。检查失败返回 503。启动前发现数据库或版本不匹配会拒绝启动，日志用 `journalctl -u liming -n 100` 查看。
- 试用两个账号，确认未分配成员无法访问目标项目。保存并审核稿件，重启服务后重新登录并检查版本历史。重启会撤销旧会话，把中断的 Web 生成任务标为失败，保留已有稿件和请求记录。
- 升级时在新目录安装生产依赖，先停服务，确认进程退出。以受限权限备份整份数据目录和匹配的私密配置，另保留旧代码版本。在线只复制主 SQLite 文件可能遗漏 WAL 中的写入。
- 在**新版本目录**里，以同一个 `liming` 账号和 `LIMING_HOME` 执行 `npm run db:server:migrate` 和 `npm run db:server:status`。脚本按完整文件名和 SHA-256 检查历史，只在事务中执行待应用项。重复执行没有新增变更时会报告 `added: 0`。切换 `current` 链接并启动服务，再检查健康接口和业务流程。
- 迁移失败先查日志和挂载路径。不要删除迁移记录或重新初始化。需要回退已成功迁移的数据库时，先保留故障现场，在隔离目录恢复上一版本数据库和匹配的配置，连同旧代码验收后再切换。恢复点之后的新增数据需要单独处理。
- 接入真实业务前，再进行一次独立备份恢复演练，配置定时备份和外部告警，测量并发编辑时的内存与保存响应时间。
