# 利明智耀内容运营工作台

## 正式运行

GitHub 保存代码并验证 Linux 版本。阿里云 Linux 服务器运行工作台、视频分析和独立运维后台，保存业务数据库、视频、运维账号与密钥。日常使用只需访问服务器，开发电脑可以关机。

1. 从 GitHub 指定已验收的提交，按 [Linux 安装与升级手册](program/docs/operations/linux-server.md) 部署。测试与正式服务器各自保存数据目录。
2. 服务器管理员按 [平台运维开通说明](program/docs/operations/platform-ops.md) 安装后台，在 SSH 终端获取一次性开通链接。后台只经受控隧道访问。
3. 客户通过工作台域名登录，平台运维使用独立账号。账号库、密钥、开通链接和视频均不提交 GitHub。

## Windows 开发与独立交付

以下 Windows 版单独运行。正式服务器不依赖下面的启动脚本。

[下载最新 Windows 完整版](https://github.com/baizhanwen/liming-zhiyao-content-ops/releases/latest)

在 Release 的 Assets 中下载 `LimingZhiyao-Windows-Full.zip`。默认包含当前完整开发版功能和 4,176 条方法原子，无需激活码。首次打开时创建公司和管理员账号，之后用邮箱、密码登录；模型服务的 API Key 由使用者在设置中填写。

### Windows 安装与使用

1. 完整解压 ZIP，打开其中的 `LimingZhiyao` 文件夹。
2. 保持联网，双击 `setup-local.bat`；缺少 Node.js 时按提示自动安装。
3. 双击 `start-local.bat`，在本机浏览器完成公司和管理员设置。
4. 公司管理员在「公司设置 → 模型配置」保存各用途的模型配置。
5. 源码版由主机管理员按[运维后台说明](program/docs/operations/platform-ops.md)开通独立运维账号。默认端口 3100，只有获授权的运维人员能配置和启动本机分析环境。Windows 主机也可以使用 `program/tools/setup-analyzer.bat` 和 `program/tools/start-analyzer.bat`。

Windows x64 默认用 Qwen3-ASR-1.7B 在本机 CPU 提取口播稿。首次配置会自动下载并校验约 2.40 GB 的 Qwen 模型文件，另需安装时间定位、OCR 等依赖。环境检查会实际识别一段中文语音。单独提取口播稿无需云模型 Key。

日常使用双击 `start-local.bat`，停止使用 `stop-local.bat`；团队协作使用 `start-lan.bat`。首次安装及模型下载需要网络，这个 ZIP 不包含预装依赖或模型缓存。 模型与依赖下载优先尝试本版支持的国内来源，失败后自动尝试后备来源；已完整下载并校验通过的文件可以复用。浏览器等组件仍需要访问其官方下载服务，网络可达性以使用者环境为准。下载包不携带开发者的密钥、数据库、媒体、Cookie、缓存或 Git 历史。

仓库已公开，可直接查看 Release 和下载附件。GitHub 自动生成的「Source code」压缩包是开发源码；安装使用请选择上面的完整版 ZIP。

## 本版视频分析

本节说明当前源码的功能；已发布安装包的功能和验证范围以对应 Release 说明为准。上传源码不会自动更新现有 Windows ZIP。

v12将报告可用性与口播核对分开：个别句子有疑义时，可靠文字与画面仍可完成分析，完整原稿保留，报告单独显示疑义及时间，未确认候选不会进入后续创作。四部分分析、分类、原片依据和口播稿使用统一页面；支持按句补充和已验证结果复用。数字、版本、专名和否定继续受证据规则保护，不增加音乐、语气、音效或音量分析。最近修复见 [更新记录](program/docs/CHANGELOG.md)，v12基础说明见 [版本说明](program/docs/releases/full-v20261111.8.md)。

已有安装先停止服务并备份，另存 `.dev.vars` 等私密配置；升级不自动重跑已完成任务。操作路径见 [备份、恢复与升级](program/docs/operations/备份恢复与升级操作.md)。

## 开发与发布

源码在 `program`，本机开发及维护说明见 [项目说明](program/README.md)。原始 `lmzy` 项目不属于此交付包。

发布工作流支持推送 `full-v*` 标签或在 GitHub Actions 手动运行。工作流先进行测试和隔离安装验证，通过后发布完整版 ZIP、SHA256 校验和验证报告；验证未通过时不发布安装包。依赖安装、模型服务连通性和真实视频效果仍以使用者环境中的实际结果为准。
