# Codex Mobile Bridge

用手机浏览器查看和继续电脑上的 Codex 会话。出门时也能发送消息、查看运行进度和下载结果。任务由运行 Codex 的 Windows 电脑执行。

[下载 Windows 安装器](https://github.com/GengsengGhou/codex-mobile-bridge/releases/latest/download/CodexMobileConnector-Setup.exe) · [发行说明](https://github.com/GengsengGhou/codex-mobile-bridge/releases/latest) · [服务器部署指南](docs/native-vps-deployment.md)

## 第一次使用

准备一台运行 Codex 桌面的 Windows x64 电脑，并向服务器管理员获取网页地址。首次使用还需要管理员提供的邀请链接或邀请码。

1. 下载并运行 Windows 安装器，然后打开 **Codex Mobile Bridge**。
2. 填写管理员提供的 HTTPS 地址，点击 **打开网页登录**。已有账号可以直接登录。新用户使用邀请注册。
3. 在网页的 **我的设备** 中给电脑起一个容易辨认的名字，例如「办公室电脑」。点击 **生成配对码**，再点击 **复制配对信息**。
4. 回到 Windows 连接器，点击 **粘贴配对信息** 和 **配对并连接**。打开 Codex 桌面，等连接器显示 **已连接**。
5. 在手机浏览器打开同一网址，用同一个账号登录。找到在线的电脑，点击 **打开在线会话**。

远程使用时，请保持电脑开机、联网、登录 Windows，并让 Codex 和连接器运行。关闭连接器窗口后，连接器会留在系统托盘。校验下载文件和恢复离线连接的步骤见 [快速开始](docs/quick-start.md)。

## 手机上能做什么

- 浏览项目和历史会话，搜索、置顶和整理常用会话。
- 新建或继续会话、发消息。发送新一轮消息时，可选用桌面提供的模型、推理强度和权限。
- 所用 Codex 桌面版本支持时，可在手机网页停止任务和处理审批。页面提示在桌面操作时，请回到运行任务的电脑处理。
- 浏览、预览和下载会话工作区的文件，或上传附件。消息支持 Markdown、公式和 Mermaid 图表。

## 两台电脑之间派任务

在两台 Windows 电脑上安装连接器，用同一个服务器和账号分别配对。在接收任务的电脑上，打开 **设置 → 电脑协作 → 允许其他电脑向本机派任务**，选择来源电脑和允许访问的项目，再保存。然后在来源电脑开启 **从这台电脑派任务** 并保存，完全退出并重新打开 Codex。

任务使用目标电脑自己的 Codex 设置和审批权限。双向协作需要在两台电脑上分别设置发送和接收权限。具体步骤见 [电脑协作指南](docs/computer-collaboration.md)。

## 更新

在 Windows 连接器的 **设置 → 应用更新** 中点击 **检查更新**。发现新版后，可点击 **下载并升级**，也可以下载新版安装器，在原安装目录运行。原配对和电脑协作授权会随升级保留。使用电脑协作时，升级后请完全退出并重新打开 Codex。

已经安装 4.0.0 的用户，可从发行页下载当前安装器，在原目录选择 **修复安装**，即可安装这次兼容修复。 [下载 Windows 安装器](https://github.com/GengsengGhou/codex-mobile-bridge/releases/download/v4.0.0/CodexMobileConnector-Setup.exe)

设备列表和手机会话由 Hub 提供。管理员更新 Hub 后，用户即可在原来的网址使用新版网页。自行部署时，请从发行页面下载部署包和校验清单，按指南备份数据和更新。[服务器部署与升级](docs/native-vps-deployment.md#数据库备份与升级)

## 使用帮助

- 更新或连接遇到问题，请查看 [Windows 安装与排错](docs/windows-installer.md)。
- Codex Mobile Bridge 由独立项目维护，Hub 会转发会话、指令和文件。请使用你信任的服务器。[使用条件与权限](docs/vps-device-hub.md)
