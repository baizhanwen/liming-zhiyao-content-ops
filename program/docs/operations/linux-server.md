# 利明智耀工作台 · Linux 单机部署与升级

服务器版面向一台 Linux 主机、一个 Node.js 24 Web 进程和同机持久云盘上的 SQLite。团队成员用浏览器访问。Windows 的 `start-local.bat`、`start-lan.bat` 仍使用各自的本地开发环境。

## 从 GitHub 取得已验收的版本

GitHub 保存源码、版本和验收流程。合并代码不会自动切换服务器。运维账号在相应服务器上独立开通，测试和生产用不同的账号库和密钥。

1. 在 GitHub 的 Actions 中打开 `Verify self-hosted Linux server`，从 `main` 手动运行，勾选保留服务器安装文件。只有手动勾选并通过测试才上传代码包和校验文件，保留 7 天。普通验证不上传。公开仓库的安装文件应按公开代码处理。
2. 核对运行记录中的完整提交号。可在服务器的空收件目录中按下方命令获取相应的构建产物。服务器上的 GitHub CLI 只需对源仓库和 Actions 有读取权限。将 `RUN_ID`、`COMMIT_SHA` 分别替换成这次成功运行的编号和完整提交号。
3. 核对校验值后，首次部署直接从第 2 节开始，已有部署跳到第 6 节。先在测试机验收，再用相同的版本和校验值升级正式机。只部署代码，保留各自已有的数据目录。

```sh
gh run download RUN_ID --repo baizhanwen/liming-zhiyao-content-ops --name liming-linux-COMMIT_SHA
sha256sum -c liming-server-*.sha256
```

上传白名单仅包含 `liming-server-*.tar.gz` 与对应的 `.sha256` 文件。不要给此工作流配置服务器 SSH 私钥、运维密码或动态码。没有可用产物时，也可以从相同提交按第 1 节构建。

## 本次开放范围

- 支持首次开通、密码登录、项目与成员权限、选题、写稿、审核、发布记录和方法库。服务端直接通过 `node:sqlite` 读写本机数据库，兼容原业务层的预编译语句和事务接口。正式进程无需 Cloudflare 账号、D1、Wrangler 或 R2。
- Web 服务首次启动会自动在 `LIMING_HOME/media` 建立私有媒体目录，保存手工上传的原片、采集回传的原片、关键帧、字幕等文件。SQLite 记录项目、文件索引、转写和分析结果。数据库中的历史字段 `r2_key` 只作为逻辑标识。此版本不接入 OSS，不搬动开发电脑上的视频。
- 全新安装从空白业务库开始。已有 Worker 数据请先看第 2.1 节。原 Windows 的测试账号、`.dev.vars`、`.wrangler/state` 和分析服务运行目录完全分开。新库仅预装仓库授权的方法库。不要把开发库直接改名为服务器库。
- 包含 Python 分析服务源码、锁文件和 systemd 模板。要实际分析视频，还要按第 4 节安装依赖并启动服务。模型权重、外部模型密钥和自动备份未随包提供。启用外部模型前，先确认允许发送的文本与画面。

## 1. 在发布机生成版本

建议在干净的 Linux 构建环境完成打包，避免占用小型服务器的内存。使用仓库指定提交、Node.js 24 和 npm。验收还需要 Python 3.11 与 FFmpeg，默认调用 `python3`，可用 `LIMING_TEST_PYTHON` 指定解释器。下面命令从仓库根目录开始。已有压缩包可直接看下一节。

```sh
cd program
npm ci --no-audit --no-fund
npm run typecheck
npm run build
npm run test:server
npm run server:pack
```

输出为 `deliveries/liming-server-<版本>.tar.gz` 和对应的 `.sha256`。版本含 Git 提交及构建摘要。`dirty` 表示构建时工作区有尚未提交的内容。验收使用临时目录、独立端口和 FFmpeg 合成视频。通过真实分析客户端验证原片、关键帧、字幕、重启后播放和权限，采集来源与模型结果使用测试数据。设置 `LIMING_ANALYZER_PYTHON` 为已安装基础依赖的 Python 路径后，还会启动真实分析服务执行一次空队列轮询。仓库的 `.github/workflows/linux-server.yml` 可在 Ubuntu 上重复这一流程并启动解压后的包，不包含自动部署。

`npm run build:worker` 和 `npm run test:lan` 用于 Windows 开发版的 Worker 测试，会重建同一 `dist` 目录，请在独立开发副本中使用。服务器升级始终解压至新目录。

## 2. 分开存放代码、配置和数据库

| 路径示例 | 内容 |
| --- | --- |
| `/opt/liming/releases/版本号` | 此版本代码、编译结果、锁文件、SQL 迁移和运行依赖 |
| `/opt/liming/current` | 指向已验收版本的符号链接 |
| `/var/lib/liming/workbench.sqlite` | 业务数据库，同目录可能出现 `-wal` 和 `-shm` 文件 |
| `/var/lib/liming/media/` | 原片和分析附件，含索引、`.store-id` 及可选的公司采集 Cookie 快照，需连同数据库备份和恢复 |
| `/var/lib/liming/model-cache/`、`chromium/`、`.local/analyzer-work/` | 分析模型、采集浏览器和任务临时目录，另预留空间 |
| `/var/lib/liming/runtime.json` | 模型配置加密密钥、服务令牌和首次开通码摘要。单独保护，丢失时无法用新密钥替代 |
| `/var/lib/liming/setup-code.txt` | 仅首次开通使用的随机码，开通后可移出服务器 |
| `/var/lib/liming/process-lock.sqlite` | 单实例锁。进程退出时系统释放锁，保留文件是正常现象 |
| `/var/lib/liming-ops/` | 运维服务独立的账号库、验证器加密密钥、事件和审计，属于 `liming-ops` 用户，升级时保留 |

使用普通服务账号 `liming`。让它拥有数据目录，目录权限 `0700`，私密文件权限 `0600`。请确认挂载的持久云盘可用。数据目录应放在代码、Git 仓库和可公开访问的目录之外，每一个测试或正式实例单独指定绝对路径 `LIMING_HOME`。运行中的数据库放在本机文件系统上。

**仅适用于空库新装。已有 Worker 数据请跳到第 2.1 节，避免把空工作台接到现有入口。**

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

## 2.1 旧 Worker 实例保留数据迁移

已有业务的 Worker 实例走本节，跳过空库 `server:init` 和切换链接的示例。`db:server:migrate` 仅用于已经由新版管理的 SQLite。旧服务、原盘和离线备份独立保留。导入工具不修改原库，不启停服务，不切换入口。

1. 先在副本演练。正式取快照前停止接收新写入，等视频、字幕、生成和审核保存等工作结束，停下旧服务后备份完整的 `.wrangler/state/v3` 目录，包含 `d1`、`r2`、SQLite 的 WAL 及所有对象文件。单独保管旧版代码、配置和密钥，验证备份可以恢复。不要直接向运行中的数据库取数。
2. 使用 Node 24 和已构建的发布目录。`--snapshot` 指向离线备份的 v3 目录。`--target` 必须是**还不存在**的全新目录，父目录应为受控的持久盘目录，服务账号可写。预留完整媒体、两份数据库、临时校验空间和磁盘余量。导入过程中会在目标旁创建私有临时目录。
3. 如果库内有加密的模型或 TikHub 凭据，另提供权限为 0600、仅含原 `MODEL_SETTINGS_ENCRYPTION_KEY` 的 64 位十六进制文本文件。不要将密钥本身放入命令参数、日志或仓库。无加密凭据可省略 `--key-file`。只在环境变量中的供应商配置需独立恢复，分析服务令牌会重新生成。

```sh
# 以数据目录所属账号运行，以下均为示例路径
npm run server:import-worker -- \
  --snapshot /mnt/offline/worker/v3 \
  --target /var/lib/liming-data/rehearsal-01 \
  --key-file /mnt/private/model-key.txt
LIMING_HOME=/var/lib/liming-data/rehearsal-01 npm run db:server:status
```

工具支持本项目 0063 至 0065 的单库 Miniflare 布局，核对旧表与列，在临时目录建立新版迁移记录，复制业务记录并检查行数、内容差异和外键。保留历史报告、断点、转写、模型调用账本、方法库、账号与权限。旧会话、进程心跳及模拟器内部表不导入，用户需要重新登录。工具会读取主桶和旧桶的已提交对象，逐项检查源文件摘要、活跃媒体引用和目标回读结果。缺表、异构数据库、未完成的分析任务、缺失的对象、错误密钥或同键内容冲突都会阻止发布目标目录。校验通过后才将临时目录改名。导入失败先核对备份，保持原服务数据不动。意外断电留下的 `.liming-import-*` 目录不能当作可用实例。

4. 保存导入输出的各表行数、对象数和字节数。对照本次快照逐项核对，尤其是最新报告选择、历史版本和模型调用数。用独立端口、只读业务操作检查原账号登录、权限隔离、字幕、原片与拖动播放，重启后再检。验收时保持分析服务停用，不发起新分析。匿名健康接口正常为 HTTP 200 与 `{"status":"ok"}`，另查私有运维状态。
5. 正式切换前再对最新停写快照导入到另一个新目录。另行安排切换和恢复演练，不让两套服务同时接收写入。需要回退时先停写、保留新库差异，再切回旧代码、配置和原数据。新库已有的增量需单独对账。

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

## 4. 开启视频分析

Web 首次成功启动后，`/api/health` 应返回 `{"status":"ok"}`。存储状态请在[独立运维后台](platform-ops.md)核对。首次绑定要求媒体目录为空，已有绑定的数据库必须配对原来的媒体目录。不能删除或替换 `.store-id`，也不要通过 Nginx 公开映射 `media`。播放请求经项目权限校验，支持拖动进度条。反向代理需允许上传请求体，例如 Nginx 的 `client_max_body_size 55m`，并透传 `Range`。工作台手工上传单个文件上限 50 MiB，分析服务走回环接口流式回传原片，上限 1 GiB。

选择 Linux x86-64、Python 3.11、uv、FFmpeg（含 ffprobe）和 Node 24，预先安装适配发行版的 Chromium、OpenCV 和 Paddle 运行库。确保 `liming` 账号能执行这些命令。以下命令在已解压的版本目录运行，以 `liming` 身份安装。只装本配置使用的 CPU 识别引擎，省去 FunASR、PyTorch 与对应的大型依赖。虚拟环境按版本独立，模型与 Chromium 缓存放在持久目录。

```sh
cd /opt/liming/current
sudo -u liming env HOME=/var/lib/liming sh -eu <<'INSTALL'
cd services/analyzer
uv venv --python 3.11 .venv
uv export --locked --extra server-cpu --no-emit-project --python 3.11 --output-file requirements-cpu.txt
uv pip sync --python .venv/bin/python --require-hashes requirements-cpu.txt
ffmpeg -version | head -1
ffprobe -version | head -1
collector=liming_analyzer/douyin_collector/node
npm --prefix "$collector" ci --omit=dev --no-audit --no-fund
export PLAYWRIGHT_BROWSERS_PATH=/var/lib/liming/chromium
npm --prefix "$collector" run install-browser
INSTALL
sudo install -m 0644 server/liming-analyzer.service /etc/systemd/system/liming-analyzer.service
sudo systemctl daemon-reload
sudo systemctl enable --now liming-analyzer
sudo systemctl status liming-analyzer --no-pager
```

两个服务使用相同的 `LIMING_HOME` 和 `PORT`。分析服务只向本机 Web 端口领取任务，从私有 `runtime.json` 读取服务令牌。更换路径或端口时同步调整两个服务模板和安装命令。在运维后台确认分析服务在线，公司管理员到工作台的「公司设置」配置结构分析模型及所需的视觉模型。首次使用可能下载语音和 OCR 模型。先分析一条已获授权的短片，再试链接采集，确认能播放原片并查看字幕和报告。可用 `journalctl -u liming-analyzer -n 100` 查看分析日志。

### 4.1 视频队列与内存

只启动一份 `liming-analyzer.service`，由它按需启动独立的分析子进程。用户可以连续提交多个视频，等待执行的任务保留在 SQLite。每个视频同时只允许一个任务执行。取消中的任务在释放资源或租约到期之前仍占用名额。有字幕核查等待时，调度器会等当前视频完成，给核查留出独立执行的机会。

Web 服务每 5 秒检查 CPU 和可用内存，领取任务时在数据库中核对活跃任务数。以下为初始策略。

| 服务器状态 | 新任务如何处理 |
| --- | --- |
| 队列空闲后首次启动，或采样失败 | 先执行 1 个 |
| 已有任务占满当前名额，连续两次 CPU 使用率不超过 60% 且可用内存至少 1280 MiB | 每次多开放 1 个名额 |
| CPU 使用率达到 80% 或可用内存不足 768 MiB | 上限降为 1，已有任务继续，等它们结束后逐个领取。至少 30 秒后才允许重新增加 |
| 负载介于两者之间 | 暂停增加并发，空闲后收回多余名额 |

`liming.service` 中 `LIMING_ANALYSIS_MAX_JOBS` 默认为 4，可设为 1 至 8 的整数。实际并发还受可用核心数和总内存约束。首个名额与 Web 预留 1024 MiB 的预算，额外每个名额按 768 MiB 估算。两个名额要求进程可用的总内存上限至少为 1792 MiB。实测总内存为 1774 MiB 的 2 核机器仍只能同时执行 1 条，多条提交会排队。小内存环境首次验收建议将上限设为 1。调整配置后在维护窗口重启服务。Windows 本地开发入口保留单任务执行方式。

语音使用 faster-whisper 的 `small` CPU 模型。语音识别和 FFmpeg 解码各默认使用 1 个计算线程，单个任务的视觉请求并发为 1。额外子进程在任务结束后释放，首个处理进程在空闲约 45 秒后释放。重试会校验中间结果的来源。原片或分析输入发生变化时请重新分析，避免沿用旧结果。

内存预算是估算值。浏览器、语音和 OCR 同时运行仍可能耗尽 2 GB 内存。正式使用前，连续提交至少 3 条代表性视频，在运维页查看执行数、等待数和限流原因，并记录内存峰值、耗时与磁盘占用。核对每条视频的原片、字幕、报告和重启后的播放情况。

### 4.2 上传与临时文件

手工上传视频和导入素材时，Web 服务边接收边计算校验值，先写入私有的 `LIMING_HOME/upload-spool`，随后写入媒体目录。磁盘应容得下临时文件和正式文件。请求结束即清理暂存，重启时只清理符合命名规则的暂存文件。媒体写入前先在数据库登记本次写入。重启持有安装锁后，系统核对索引并清理已登记的未发布文件或已替换的旧版本，不自动删除无记录文件。首次绑定中断只允许续接本库登记的同一标记。分析服务只清理自己工作目录下带有识别标记的临时目录。

新公司的 200 GiB 配额只是业务上限，磁盘可用空间不足约 256 MiB 时媒体写入会被拦截。监控持久盘空间并提前扩容，系统不会自动删旧视频腾空间。

## 5. 独立运维服务

按[平台运维操作手册](platform-ops.md)的「服务器安装」步骤启用 `liming-ops.service` 并安装 `/usr/local/sbin/liming-ops`。首次执行手册中的 SSH 开通命令，打开一次性链接即可完成开通。服务器后台监听 `127.0.0.1:3100`，浏览器通过 SSH 隧道使用 `127.0.0.1:13100`。客户域名及公网安全组均不开放运维端口。已有版本升级时同步更新服务模板和命令入口，保留服务器上的运维数据目录。

## 6. 验收、升级与回退

- `/api/live` 检查 Web 进程。`/api/health` 核对业务表、迁移历史、校验值、媒体目录标识、权限和剩余空间，只返回 `ok` 或 `degraded`，版本通过主机上的 `npm run db:server:status` 检查。检查失败返回 503。此接口不代表分析服务或外部模型已就绪。启动时发现版本或数据目录不匹配会拒绝启动，日志用 `journalctl -u liming -n 100` 查看。
- 试用两个账号，确认未分配成员无法访问目标项目。保存并审核稿件，重启服务后重新登录并检查版本历史。重启会撤销旧会话，把中断的 Web 生成任务标为失败，保留已有稿件和请求记录。
- 升级时在新目录安装生产依赖和第 4 节的分析依赖。等待正在分析的任务完成，先停分析服务，再停 Web。切换版本时同步重启运维服务，保留独立的运维账号目录。以受限权限同时备份数据库、`media` 整个目录（包括隐藏文件）和匹配的私密配置，另保留旧代码版本。在线只复制主 SQLite 文件可能遗漏 WAL 中的写入。
- 在**新版本目录**里，以同一个 `liming` 账号和 `LIMING_HOME` 执行 `npm run db:server:migrate` 和 `npm run db:server:status`。脚本按完整文件名和 SHA-256 检查历史，只在事务中执行待应用项。重复执行没有新增变更时会报告 `added: 0`。切换 `current` 链接并启动服务，再检查健康接口和业务流程。
- 迁移失败先查日志和挂载路径。不要删除迁移记录或重新初始化。需要回退已成功迁移的数据库时，先保留故障现场，在隔离目录恢复上一版本数据库和匹配的配置，连同旧代码验收后再切换。恢复点之后的新增数据需要单独处理。
- 接入真实业务前，再进行一次独立备份恢复演练，配置定时备份和外部告警，测量并发编辑时的内存与保存响应时间。
