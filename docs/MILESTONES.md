# AtlasDesk 开发里程碑

本文记录各版本的交付范围，并保留 M0–M4 的原始计划和首轮验收记录。开发入口见 [技术规范](TECH_SPEC.md) 和 [README](../README.md#agent-接手开发)。每个阶段结束时都应能从干净工作区构建，复现本阶段的验收步骤，并通过已有回归测试。Git 提交建议按里程碑内的可验证改动划分。

## v0.5.0 交付记录

2026-12-11 正式发布。标签 `v0.5.0` 指向 `8df82344f49f3b75490c3c8a75db9bc60c469f79`。Windows x64 便携包共 104,222,037 字节，SHA-256 为 `d39443492f0ec337d8f4dcdbf6a552144c2c22d37f6a2c1897b3f01d9e4c8265`。便携包与校验文件均已核对 GitHub 记录的大小及摘要。[GitHub Release](https://github.com/soideracer-cell/AtlasDesk/releases/tag/v0.5.0) · [更新与升级说明](RELEASE_v0.5.0.md)

- **数据保护。** 持久化操作历史支持批量撤销和重做。回收站保留卡片和原件，便签可预览并恢复旧版。支持完整恢复点、共享内容的增量备份、保留策略与只读健康扫描。
- **连接授权。** 支持四档 Agent 权限、分区和内容范围、临时授权以及撤权。旧配置兼容 18 项完整工具和 12 项轻量工具，画布可关闭旧入口。
- **质量与兼容。** 202 项 Vitest、60 项 Windows 浏览器测试和 Windows／Linux CI 通过。原生剪贴板、外部 Office 和性能采样共 6 项可选测试跳过。正式 ZIP 已独立验证离线启动、旧 STDIO 配置、重启、预升级恢复点和 v0.4.6 回退，便签与附件哈希一致。恢复副本中的旧跨画布撤销回执可能因文件时间戳变化提示冲突。[GitHub CI](https://github.com/soideracer-cell/AtlasDesk/actions/runs/48591415442)
- **Token 验收。** 44 个离线场景相比 v0.4.6 无偏差。真实 Codex 冷连接 T01–T08 及复用会话通过，无整板读取。正式基线已登记。[正式基线](benchmarks/mcp-v0.5.0.json) · [自动化报告](benchmarks/v0.5.0-automation.md) · [真实 Agent 报告](benchmarks/v0.5.0-agent.md)

## v0.4.6 交付记录

2026-12-10 正式发布。标签 `v0.4.6` 指向 `7dba00dc1fa31c00d432c9b92cd36af9ab6c4969`。Windows x64 便携包和 SHA-256 文件已作为正式资产发布，并与 GitHub 记录的资产大小和摘要逐一核对。[GitHub Release](https://github.com/soideracer-cell/AtlasDesk/releases/tag/v0.4.6) · [更新与升级说明](RELEASE_v0.4.6.md)

- **Agent 操作。** 概览、条件计数、紧凑分页和便签分段读取通过 STDIO 验证。六项新工具覆盖空位、分区、排版、重叠与增量同步。完整工具集 18 项，轻量整理 12 项。浏览器支持查看、清空和导出脱敏的本机 MCP 消耗统计。
- **质量与兼容。** 正式源码通过 183 项 Vitest、51 项 Windows 浏览器测试和 GitHub Windows／Linux CI。6 项可选浏览器检查跳过。便携包通过独立启动、旧 MCP 配置连接、离线访问、预览与提交、重启和旧版回退，测试副本的便签与附件哈希一致。[GitHub CI](https://github.com/soideracer-cell/AtlasDesk/actions/runs/48438856948)
- **Token 验收。** 离线基准 44 个场景通过，正式基线已登记。真实 Codex 冷连接八项任务及复用会话通过，零全板读取。[正式 Token 基线](benchmarks/mcp-v0.4.6.json) · [自动化报告](benchmarks/v0.4.6-automation.md) · [真实 Agent 报告](benchmarks/v0.4.6-agent.md)

## v0.4.5-mcp.2 交付记录

### Agent 读取与整理

- 新增 `search`、`list`、`get` 和 `revision`。Agent 可直接查找卡片、读取单卡详情和获取写入版本。`revision` → `import_items` → `batch_arrange` 已通过真实 `stdio` 联调。
- `snapshot` 支持分区、分页和字段选择。显式关闭坐标、摘要、描述和图标且省略 `fields` 时，返回一份紧凑 JSON，保留全部卡片 ID、类型和分区归属。`search` 和 `list` 也支持 `fields`。旧调用保留原有响应。
- Inbox 提示会显示授权目录并区分空目录和缺失目录。Agent 可以自动入区、按网格整理、设置分区颜色、改名和删除卡片。写入冲突继续返回 `currentRevision`。

### 验收

- 387 张卡片、40 个分区的验证画布上，紧凑快照的完整 MCP 响应为 **22,152 字节**，无分页。用户验收反馈显示，典型 Agent 操作的 token 用量降低近九成。
- `pnpm check` 通过 164 项测试，生产构建通过。Chrome 端到端回归 49 项通过，6 项可选测试按默认配置跳过。Windows 便携 ZIP 已用旧数据副本验证启动和 MCP 连接。

### 升级和回退

从 v0.4.4 或本地验收版 v0.4.5-mcp.1 升级时，保存并退出 AtlasDesk，备份完整便携目录。解压新包并替换 `app/`，保留同级 `AtlasDesk-Data/`。启动并核对原画布和 Inbox。路径沿用时可用原 MCP 配置重新连接。

首次保存分区颜色会将对应画布的清单升级到 `schemaVersion: 10`。如需回退到 v0.4.4，先另存新版数据，再恢复升级前的程序和完整数据备份。

## v0.4.4 交付记录

| 阶段 | 已交付 | 后续回归要点 |
| --- | --- | --- |
| 画布与搜索 | 画布改名、当前画布卡片与 Markdown 全文搜索、保留网址自定义标题及界面调整 | 用旧画布数据重启，核对画布名称、原 Agent 配置、搜索定位和网址标题刷新 |
| 画布整理 | 分区内排列、局部重排、整板紧凑或宽松布局、分区锁定及编组 | 核对预览取消、应用后一步撤销、锁定分区保持坐标和屏外组成员随组移动 |
| 文件管理 | 原格式导入，Markdown 正文编辑，PDF 首页和电子书封面预览。后续统一改为直接打开托管文件 | 在数据副本上核对迁移和重启、原始字节、改名、外部编辑、定位及缺失文件卡片清理 |
| 跨画布操作 | 复制、移动和撤销。移除源卡片前验证目标提交，撤销时检查目标有无后续编辑 | 用 PDF 和 Markdown 验证中断重试、撤销、冲突保留和重启后的独立读取 |

- [v0.4.0](RELEASE_v0.4.0.md) 统一文件卡片的托管、打开、定位、改名与删除。[v0.4.1](RELEASE_v0.4.1.md) 修复图片操作栏和缺失文件清理。
- [v0.4.2](RELEASE_v0.4.2.md) 把旧便签和 Agent 导入的 Markdown 统一到 `files/`。[v0.4.3](RELEASE_v0.4.3.md) 在提交成功后移走 Inbox 原件，并保留导入失败的来源。
- [v0.4.4](RELEASE_v0.4.4.md) 优化接近 2,000 张卡片时的打开、预览和缩放。重复测量使用同一份隔离数据，分别记录分散布局和 110 张预览同屏。
- 变更存储、文件生命周期或 Agent 导入时，使用升级前的完整数据副本回归。四阶段的规划与原验收步骤见 [开发细则](<./AtlasDesk 下一大版本开发细则.md>)。

## M0 工程脚手架与护栏

**完成定义 DoD**

- 建立 `shared`、`server`、`frontend` 三包 workspace，固定 Node.js 24 与 pnpm 版本，提交锁文件和基础配置。
- 本机能启动占位页面与 Fastify `/api/v1/health`。开发使用同源代理，构建产物由 Fastify 提供。默认只监听 `127.0.0.1`。
- 设置 `.gitignore`、README、用户确认的开源许可证与 Windows/Linux CI。README 说明构建和本机启动方式。

**必须通过的测试**

- `pnpm lint`、`pnpm format:check`、`pnpm typecheck`、`pnpm build`。
- Vitest 验证共享包可被使用，Fastify `inject()` 验证 `/health` 和 Host 拒绝路径。Playwright 打开构建后的占位页。

**建议 Git Commit 节点** `chore: scaffold atlasdesk workspace`、`ci: add quality checks and smoke test`。

## M1 画布交互与可靠存储

**完成定义 DoD**

- 支持显式初始化、打开、目录锁、主文件替换、备份和故障报告。UI token 可以访问同源画布 API。
- 用包含真实 `.md` 的临时夹具演示文档节点占位、平移、缩放、视口剔除和拖动。拖动通过浏览器内部布局接口持久化，重启位置保持。M4 再开放 Zone 与 Agent 使用。
- 补齐 README 的数据目录、遗留锁和副本恢复步骤。在 Windows 本地 NTFS 实测覆盖、文件占用、重启和恢复。

**必须通过的测试**

- 坐标往返、指针锚定、可见性和 revision 校验单元测试。
- 并发写、第二进程、原子替换故障、损坏主文件、链接和路径防护、重启读取集成测试。
- Chromium 平移、缩放和拖拽后持久化冒烟。

**建议 Git Commit 节点** `feat: add versioned board storage`、`feat: add canvas viewport and node dragging`。

## M2 Markdown 便签闭环

**完成定义 DoD**

- 通过界面创建便签、双击编辑、即时预览、显式保存、放弃和删除。保存后数据目录中有可打开的真实 UTF-8 `.md` 文件。
- 输入中的草稿与已提交文件保持独立。另一个标签页先保存时，界面显示冲突并保留草稿。Markdown 纯文本摘要准备就绪。

**必须通过的测试**

- 摘要、预览安全规则及编辑器行为的单元与组件测试。
- 真文件读写、多文件失败注入与并发冲突集成测试。
- Chromium 创建、编辑、保存、刷新和读取，以及两个客户端冲突冒烟。

**建议 Git Commit 节点** `feat: persist markdown note versions`、`feat: add note editing and live preview`。

## M3 本地图片与网站卡片

**完成定义 DoD**

- PNG、JPEG、WebP 静态图片可通过拖放与剪贴板导入。资源落盘后，重启仍可显示。
- 粘贴链接即时出现本地域名徽章。启用预览时可获取并保留有效标题和本地图标。禁用或网络失败时，继续显示徽章及已有元数据。出站防护是开启预览的验收门槛。未达到门槛时保持功能关闭，并将联网元数据验收记为待完成。
- 在 Windows 手验系统剪贴板和断开外网后的三类节点使用。

**必须通过的测试**

- URL 地址策略、图片类型与限制、重定向、地址固定、超时及分段响应上限的单元或集成测试。无网络状态下的预览降级与重启读取测试。
- Chromium 图片导入与链接降级冒烟。用受控连接器完成标题、图标与缓存的成功路径。在显式开启预览后，选用普通公开网站手验一次，记录因站点图标格式导致的可接受降级。

**建议 Git Commit 节点** `feat: import and serve local images`、`feat: add offline link cards and optional previews`。

## M4 Agent 整理联调与 MVP 验收

**完成定义 DoD**

- Agent 经本机 MCP 读取快照、批量导入网址和授权文件并提交整理。一次整理可创建或更新 Zone、移动节点并修改分组，前端显示最新布局并平滑过渡。删除 Zone 按最终引用规则生效。
- 提供 README 的 MCP 客户端配置、导入、整理与冲突处理示例。自动验证独立 MCP 客户端通过 `stdio` 完成闭环。
- 在 Windows 用构建产物和断网环境走一遍 M1–M4 主流程，记录未覆盖项。用含 500 个混合节点、常用缩放下约 80 个可见节点的固定夹具，在记录了硬件、浏览器和刷新率的环境采样拖拽和缩放。以 60 Hz 环境下 5 秒操作的帧间隔 P95 ≤ 25 ms 作为参考目标，达不到时先排查可见性与主线程耗时，并记录结果。

**必须通过的测试**

- Snapshot 同版本一致性、Zone 引用规则、Batch 原子性、越权和并发冲突测试。
- Chromium 中由独立 MCP 客户端导入并提交整理，验证画布自动更新、减少动效偏好、刷新与重启后布局一致，文件可下载。
- `pnpm check`、`pnpm build`、`pnpm test:e2e` 全量通过。

**建议 Git Commit 节点** `feat: expose agent snapshot and batch arrange`、`feat: animate remote layout changes`、`docs: document mvp and agent workflows`。

## v0.1.0 验收记录

以下记录对应 v0.1.0 当时的 Agent HTTP 实现。当前可用的 Agent 接入方式见 [README 的 MCP 配置](../README.md#连接-mcp-agent)。

| 里程碑 | 逐项检查与验收依据 |
| --- | --- |
| M0 工程护栏 | 三包 workspace、固定 Node.js／pnpm、冻结锁文件安装与构建。Windows 上检查开发同源代理、生产静态入口、`/health` 和 Host 校验。MIT 许可证及 Windows／Linux CI 配置已纳入仓库。 |
| M1 画布与存储 | Chromium 验证平移、锚定缩放、剔除和节点拖拽。Windows NTFS 验证目录锁、文件占用、并发提交、主文件替换失败、重启和备份副本恢复。本轮新增工作区与静态目录的路径校验，以及目录链接和未创建路径的回归用例。 |
| M2 Markdown | Chromium 验证创建、双击编辑、即时预览、放弃、保存、删除和双窗口冲突。集成测试核对 UTF-8 文件、原子替换失败和版本恢复。摘要测试覆盖 Markdown 语法、空白、中文和 Unicode 截断。 |
| M3 图片与链接 | 验证静态 PNG／JPEG／WebP 解码、格式及资源限制、图像导入、Windows 系统剪贴板和重启回显。验证禁用预览和模拟 DNS 故障时的离线徽章、已保存元数据，以及 DNS 地址检查、重定向、超时和响应大小。联网实测成功获取标题与 PNG Favicon。[RFC Editor](https://www.rfc-editor.org/) |
| M4 Agent 与离线闭环 | 独立 HTTP 客户端读取快照、提交 Zone 和布局、收到冲突响应并在重启后复验。Chromium 验证自动同步、平滑过渡和减少动效。单目录离线用例从空画布开始，走完便签、图片、链接、Agent 整理和重启。500 个混合节点的 5 秒采样及参考目标见 [README](../README.md#画布性能采样)。 |

Windows 10（19045）／NTFS 的干净 worktree 使用 Node.js 24.20.0、pnpm 11.25.0 和 Chrome 158.0.8127.37。冻结锁文件安装、`pnpm check` 和 `pnpm build` 通过。105 项 Vitest 测试、14 项浏览器回归（含原生 Windows 剪贴板）和单独运行的性能采样全部通过。500 节点采样时 81 个节点可见，5 秒帧间隔 P95 为 16.8 ms，参考目标为 25 ms。

离线用例隔离测试浏览器的外网请求和服务进程的出站 DNS／TCP，保留 Windows 本机回环。GitHub Actions 托管运行仍待工作流首次触发。
