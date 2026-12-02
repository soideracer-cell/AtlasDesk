# AtlasDesk

AtlasDesk 是一个本地优先、面向 AI Agent 的无限画布项目。MVP 支持画布平移缩放、Markdown 便签、本地图片、离线链接卡片，以及 Agent 批量分组和重排。

[v0.1.0 发布说明](docs/RELEASE_v0.1.0.md) · [M0–M4 验收记录](docs/MILESTONES.md#v010-验收记录)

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

- 点击「新建便签」，输入后可查看实时预览。点「保存便签」才会提交。双击画布上的便签可重新编辑，也可用便签上的「编辑」按钮进入。
- 如果另一个窗口先保存，AtlasDesk 会保留草稿。可选择「查看最新原文」后确认再次保存，也可复制草稿或放弃编辑。
- 每次内容变化都会生成新的 UTF-8 `.md`，单份上限为 128 KiB。删除便签只移除画布引用，旧版原文仍留在 `notes/`，可供备份恢复使用。

## 图片与链接卡片

- 点一下画布后按 `Ctrl+V` 粘贴系统剪贴板里的图片，或把文件拖放到画布。每次操作导入一张静态 PNG、JPEG 或 WebP，输入上限为 10 MiB 和 1,600 万像素。AtlasDesk 解码并重编码后写入 `assets/`，图片随画布重新打开。
- 粘贴一个 HTTP(S) 网址即可创建域名徽章。徽章可以离线创建、移动和保存。点击链接会在浏览器打开原网页。
- 网页标题和图标抓取默认关闭。使用 `pnpm start --data-dir $atlasDemo --enable-link-preview` 可在当前服务进程开启，之后粘贴网址会尝试抓取，也可点击卡片上的「刷新预览」。访问地址会发给目标网站。抓取只连接通过公共地址校验的目标，并在短超时后保留已有预览和链接。支持网站提供的静态 PNG、JPEG 或 WebP 图标。

## Agent API

保持 AtlasDesk 和浏览器画布运行，在另一个 PowerShell 7 窗口执行以下示例。使用启动终端显示的 `Agent token`，它可调用 `GET /api/v1/snapshot` 和 `POST /api/v1/batch-arrange`。Markdown 原文、图片和普通编辑接口需要 `UI token`。两个凭据每次重启都会重新生成。

```powershell
$atlasApi = 'http://127.0.0.1:47321/api/v1'
$atlasAgentHeaders = @{ Authorization = 'Bearer ' + (Read-Host 'Agent token' -MaskInput) }
$atlasSnapshot = Invoke-RestMethod "$atlasApi/snapshot" -Headers $atlasAgentHeaders
$atlasSnapshot.markdownSummaries | Format-Table nodeId, text

$atlasNode = $atlasSnapshot.board.nodes | Select-Object -First 1
if (-not $atlasNode) { throw '请先在画布上创建一个节点。' }
$atlasZoneId = [guid]::NewGuid().ToString()
$atlasBatch = @{
  expectedRevision = $atlasSnapshot.board.revision
  zoneOps = @(@{
    op = 'upsert'
    zone = @{ id = $atlasZoneId; title = '本周待办'; x = 480; y = 130; width = 530; height = 350 }
  })
  moves = @(@{ nodeId = $atlasNode.id; x = 520; y = 180; zoneId = $atlasZoneId })
} | ConvertTo-Json -Depth 6 -Compress

$atlasResult = Invoke-RestMethod "$atlasApi/batch-arrange" -Method Post `
  -Headers $atlasAgentHeaders -ContentType 'application/json; charset=utf-8' -Body $atlasBatch `
  -SkipHttpErrorCheck -StatusCodeVariable atlasStatus
if ($atlasStatus -eq 409) {
  $atlasLatest = Invoke-RestMethod "$atlasApi/snapshot" -Headers $atlasAgentHeaders
  $atlasLatest.board.nodes | Select-Object id, x, y, zoneId | Format-Table
  Write-Output "画布已更新至 revision $($atlasLatest.board.revision)，请重新计算布局后提交。"
} elseif ($atlasStatus -eq 200) {
  $atlasResult
} else {
  throw ($atlasResult.error | ConvertTo-Json -Compress)
}
```

批次使用绝对 World 坐标。`upsert` 接收完整 Zone，可一次创建多个 Zone 并移动节点。省略移动指令的 `zoneId` 时保留分组，传 `null` 可移出分组。删除含成员的 Zone 时，将 `{ "op": "delete", "zoneId": "..." }` 和成员的转组或移出指令放进同一批次。成功后前台画布自动更新。启用系统的减少动态效果选项时，节点直接归位。

如果要复验持久化，重启后使用新 `Agent token` 再获取 Snapshot，核对 `board.revision`、`board.zones` 和目标节点的坐标与 `zoneId`。请求超时或断开时，先读 Snapshot 确认提交结果。

## 本地数据与恢复

- 一个数据目录对应一个画布和一个服务进程。使用工作区及前端静态目录外的本地磁盘目录，如 `%LOCALAPPDATA%\AtlasDesk\Board`。启动时会检查目录链接解析后的真实位置。若曾将数据放在工作区内，停服后复制整个数据目录到外部位置，再更新 `--data-dir`。运行期间请通过 AtlasDesk 写入，同步盘、网络盘和直接修改运行中的数据目录不在支持范围内。
- `board.json` 保存当前布局，`board.json.bak` 保存替换前的已提交清单，`notes/` 和 `assets/` 保存引用的内容。备份时先正常关闭服务，复制完整的数据目录。Windows 上会刷新文件内容并替换文件，Node.js 无法以同样的方式刷新目录元数据，断电后的持久性仍依赖文件系统。
- 如果非正常退出后提示目录已锁定，读取 `.atlasdesk.lock/owner.json` 中的 PID 和启动时间，确认占用目录的 AtlasDesk 进程已经退出。PID 可被操作系统复用，仅看 PID 数字不足以判断。确认后，把数据目录里的 `.atlasdesk.lock` 改名保留，再正常启动。同一数据目录中的另一个 AtlasDesk 进程仍在运行时，不要移走锁。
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

## 工程文档

- [架构审阅与风险清单](docs/ARCHITECTURE_REVIEW.md)
- [技术规范](docs/TECH_SPEC.md)
- [代码规范与测试策略](docs/CODE_AND_TEST_STANDARDS.md)
- [开发里程碑](docs/MILESTONES.md)

## 许可证

AtlasDesk 采用 [MIT 许可证](LICENSE)。
