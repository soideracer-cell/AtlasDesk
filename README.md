# AtlasDesk

AtlasDesk 是一个本地优先、面向 AI Agent 的无限画布项目。它支持画布平移缩放、Markdown 便签、本地图片和离线链接卡片。Agent 可通过本机 MCP 批量导入便签、图片、网页和附件，再按内容分组整理。

[v0.1.0 发布说明](docs/RELEASE_v0.1.0.md) · [M0–M4 验收记录](docs/MILESTONES.md#v010-验收记录)

## Windows 便携版

将 Windows x64 便携 ZIP 完整解压到可写目录，双击其中的 `AtlasDesk.exe`。程序会在默认浏览器中直接登录画布。内置 Node.js 和生产依赖。使用画布时请保留启动窗口，退出可点窗口右上角的 X 或按 `Ctrl+C`。启动失败时会显示诊断提示，常见失败的摘要也会写入数据根目录的 `startup.log`。

带 `portable.flag` 的应用首次启动时，会在应用目录旁创建 `AtlasDesk-Data/`。`Board/` 存放画布及附件，`Inbox/` 用于待导入文件。换电脑时，退出 AtlasDesk，再将应用目录和 `AtlasDesk-Data/` 一起复制。若使用 Agent，在新电脑打开画布后点击「连接 Agent」，获取当前路径的 MCP 配置。标准 Windows 包使用 `%LOCALAPPDATA%\AtlasDesk\Board` 和 `%LOCALAPPDATA%\AtlasDesk\Inbox`。

维护者可在 Windows x64 上用 Node.js 24、pnpm 和 PowerShell 7 运行 `pwsh -File scripts/package-windows.ps1 -Portable` 重新生成便携应用 ZIP 和 SHA-256 校验文件。省略 `-Portable` 可生成标准包。构建时获取随包分发的 Node.js 许可证，打包后的程序可离线启动。

## 多画布

- 从顶部的「新建画布」创建主题画布，在「画布」下拉框切换。每张画布各有 2,000 个卡片名额，分区中的卡片也计入所在画布。浏览器会记住上次选择的画布。
- 升级后，已有的 `Board/board.json`、便签和附件仍是「默认画布」。新画布的清单和文件位于 `Board/boards/`，各画布共享同一 `Inbox/` 收件目录。退出 AtlasDesk 后，复制应用目录与同级的整个 `AtlasDesk-Data/` 即可迁移全部画布。
- 「连接 Agent」复制的是当前画布的 MCP 配置，Agent 会一直操作该配置指定的画布。程序重启后，如需连接附加画布，先在应用里打开对应画布以启动它的 MCP 服务。

## 本地启动

需要 Node.js 24 和 `package.json` 固定的 pnpm 11.25.0。首次安装依赖需要联网。

```powershell
pnpm install --frozen-lockfile
pnpm build
$atlasDemo = Join-Path $env:TEMP ('atlasdesk-demo-' + [guid]::NewGuid())
Copy-Item -LiteralPath 'tests/fixtures/m1-board' -Destination $atlasDemo -Recurse
pnpm start --data-dir $atlasDemo
```

打开 [构建后的页面](http://127.0.0.1:47321)，在页面输入终端显示的 `UI token`。拖动空白区域平移，滚轮围绕指针缩放，拖动节点并松开鼠标保存。凭据只保存在当前页面内存里，刷新或重启后重新输入。用 `Ctrl+C` 停止服务，重启时对同一个 `$atlasDemo` 再执行 `pnpm start --data-dir $atlasDemo`。如果默认端口已被占用，可附加 `--port 47322` 并访问相应端口。

如果要创建自己的空画布，指定本地空目录，首次启动加 `--init`。之后启动省略 `--init`。

```powershell
$atlasData = Join-Path $env:LOCALAPPDATA 'AtlasDesk\Board'
pnpm start --data-dir $atlasData --init
```

开发时先停止构建服务，再设置 `$env:ATLASDESK_DATA_DIR = $atlasDemo` 并运行 `pnpm dev`。访问 [开发页面](http://127.0.0.1:5173)。Vite 将同源 `/api` 请求代理到 `127.0.0.1:47321`。前端支持热更新。修改服务端后用 `Ctrl+C` 退出再启动，让正在进行的提交结束并释放目录锁。

## Markdown 便签

- 编辑窗口提供分栏、仅编辑和仅预览。可在窗口内选择便签质感和阅读皮肤。便签质感随画布保存，阅读皮肤是浏览器里的偏好。浅色和深色预览使用随包分发的 [MIT Markdown CSS](https://github.com/sindresorhus/github-markdown-css)。
- v0.1.6 可以直接打开 v0.1.5 画布。保存非默认便签质感后，画布会包含 `appearance` 字段。若需用 v0.1.5 打开同一画布，请先把这些便签改回素纸，或使用升级前的画布副本。
- 点击「新建分区」，在画布上拖框，确认名称后纳入框中的未分区卡片。选中分区后可拖边或角调整大小，拖标题栏移动整个分区。「删除分区」会解除归属，卡片留在原位。卡片拖动时，目标分区和进出提示会同步显示，松手后按卡片中心决定归属。

- 从资源管理器拖入 UTF-8 `.md` 或 `.markdown` 文件，会把内容复制到画布的 `notes/` 目录并创建可编辑便签。卡片会显示原文件名。修改便签会保存到画布副本。
- 点击卡片上的「导出 MD」会将当前已保存的内容写到画布数据目录的 `exports/`。同名时会自动加编号。Windows 便携版的默认位置是 `AtlasDesk-Data/Board/exports/`。

- 点击「新建便签」，输入后可查看实时预览。点「保存便签」才会提交。双击画布上的便签可重新编辑，也可用便签上的「编辑」按钮进入。
- 如果另一个窗口先保存，AtlasDesk 会保留草稿。可选择「查看最新原文」后确认再次保存，也可复制草稿或放弃编辑。
- 每次内容变化都会生成新的 UTF-8 `.md`，单份上限为 128 KiB。删除便签只移除画布引用，旧版原文仍留在 `notes/`，可供备份恢复使用。

## 图片与链接卡片

- 图片卡片显示文件名，可删除或导出。导出会将画布中保存的图片副本写到同一个 `exports/` 目录。
- 点「网格对齐」可让手动放置和拖拽按 32 个画布单位吸附。缩远时，网页卡片仍显示缓存的图标或站点首字母。

- 点一下画布后按 `Ctrl+V` 粘贴系统剪贴板里的图片，或把文件拖放到画布。每次操作导入一张静态 PNG、JPEG 或 WebP，输入上限为 10 MiB 和 1,600 万像素。AtlasDesk 解码并重编码后写入 `assets/`，图片随画布重新打开。
- 粘贴一个 HTTP(S) 网址即可创建可点击、可离线保存的网址卡片。点击卡片标题会在浏览器打开原网页。
- 粘贴网址和通过 Agent 添加都会立即建卡，并在后台获取公开的标题、简介和图标。没有可用图标时显示站点首字母。点击「补全图标」可为当前画布仍缺图标的卡片排队重试。断网时可使用链接及已保存的预览。
- Windows 版预览自动使用 Windows 为该网址选出的 HTTP(S) 代理。经代理预览时，站点域名通过代理交给 Google Public DNS 的 HTTPS 解析接口，画布文件和网页路径不发送给解析器。
- 网页和文件附件卡片可通过「删除」从画布移除。文件卡片上的「在资源管理器中显示」会选中画布储存的本机副本。删除卡片会保留附件数据，以便恢复画布备份。

## 连接 MCP Agent

AtlasDesk 通过本机 MCP `stdio` 接入 Agent。打开「连接 Agent」，默认可复制通用指令、JSON 配置或单独复制可执行文件和参数，也可以选择 Codex、Claude Desktop 或 VS Code 查看各自的配置方式。把配置加入客户端的本机 MCP 设置，按客户端提示确认信任，然后用 `snapshot` 验证。保持 AtlasDesk 运行。如果客户端需要重新载入 MCP，按提示重启客户端或开启新会话。[Codex MCP 文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

如果 Agent 无法替你注册，可从同一个窗口切到「MCP 配置」并复制 JSON，按客户端要求添加一个本机 `stdio` 服务器。连接指令和 JSON 均省略运行凭据。

把需要批量导入的文件放进专用目录，用 `--import-root` 授权 AtlasDesk 列出并复制该目录中的文件。只整理画布或导入网页时可以省略该参数。连接窗口会显示文件导入是否启用。

```powershell
$atlasData = Join-Path $env:LOCALAPPDATA 'AtlasDesk\Board'
$atlasInbox = Join-Path $env:LOCALAPPDATA 'AtlasDesk\Inbox'
New-Item -ItemType Directory -Path $atlasInbox -Force | Out-Null
pnpm start --data-dir $atlasData --import-root $atlasInbox
```

全新画布首次启动需加 `--init`。以下是使用 `mcpServers` 格式的客户端配置示例。设置实际的项目绝对路径和与启动命令一致的画布目录。如果客户端找不到 `node`，可填写 `node.exe` 的绝对路径。

```json
{
  "mcpServers": {
    "atlasdesk": {
      "command": "node",
      "args": [
        "C:\\Projects\\AtlasDesk\\server\\dist\\mcp\\main.js",
        "--data-dir",
        "C:\\Users\\you\\AppData\\Local\\AtlasDesk\\Board"
      ]
    }
  }
}
```

连接后，可以给 Agent 以下指令。

> 导入 AtlasDesk 收件目录里的 Markdown 和图片。读便签原文、查看图片预览，按主题创建 Zone，把相关资料摆在一起。

| MCP 工具            | 用法                                                                                                                                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_import_files` | 传 `{}` 列出收件目录，传 `{ "directory": "子目录" }` 查看下一级。收到 `nextAfter` 时用 `after` 取下一页。返回相对路径与文件字节数。                                                                   |
| `snapshot`          | 传 `{}` 获取 `board.revision`、节点、Zone 和 Markdown 摘要。已导入附件提供文件名和大小供整理。                                                                                                        |
| `import_items`      | 传 `expectedRevision` 和 `items`。网址项为 `{ "kind": "link", "url": "https://example.org/" }`，可附 `title`。文件项为 `{ "kind": "file", "path": "子目录/示例.pdf" }`。返回新 revision 和新节点 ID。 |
| `read_markdown`     | 传 `{ "nodeId": "便签的 UUID" }`，读取保存后的 UTF-8 原文、文件名和内容版本。                                                                                                                         |
| `read_image`        | 传 `{ "nodeId": "图片节点的 UUID" }`，以 MCP 图像结果返回最大 768×768 的 JPEG 预览和原文件名，适合按画面内容分类。                                                                                    |
| `batch_arrange`     | 用 `expectedRevision`、`zoneOps` 和 `moves` 提交。Zone 用 UUIDv4。坐标为绝对 World 坐标。省略 `zoneId` 可保留分组，传 `null` 可移出。                                                                 |

UTF-8 `.md` 和 `.markdown` 会成为可编辑便签。静态 PNG、JPEG 和 WebP 会成为可预览图片，其他类型成为普通附件。都保留原文件名，收件目录原件保持原位。每批最多 200 项，文件总量最多 100 MiB，Markdown 单个最多 128 KiB，图片最多 10 MiB，附件最多 25 MiB。MCP 的内容读取限定在画布节点。信任当前桌面账户下配置的 MCP 客户端，并使用仅供该账户访问的画布数据目录。

URL 导入可离线完成。成功获取的网页标题、简介和图标保存在画布数据目录，重新打开画布或重启直接读回。需要更新时可点「刷新预览」。后台保存预览时可能提高画布 revision。

导入和整理各自整批提交。遇到 `REVISION_CONFLICT`，先调用 `snapshot` 读最新状态再重新规划。若提交超时，也先查看快照，确认这一批是否已添加，以免重复。页面打开时会自动同步，已存在节点换位时平滑移动。重启 AtlasDesk 后，在客户端重新连接 MCP，即可读取保存后的画布。

## 本地数据与恢复

- 一个数据目录对应一个画布和一个服务进程。使用工作区及前端静态目录外的本地磁盘目录，如 `%LOCALAPPDATA%\AtlasDesk\Board`。启动时会检查目录链接解析后的真实位置。若曾将数据放在工作区内，停服后复制整个数据目录到外部位置，再更新 `--data-dir`。运行期间请通过 AtlasDesk 写入，同步盘、网络盘和直接修改运行中的数据目录不在支持范围内。
- `board.json` 保存当前布局，`board.json.bak` 保存替换前的已提交清单，`notes/` 和 `assets/` 保存引用的内容。备份时先正常关闭服务，复制完整的数据目录。Windows 上会刷新文件内容并替换文件，Node.js 无法以同样的方式刷新目录元数据，断电后的持久性仍依赖文件系统。
- 异常退出后，同一台电脑上确认已经结束的进程锁会自动归档到 `.atlasdesk-recovered-*`，画布原文件仍在原处。若检测到符合条件的 v0.1.5 旧锁，Windows 启动器会询问是否恢复。若进程还存在、来自其他电脑，或锁信息不足，先确认所有副本上的 AtlasDesk 都已退出，再按诊断手动改名保留 `.atlasdesk.lock` 或在受控条件下针对旧锁使用 `--recover-legacy-lock`。PID 可能被复用，单凭 PID 数字无法判定进程身份。
- 如果 `board.json` 损坏，先停服并保留原目录。把完整数据复制到新目录，确保副本内没有运行锁，再将副本中的 `board.json.bak` 复制为 `board.json`。使用 `--data-dir` 指向副本启动，AtlasDesk 会校验清单和引用文件。备份不可用时启动会失败，原始文件仍可用于排查。

## 验证

```sh
pnpm check
pnpm build
pnpm exec playwright install chromium
pnpm test:e2e
```

`pnpm check` 依次运行静态检查、格式校验、类型检查和 Vitest。可用 `pnpm test:unit` 或 `pnpm test:integration` 单独执行某组测试。Playwright 用临时目录和独立端口启动构建后的 AtlasDesk，验证浏览器交互与进程重启。本机有 Google Chrome 时，PowerShell 可设置 `$env:ATLASDESK_E2E_CHANNEL = 'chrome'` 复用已安装的浏览器。

在交互式 Windows 桌面上可单独运行真实系统剪贴板测试。测试会暂存原剪贴板并在结束时恢复。

```powershell
$env:ATLASDESK_E2E_CHANNEL = 'chrome'
$env:ATLASDESK_SYSTEM_CLIPBOARD = '1'
pnpm test:e2e windows-clipboard.spec.ts
```

将 `ATLASDESK_SYSTEM_CLIPBOARD` 设为 `1` 后运行 `pnpm test:e2e`，也可在全套 Windows 回归中启用这一项。套件包含单目录离线闭环，保留本机回环，阻断浏览器外网请求和测试服务的出站 DNS／TCP。

CI 在 Windows 和 Linux 上执行质量检查与构建，在 Linux 上执行 Chromium 冒烟测试。

### 画布性能采样

以下命令对 500 个混合节点进行 5 秒拖拽与缩放采样。它会输出浏览器版本、CPU、可见节点数和帧间隔。

```powershell
$env:ATLASDESK_E2E_CHANNEL = 'chrome'
$env:ATLASDESK_PERF = '1'
pnpm test:e2e canvas-performance.spec.ts
```

Windows 实测环境为 Intel Core i5-8400、Chrome 158.0.8127.37 无头模式，帧间隔中位数约 16.7 ms，对应约 60 Hz。42% 缩放时有 81 个可见节点，5 秒采集 301 帧间隔，P95 为 16.8 ms，达到 25 ms 的参考目标。

## Agent 接手开发

继续开发从 `main` 开始。需要复现已发布的便携版时，检出对应标签，例如 `v0.2.1`。如果要让 Agent 整理画布，请按 [连接 MCP Agent](#连接-mcp-agent) 操作。

建议按以下顺序阅读，再打开任务相关的代码和测试。

1. 本 README 的[本地启动](#本地启动)、[本地数据与恢复](#本地数据与恢复)和[验证](#验证)，了解怎么启动、隔离数据和运行检查。
2. [技术规范](docs/TECH_SPEC.md)和[架构审阅](docs/ARCHITECTURE_REVIEW.md)，了解画布目录、每张画布的提交规则、MCP 边界和网页抓取约束。
3. [共享画布契约](shared/src/board.ts)、[共享接口定义](shared/src/index.ts)及[代码与测试规范](docs/CODE_AND_TEST_STANDARDS.md)。用源码和现有测试核对数据字段和边界行为。

| 维护主题             | 实现入口                                                                                                                                                           | 优先运行的回归                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 多画布、保存与恢复   | [`board-library.ts`](server/src/storage/board-library.ts)、[`board-store.ts`](server/src/storage/board-store.ts)、[`App.tsx`](frontend/src/App.tsx)                | [`boards.spec.ts`](tests/e2e/boards.spec.ts)、[`board-store.test.ts`](server/test/board-store.test.ts)                     |
| 分区与拖拽           | [`Canvas.tsx`](frontend/src/canvas/Canvas.tsx)、[`zone-geometry.ts`](frontend/src/canvas/zone-geometry.ts)、[`arrangement.ts`](frontend/src/canvas/arrangement.ts) | [`canvas.spec.ts`](tests/e2e/canvas.spec.ts)、[`board.test.ts`](shared/src/board.test.ts)                                  |
| 网站图标与预览       | [`link-preview.ts`](server/src/media/link-preview.ts)、[`preview-queue.ts`](server/src/media/preview-queue.ts)                                                     | [`link-preview.unit.test.ts`](server/test/link-preview.unit.test.ts)、[`media-api.test.ts`](server/test/media-api.test.ts) |
| MCP 连接、导入与整理 | [`server/src/mcp/`](server/src/mcp/)                                                                                                                               | [`mcp.test.ts`](server/test/mcp.test.ts)、[`agent-content.spec.ts`](tests/e2e/agent-content.spec.ts)                       |

用临时数据目录或仓库的测试夹具验证，个人的 `AtlasDesk-Data/`、`Inbox/` 和 Agent 配置无需复制到工作区。先运行相关回归，提交前按变更范围执行[验证](#验证)中的检查。

## 工程文档

- [架构审阅与风险清单](docs/ARCHITECTURE_REVIEW.md)
- [技术规范](docs/TECH_SPEC.md)
- [代码规范与测试策略](docs/CODE_AND_TEST_STANDARDS.md)
- [M0–M4 开发里程碑与验收记录](docs/MILESTONES.md)

## 许可证

AtlasDesk 采用 [MIT 许可证](LICENSE)。
