# AtlasDesk

**[v1.0.1 Windows x64 便携版](https://github.com/soideracer-cell/AtlasDesk/releases/tag/v1.0.1)** · [更新说明](docs/RELEASE_v1.0.1.md) · [v1.0 功能、升级与回退说明](docs/RELEASE_v1.0.0.md)

AtlasDesk 是一个本地优先、面向 AI Agent 的无限画布项目。它支持画布平移缩放、Markdown 便签、本地图片和离线链接卡片。Agent 可通过本机 MCP 批量导入便签、图片、网页和附件，再按内容分组整理。

[v0.5.0 数据保护与 Agent 授权](docs/RELEASE_v0.5.0.md) · [v0.4.6 Agent 整理与消耗诊断](docs/RELEASE_v0.4.6.md) · [v0.4.5-mcp.2 MCP 轻量读取](docs/MILESTONES.md#v045-mcp2-交付记录) · [v0.4.4 大画布性能更新](docs/RELEASE_v0.4.4.md) · [v0.4.3 更新与 Inbox 导入](docs/RELEASE_v0.4.3.md) · [v0.4.2 更新与便签迁移](docs/RELEASE_v0.4.2.md) · [v0.4.1 修复与升级说明](docs/RELEASE_v0.4.1.md) · [v0.4.0 更新与升级指南](docs/RELEASE_v0.4.0.md) · [v0.3.0 本地试用说明](docs/RELEASE_v0.3.0.md) · [M0–M4 验收记录](docs/MILESTONES.md#v010-验收记录)

## Windows 便携版

[下载最新 Windows 便携包](https://github.com/soideracer-cell/AtlasDesk/releases/latest)

将 Windows x64 便携 ZIP 完整解压到可写目录，双击 `AtlasDesk.exe`。有可用的 WebView2 Evergreen 时直接打开独立窗口，不弹出控制台；关闭窗口会关闭这次启动的本机服务。若出现桌面启动提示，选「是」可用系统默认浏览器打开同一画布，也可从终端运行 `./AtlasDesk.exe --browser`。关闭浏览器标签页不会停止服务；请在本次打开的 AtlasDesk 控制台按 Ctrl+C 停止服务。内置 Node.js 和生产依赖，不包含 Chromium 运行时。

如果诊断显示 `WebView2 环境 / 0x80070002` 且提示找不到运行时，Windows 即使显示已安装，也可能缺失运行时文件。请通过[微软官方 WebView2 下载页](https://developer.microsoft.com/microsoft-edge/webview2/#download)安装或修复 x64 Evergreen Runtime，也可暂用浏览器模式。若提示配置目录或宿主组件出错，请检查完整解压和当前用户的写入权限；报错阶段和错误码可用于排查，无需提供白板资料。

带 `portable.flag` 的应用首次启动时，会在应用目录旁创建 `AtlasDesk-Data/`。`Board/` 存放画布及附件，`Inbox/` 用于待导入文件。换电脑时，退出 AtlasDesk，再将应用目录和 `AtlasDesk-Data/` 一起复制。若使用 Agent，在新电脑打开画布后点击「连接 Agent」，获取当前路径的 MCP 配置。标准 Windows 包使用 `%LOCALAPPDATA%\AtlasDesk\Board` 和 `%LOCALAPPDATA%\AtlasDesk\Inbox`。

维护者可在 Windows x64 上用 Node.js 24、pnpm 和 PowerShell 7 运行 `pwsh -File scripts/package-windows.ps1 -Portable` 重新生成便携应用 ZIP 和 SHA-256 校验文件。省略 `-Portable` 可生成标准包。构建从已提交的 Git 源码归档开始，不读取工作区旧 `dist/` 或未跟踪文件。可用 `-OfflineDependencies` 复用现有 pnpm 缓存、用 `-OutputDirectory` 选择独立输出目录。构建会获取随包分发的 Node.js 许可证；包内 Node 和生产依赖已自带，程序本身可离线启动。

打包脚本在公开输出前逐项核对实际 ZIP 的 CRC、哈希和必需文件，并扫描无扩展名和二进制成员中的构建机路径。可用 `pwsh -File scripts/windows/verify-archive.ps1 -Archive <ZIP> -Portable` 复核，`scripts/windows/test-package-privacy.ps1` 跑合成回归。从包内 `BUILD-INFO.json` 核对源码提交；应用版本显示在「画布菜单」。候选包并不代表正式发布。

离线准备好相同的 Microsoft.Web.WebView2 1.0.3537.50 NuGet 包后，可用 `-WebViewSdkPackage <路径>` 指定 SDK；构建会校验 SHA-256。目标电脑优先使用正常安装的 Evergreen。调试时可在当前进程设 `ATLASDESK_WEBVIEW_RUNTIME` 指向微软 Fixed Version 的解压目录；没有 Evergreen 时，也可在 EXE 旁放独立的 `WebView2Runtime/`（其内直接是 `msedgewebview2.exe`）。两种方法都不会修改系统 WebView2，普通便携包不携带固定版。需要网页截图时，可用「选择网页截图」导入本地截图。

## 托管文件

从资源管理器拖入画布会将原件移入便携数据目录。按浏览器提示授予移动权限。AtlasDesk 确认托管文件保存后才移走原件，失败时会提示原件状态。拖放移动依赖 Chromium 的本地文件访问支持。工具栏选择文件或粘贴时会建立托管副本，不移动来源。拖动已有网页卡片的标题或空白处会移动卡片，单击标题仍打开链接；从外部拖入网址仍可新建网页卡片。

文件卡片的「打开」「文件夹」「改名」和「删除」都针对同一份托管文件。编辑器直接保存这份文件。旧便签在画布打开时迁入 `files/`。其他旧文件卡片在首次使用托管文件操作时迁入。从画布界面导入 PDF 时不使用普通附件的 25 MiB 上限，首页缩略图按需读取。

可在便携版的 `AtlasDesk-Data/` 或标准包的 `%LOCALAPPDATA%\AtlasDesk\` 中创建 `external-tools.json`，按小写扩展名配置本机工具。命令行启动默认以 `--data-dir` 为设置根，也可传入 `--tools-root`。参数中的 `{file}` 代表托管文件的绝对路径。省略 `args` 或其中的 `{file}` 时，AtlasDesk 在末尾附加文件路径。

```json
{
  "docx": { "executable": "Tools/LibreOffice/program/swriter.exe", "args": ["{file}"] },
  "xlsx": { "executable": "C:/Program Files/Microsoft Office/root/Office16/EXCEL.EXE" }
}
```

## 多画布

- 从顶部的「新建画布」创建主题画布，在「画布」下拉框切换。每张画布各有 2,000 个卡片名额，分区中的卡片也计入所在画布。浏览器会记住上次选择的画布。
- 升级后，已有的 `Board/board.json`、便签和附件仍是「默认画布」。新画布的清单和文件位于 `Board/boards/`，各画布共享同一 `Inbox/` 收件目录。退出 AtlasDesk 后，复制应用目录与同级的整个 `AtlasDesk-Data/` 即可迁移全部画布。
- 「连接 Agent」复制的是当前画布的 MCP 配置，Agent 会一直操作该配置指定的画布。程序重启后，如需连接附加画布，先在应用里打开对应画布以启动它的 MCP 服务。
- 有其他画布时，按 Ctrl 点选卡片或框选多张后，可在选区工具栏点击「复制到画布」或「移动到画布」。从画布菜单打开也会带入当前选区。点分区标题可直接复制或移动全区卡片（包括筛选隐藏的成员）。默认「仅传输卡片」，保留源分区，可按区全选、取消或展开微调，每次最多 200 张。
- 从分区标题发起时，可改选「包含分区及其全部内容」。预览后在目标画布空白处新建同名分区，保留外观、说明、布局和原件。需要空画布时先用「新建画布」创建，再回到来源操作。每次一个非空、未锁定分区，最多 200 张。复制不带编组，移动前需先解除编组。便签引用沿用原画布和卡片 ID，移动后指向原成员的引用会失效，撤销恢复后可用。整区撤销要求目标画布自传输后未再修改。
- 从「画布菜单 → 复制到画布」选择一张或多张卡片，选定目标画布和分区后，先预览落位，再确认复制。目标画布保存独立的卡片与文件。旧版遗留了待回存的外部编辑时，可以明确选择复制画布已保存的版本。若未收到确认回执，可在复制窗口重试原操作。
- 从「画布菜单 → 移动到画布」可选择在源分区保留空位或收紧剩余卡片。AtlasDesk 会先验证目标保存成功，再提交源侧移除与收紧。如果目标已保存、源处理被中断，重新打开「移动到画布」可以重试原操作或保留为复制。两边的画布版本在等待期间有变化时，需先核对卡片。
- 在源或目标画布打开「画布菜单 → 撤销跨画布操作」，选择记录后确认。撤销复制仅移除该操作创建的副本。撤销移动先恢复源卡片、原位置和分区，再移除目标副本。目标副本已有后续编辑时会提示冲突并保留数据。较早的操作需要现存的画布记录或备份能核实原始状态，才可撤销。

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

## 浏览模式（v1.0.2 体验版）

工具栏箭头是 **编辑模式（V）**，默认保留原有的卡片、分区和编组拖动；手掌是 **浏览模式（H）**，从空白处、卡片（包括网页标题）、分区或编组按住左键拖动时只平移视野。滚轮缩放和中键平移都可用。按住空格临时平移，松开恢复原模式；拖动中松开空格，当前手势仍安全完成。手动模式在当前应用配置中记忆，跨画布、刷新和重启保留，不写入白板数据。

单击链接、打开文件、编辑便签、搜索、共享和主动导入继续可用。要圈选可主动开启「框选」，从空白处拉框，或用 Ctrl／Shift 选卡。新建分区的拖框、尺寸调整和方向键挪动需先切到编辑模式。浏览模式不改变 Agent 权限。

## 分区与编组

从「整理 → 分区编组」查看各组和成员数量、定位或新建编组。选中编组标题后也可点「管理编组」改名、勾选加入或取消勾选移出分区。每个分区只能属于一个组。少于两个成员时需确认解散，原分区和卡片保留。可从操作历史撤销或重做。

单击分区或编组标题可打开设置，查看卡片数量、类型和最近更新时间，点击「编辑图标和说明」可输入文字或选择 Emoji。切换分类后可用方向键预览、回车选取，点击「保存图标和说明」应用。清除图标后也需保存。折叠后，画布在原位置显示摘要，展开即可查看原来的卡片。折叠和持久锁定随画布保存，可从操作历史撤销或重做。

持久锁定保护分区的边界和成员，编组锁定覆盖组内各分区。移动、调整大小、增减成员和 Agent 排版均受锁定约束，区内卡片仍可编辑正文和标题。整板整理界面另有「锁定本次整理的分区」选项，适用于当前预览和提交。

双击标题或在设置中点击「聚焦」可将目标区域移到视口中央。勾选「隐藏其他区域」可临时隔离目标。点击「退出聚焦」或在画布中按 Esc 恢复进入前的平移和缩放。

## 网址去重与书签导入

粘贴、拖入或从「导入 → 添加网址」输入单个链接时，若当前画布已有相同网址，可以定位已有卡片、跳过或仍然添加。比对时统一主机名大小写和默认端口，保留路径、查询参数顺序和片段。原始输入和规范网址不同时，悬停在网页标题上可查看原始网址。保存原始网址会将旧画布升级到 schema 12，请先保留备份。

从「导入 → 导入 HTML 书签」选择本地 UTF-8 文件（最多 8 MiB、2,000 条，需有足够画布容量）。核对来源目录、标题、网址和重复项后，选择是否跳过重复网址。无效链接不导入，其他条目作为散卡保存。完成后点「逐项结果」查看每条是否已添加、跳过或失败。重复提示不会修改或删除已有卡片。

打开侧栏，在「按域名筛选」里查看各主机名的卡片数，子域名单列。可结合收藏、分区和标签筛选，点击「导出 HTML 书签」下载当前结果中的网页。导出按域名重新分组，保留标题和网址，不包含个人描述、访问记录、标签或原始目录结构。要迁移全部网页，请先清除筛选。重导时如需保留同址的不同标题，选择「仍然添加全部有效网址」。

在网页卡片点「标题」可编辑个人描述、查看网页摘要和时间。个人描述随画布保存，支持全文检索和撤销，刷新预览不会覆盖。拥有正文权限的 Agent 可以通过 `get` 或全文搜索读取。首次写入个人描述时画布升级到 schema 12。

收藏时间记录在侧栏点亮星标的时间，取消星标后清空。最近访问记录通过卡片标题左键或中键打开链接的时间，不代表目标站点加载成功。两项时间按画布保存在当前浏览器，不随 HTML 书签迁移。没有记录时显示「未知」。

## 收件箱与资料健康

在侧栏打开「收件箱与资料健康」。磁盘 Inbox 列出授权导入目录里的待导入文件，入板未分类列出既没有分区也没有标签的卡片。可按问题类型筛选、定位、忽略或恢复显示。补齐文件后点离线复查。扫描不会移动原件或自动清理资料。

离线报告还会检查重复链接、原件缺失、链接标题为空、长期未用、空分区和重叠。长期未用只统计当前浏览器记录过打开时间且已满 90 天的卡片。忽略记录也按画布保存在当前浏览器。

网址检查需要在面板里允许联网并主动启动，会访问链接指向的网站。可以取消或单项重试。需要登录、访问受限和超时会单列，只有 HTTP 404 和 410 判为明确失效。

## 网页留存

打开网页卡片的「标题」，展开「网页留存 · 正文与截图」。打开面板只读本地副本。点「联网保存正文」会请求该网址，提取静态 UTF-8 页面中的文章或主要文本。需要登录、依赖脚本渲染或超过 256 KiB 的页面可能无法保存。刷新失败时旧正文仍可用。

可以选择已有的 PNG、JPEG 或 WebP 截图，也可以在支持的浏览器里点「截取浏览器标签页」。在浏览器的共享窗口选中网页标签页，截取当前可见画面后立即停止共享。请核对来源和敏感信息，确认后再保存。图片上限为 10 MiB、1600 万像素。正文和截图可分别刷新、替换或移除。

副本保存在当前画布的 `page-copies/` 里，离线时从同一面板打开。移入回收站后随原卡恢复，彻底删除卡片时一并清除。跨画布复制只传链接，不带离线正文或截图；请保留源卡。只要选中带离线副本的链接，单卡、批量和整区移动都会被拒绝。如果目标已暂存，选择「保留为复制」。目标卡后来保存了离线副本，也会阻止撤销该传输，避免丢失访问入口。副本不会自动发送给 Agent。

## 卡片引用与关系

在便签的正文或源码里输入 `[[名称]]`，选择画布和目标卡片。同名卡片可按分区和 ID 区分，悬停可看完整 ID。可以填入「参考来源」等关系说明，默认为「引用」。保存便签后关系生效。要修改或移除关系，在源码里编辑或删除相应链接。

从侧栏打开「卡片关系」，可只看当前选区，或选择另一张画布查看双向引用。点卡片名可定位。勾选「显示本画布连线」能在画布上看到关系，取消勾选会保留引用。目标移入回收站后显示为不可用，按原 ID 恢复后重新可用。跨画布关联在访问失败或版本变化时停止跳转，重新打开面板可复查。

## 统一全文检索

点「搜索画布」输入关键词，可查当前画布内的标题、网址与域名、网页描述、文件名、标签、分区说明和 Markdown 正文。可同时选择类型、分区或未分区、标签和操作记录起始日。日期按 UTC 计算，范围限于保留的操作历史（最多 64 条），缺少记录的对象不参与日期筛选。每页至多 100 项，点击结果定位。附件正文暂未接入。

Agent 在授权画布上可调用 `search({"query":"方案","fullText":true,"kind":"markdown","tag":"参考","zoneId":null,"limit":10})`。省略 `zoneId` 搜索所有可见区域，填分区 ID 限定分区，`null` 只查未分区。可加 `since`（YYYY-MM-DD）。保持条件不变，把 `nextCursor` 作为 `cursor` 翻页。结果只含命中片段和定位信息。若 `incomplete` 为真，部分便签无法读取，不能据此断言没有匹配项。需要正文权限，普通名称与网址查询仍可用原参数。

## 标签与常用筛选

选中一张或多张卡片，点击选区工具栏的「标签」。输入名称或从已有标签补全，用逗号分隔，一次最多添加或移除 8 个。标签独立于分区，批量修改可以一次撤销。展开侧栏按标签筛选，点击结果定位。

在侧栏打开「标签与保存筛选」可改颜色、合并标签，或保存当前的范围、类型、关键词和标签条件。合并保留目标颜色，常用筛选自动改用目标标签。「最近定位」和「收藏」的具体成员仍取自当前浏览器。

有编辑权限的 Agent 可以调用 `update_node`，传入 `nodeId`、`expectedRevision` 和 `suggestTags: ["参考", "待读"]`。在「Agent 推荐」里核对卡片并点击「接受推荐」后才会写入。未接受的建议只保存在内存中，画布版本变化（包括接受一条建议）或服务重启后清空。第一次保存标签或筛选前请保留旧数据备份，旧版无法读取升级后的画布。

## 侧栏与三种视图

点击搜索旁的「展开侧栏」切换画布、打开回收站，或按分区、类型、域名、标签、标题和网址缩小范围。「未整理」只显示分区外的卡片。点击 ☆ 收藏卡片，「最近定位」按最近一次定位的时间排序。收藏和最近定位按画布保存在当前浏览器，换设备或浏览器后不会同步。

在侧栏点击结果，或用 ↑、↓ 选择结果后按 Enter 定位到画布。列表和网格中单击标题选中卡片，点击「定位」或在标题上按 Enter 返回画布。小窗口定位后会自动收起侧栏。

画布、列表、网格共用筛选、排序和选区。修改筛选会清空选区，切换视图和排序会保留选区。排序只影响结果和连选顺序，卡片在画布上的位置保持不变。

## 框选与批处理

点击工具栏的「框选」，在画布空白处拖出范围。Ctrl 点击卡片可以增减选区，Shift 点击按当前排序连选，默认从上到下、同高度从左到右。也可以在分区设置中全选该分区内符合筛选条件的卡片。拖动选区中的卡片可整体移动，保持原归属。加入其他分区请用选区工具栏。选择「从所选卡片新建分区」可原地建区，只有选中的卡片会加入。手绘分区仍按范围归集散卡。

用选区工具栏统一调整宽高、加入或移出分区、复制和删除。复制会在选区旁放置一批散卡。删除前须确认，删除的卡片进入回收站。每次修改都可以在操作历史中整批撤销或重做。选区包含锁定卡片时，先解锁再批量修改。

「批量打开」会先确认卡片数量，再请系统打开网页和支持的文件，并报告未打开的卡片。「导出选区」在当前画布的 `exports/` 下写入一个目录，包含原文件和网页快捷方式。

## 对齐与分布

选中至少两张卡片，打开选区工具栏的「对齐与分布」，按选区外框的左、中、右或上、中、下对齐。选中至少三张时，可按水平或垂直方向等距分布，首尾卡片不动，中间卡片按边缘间距排开。空间不足时先拉开首尾。对齐可能让卡片重叠，Ctrl+Z 可整批撤销，Ctrl+Y 重做。

拖动卡片或选区时，粉色参考线表示边缘或中心已吸附到邻卡。每个方向单独判断，距离不超过 5 个屏幕像素时优先吸附邻卡，其余方向按「整理」中的「网格对齐」设置处理。按住 Alt 拖动并松开鼠标，可临时跳过两种吸附。

## 小地图与常用视角

点击画布右上角的「小地图」，绿色框标出当前视口。点击地图可以跳转，缩放比例保持不变。「显示全部」按整板范围取景，「返回上个视角」可回到跳转前的位置。输入名称保存常用视角，点击名称即可恢复，点旁边的 × 移除。

最后视角和常用视角按画布分别保存在当前浏览器里。使用同一浏览器配置和服务地址（含端口）重新连接时可恢复。切换电脑、浏览器或端口不会带走视角，清除站点数据也会清除这些记录。

缩到 35% 以下进入总览，显示分区名称和卡片数。35% 到不足 75% 主要显示标题和预览，75% 起显示卡片操作。放大到 125% 起可以在便签卡片内查看 Markdown 原文，按住 Shift 滚轮可滚动正文，双击仍可编辑。

## Markdown 便签

- 「正文」用单个编辑区，也可切换到「源码」「分栏」或「仅预览」。便签质感随画布保存，阅读皮肤是浏览器偏好。
- 「新建便签」会在当前视口内寻找空位。选中分区时在区内追加，空间不足时请另选落点。保存时创建一个 UTF-8 `.md` 文件。拖入的 `.md` 和 `.markdown` 使用同一套编辑、定位、改名和删除操作。
- 双击便签或点「编辑」可以打开正文。保存时改写同一份文件，单份上限为 128 KiB。删除便签会同时移除托管文件。遇到并发保存时会保留草稿供核对。
- 用「整理 → 新建分区」拖出分区。分区删除后，原来的卡片留在画布。

## 图片与链接卡片

- 图片卡片直接显示图像，可打开、定位、改名和删除。
- 点「网格对齐」可让手动放置和拖拽按 32 个画布单位吸附。缩远时，网页卡片仍显示缓存的图标或站点首字母。

- 点一下画布后按 `Ctrl+V` 粘贴系统剪贴板里的图片，或把文件拖放到画布。静态 PNG、JPEG 或 WebP 可生成图片卡片，每张输入上限为 10 MiB 和 1,600 万像素。AtlasDesk 保存原始字节，画布缩略图按需生成。
- 粘贴一个 HTTP(S) 网址即可创建可点击、可离线保存的网址卡片。点击卡片标题会在浏览器打开原网页。
- 粘贴网址和通过 Agent 添加都会立即建卡，并在后台获取公开的标题、简介和图标。没有可用图标时显示站点首字母。点击「补全图标」可为当前画布仍缺图标的卡片排队重试。断网时可使用链接及已保存的预览。
- Windows 版预览自动使用 Windows 为该网址选出的 HTTP(S) 代理。经代理预览时，站点域名通过代理交给 Google Public DNS 的 HTTPS 解析接口，画布文件和网页路径不发送给解析器。
- 网页卡片的「删除」移除该链接。文件卡片的「删除」也会移除托管文件。升级前或迁移时请先退出 AtlasDesk，再备份完整的数据目录。

## 连接 MCP Agent

AtlasDesk 通过本机 MCP `stdio` 接入 Agent。打开「连接 Agent」，默认可复制通用指令、JSON 配置或单独复制可执行文件和参数，也可以选择 Codex、Claude Desktop 或 VS Code 查看各自的配置方式。把配置加入客户端的本机 MCP 设置，按客户端提示确认信任，然后用 `revision` 验证连接。保持 AtlasDesk 运行。如果客户端需要重新载入 MCP，按提示重启客户端或开启新会话。[Codex MCP 文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

如果 Agent 无法替你注册，可从同一个窗口切到「MCP 配置」并复制 JSON，按客户端要求添加一个本机 `stdio` 服务器。连接指令和 JSON 均省略运行凭据。

把需要批量导入的文件放进专用目录，用 `--import-root` 授权 AtlasDesk 列出文件并在导入成功后移走原件。只整理画布或导入网页时可以省略该参数。连接窗口会显示文件导入是否启用。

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

### Agent 按需读取

验证连接和查看规模用 `revision({"overview":true})`，只拿写入版本用 `revision({})`。需要分区 ID、标题和数量时用 `revision({"zones":true})`。避免用无参 `snapshot` 做连接检查，它会读取整个画布和便签摘要。

- 找卡片用 `search({"query":"关键词","compact":true})`，浏览用 `list({"compact":true})`。默认每页 10 个 ID 和名称，同时返回总数及版本。只统计时传 `countOnly:true`，无需逐页遍历。需要更多字段时显式指定 `fields`。
- 单卡沿用 `get({"nodeId":"…"})`。批读用 `get({"nodeIds":["…","…"]})`（1～100 个，按首次出现去重）或 `get({"shareId":"…"})`（按共享返回顺序）。三种选择只传一种。共享编号未知时先用 `revision({"selection":"list"})`，同名按编号区分。显式 ID 含不可见卡片时整批拒绝。共享只返回当前可用卡片，数量减少时同时返回原数 `initial` 和现数 `total`。
- 批读默认单份 JSON 摘要。`compact:false` 取单卡同等详情，`body:true` 需正文权限，仅追加便签正文。附件只给元数据。每页最多 20 项，单项上限 32 KiB，整页上限 64 KiB。长便签每段最多 3,000 个 Unicode 码点，同一 ID 按 `offset` 拼接至 `more:false`。保留原参数，将 `nextCursor` 作为 `cursor` 续读至空。版本变化需重新读取，停止共享、换连接或撤权后不能复用旧游标。
- 读长便签用 `read_markdown({"nodeId":"…","limit":1000})`，需要继续时传回 `cursor`。只在需要完整内容时用 `get` 加 `body:true`。
- 整理单区用 `batch_arrange` 的 `layout:"grid"` 和 `zoneId`，无需先读成员。需要全板归属才用 `snapshot({"compact":true})`。只看局部坐标可给 `list` 传 `zoneId`、`compact:true` 和 `fields:["id","x","y","width","height"]`。
- `get`、`list_import_files`、`import_items`、`update_node` 也支持 `compact:true`。收件目录默认每页 20 项，导入按原顺序返回 `nodeIds` 并保留文件处理结果，改名省略卡片详情。写入复用返回的版本。
- 上述轻量调用只返回一份 JSON 文本，客户端从 `content[0].text` 解析。旧版便携包请沿用下方原有参数。

### Agent 布局和增量同步

以下六个工具均直接返回一份 JSON 文本，不用先取全板快照。写入时传当前 `expectedRevision`，后续复用回执中的 `revision`。下面的数字和 ID 仅作示例。

| 工具              | 示例参数                                                     | 使用方式                                                                                                                                       |
| ----------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `find_free_space` | `{"width":600,"height":420,"near":{"x":0,"y":0}}`            | 查询能容纳矩形的空位，返回位置、尺寸和版本，不预留空间。                                                                                       |
| `create_zone`     | `{"expectedRevision":7,"title":"待整理"}`                    | 直接建区并自动避让，返回 `zone.id` 和位置。可指定 `color`、`near`、`width`、`height`、`gap`。默认尺寸 800×600，间隔 32。                       |
| `move_zone`       | `{"expectedRevision":8,"zoneId":"…","by":{"dx":100,"dy":0}}` | 连同成员平移，也可用 `to:{"x":500,"y":100}` 指定左上角。移动整个编组需 `wholeGroup:true`。默认拒绝外部重叠，明确允许时传 `allowOverlap:true`。 |
| `arrange_board`   | `{"expectedRevision":9,"mode":"spacious","dryRun":true}`     | 预览影响数量，去掉 `dryRun` 提交。默认 `compact`，可用 `lockedZoneIds` 固定分区及所在编组。保留区内相对位置。                                  |
| `check_overlap`   | `{"zoneId":"…","limit":10}`                                  | 只列重叠对及总数。省略分区查全板，忽略边缘接触及卡片与所属分区的重叠。                                                                         |
| `changes_since`   | `{"since":7,"limit":20}`                                     | 列出该版本之后卡片、分区和编组的新增、更新、删除记录，仅含类型、ID、动作和版本。需要详情再按 ID 查。                                           |

最后两项默认每页 20 条，最多 100 条。用相同筛选和 `cursor` 续取，直到 `nextCursor` 为空。查增量时保留原 `since`，读完再推进到返回的版本。服务仅在内存保留最近 64 次提交。重启、重新打开画布或超出窗口时，若收到 `historyAvailable:false`，用 `revision({"zones":true})`、`list` 或 `get` 按需重建当前视图。分页期间版本变化需重查。

连接后，可以给 Agent 以下指令。

> 导入 AtlasDesk 收件目录里的 Markdown 和图片。读便签原文、查看图片预览，按主题创建 Zone，把相关资料摆在一起。

| MCP 工具                      | 用法                                                                                                                                                                                                                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search` / `list`             | `search` 用 `query` 按卡片名、链接标题、URL 或文件名匹配。`list` 按 ID 顺序列卡片。两者可用 `kind`、`zoneId` 筛选，返回轻量条目。`zoneId: null` 表示未分区，收到 `nextCursor` 时用相同筛选条件和 `cursor` 取下一页。                                                               |
| `get`                         | 传 `nodeId` 读单张卡片的坐标和元数据。文件卡片提供实际扩展名 `ext`。读取便签时可加 `body: true` 同时获取正文。                                                                                                                                                                     |
| `revision`                    | 无参数，返回当前 `revision` 供写操作使用。                                                                                                                                                                                                                                         |
| `list_import_files`           | 传 `{}` 列出授权收件目录，传 `{ "directory": "子目录" }` 查看下一级。`importDirectory` 是授权根目录的绝对路径，`exists` 表示所查目录是否存在。收到 `nextAfter` 时用 `after` 取下一页。                                                                                             |
| `snapshot`                    | 无参数或 `{}` 保留旧快照和摘要。有参数时默认关掉摘要、保留坐标。可传 `zoneIds`、`limit`、`cursor` 缩小范围，或用 `includeCoordinates: false` 去除坐标。需要所选卡片的摘要时传 `includeSummaries: true`。                                                                           |
| `import_items`                | 传 `expectedRevision` 和 `items`。网址项为 `{ "kind": "link", "url": "https://example.org/" }`，可附 `title`。文件项为 `{ "kind": "file", "path": "子目录/示例.pdf" }`。托管文件和卡片保存成功后才移走导入目录里的原件。返回新 revision、新节点 ID 和每个文件的 `fileMoves` 状态。 |
| `read_markdown`               | 传 `{ "nodeId": "便签的 UUID" }`，读取保存后的 UTF-8 原文、文件名和内容版本。                                                                                                                                                                                                      |
| `read_image`                  | 传 `{ "nodeId": "图片节点的 UUID" }`，以 MCP 图像结果返回最大 768×768 的 JPEG 预览和原文件名，适合按画面内容分类。                                                                                                                                                                 |
| `batch_arrange`               | 用 `expectedRevision` 提交。可用 `zoneOps` 更新或删除分区，用 `moves` 指定 World 坐标或用 `{ "nodeId": "…", "placeInZone": "…" }` 追加到分区并按需扩容。可用 `{ "layout": "grid", "zoneId": "…" }` 重排单个分区。分区可设 `color` 为 `#RRGGBB`。                                   |
| `update_node` / `delete_node` | 都需要 `nodeId` 和 `expectedRevision`。`update_node` 用 `name` 改托管文件名，需保留原扩展名。用 `title` 改网页标题，传 `null` 恢复页面标题。`delete_node` 将卡片及其托管文件移入回收站。                                                                                           |

授权的 `write_markdown` 保留旧用法：`{nodeId, expectedRevision, markdown}` 按全文替换。增量编辑先用 `get({nodeIds:[nodeId], compact:false})` 取得 `revision` 和便签的 `contentId`，无需读取全文。写入时传 `expectedRevision`、`expectedContentId`、`markdown` 和 `operation`：`append` 原样追加（包括换行和空白）；`replace` 还需提供恰好匹配一次的非空字面量 `find`，`markdown` 为替换文本（可为空）。增量编辑不接受 `appearance`，回执只含 `{revision, contentId, changed}`。遇到冲突先核对当前版本和内容，不要自动重试追加。

如外部编辑器先保存，AtlasDesk 会拒绝冲突写入，不盖掉编辑器重建的文件。若恢复时同一路径出现了两份，活动文件保持原样，另一份保存在画布数据目录的 `file-operations/`，文件名以 `.conflict.md` 结尾。打开两份核对后再合并。

**让本机 Agent 处理附件副本**

新建授权时单独打开「允许获取附件副本」（默认关闭）。这不打开便签正文、图片或收件箱导入，也不会给旧授权增加权限。连接需和 AtlasDesk 共用本机文件系统；如果客户端沙箱读不到返回路径，请使用能够访问该临时目录的受信本机客户端。不要让客户端回退读取托管原件。

`prepare_files({expectedRevision, shareId})` 接受当前连接的共享编号；也可改用 `nodeIds` 指定授权范围内的卡片。返回文件名、大小、有效期、临时副本绝对路径和逐项状态，不返回文件正文。普通 `get`、列表和预览不创建副本。仅交接文件卡；可用客户端现有的 Python 或本机工具处理 PDF、Office 等文件。可在副本上操作，产物要归档时走现有受控导入新建卡片；收件箱导入成功时可能移走收件箱中的来源文件，不会自动覆盖源卡。

每次最多 20 张卡，单文件 25 MiB，每次 64 MiB，每连接 128 MiB，每画布 256 MiB／64 个未清理请求，按服务写入的字节计。副本 15 分钟到期，断连或撤权时回收；停止某份共享只回收通过该共享发放的副本，仍有授权时直接按卡片 ID 的副本不受影响。被占用时重试，异常退出后在 AtlasDesk 重启时清理；已读取或自行复制的内容无法收回。短连接要在本次连接结束前消费副本；下次可按同一有效共享编号重新准备，但旧路径不随共享保留。

`snapshot`、`search` 和 `list` 可用 `fields` 选择卡片字段，例如 `{"fields":["id","kind","title","url","zoneId"]}`。该选项只影响卡片返回值，分页继续使用同样的筛选和字段。`snapshot` 的 `includeDescriptions: false` 和 `includeFavicons: false` 可分别去掉链接描述和图标引用。需要看某张卡片的完整元数据时调用 `get`。

只需卡片 ID 和分区归属时，调用 `snapshot` 并显式设置四个开关。

```json
{
  "includeCoordinates": false,
  "includeSummaries": false,
  "includeDescriptions": false,
  "includeFavicons": false
}
```

这个调用以 MCP 的 `content` 返回一份 JSON 文本。`board.nodes` 的每行由 `[id, kindIndex, zoneIndex]` 组成，两个下标分别对应 `board.nodeKinds` 和 `board.zones`，从 0 开始。`zoneIndex: null` 表示未分区。可以加 `fields` 请求卡片对象，也可以保留坐标、关闭其他三项，供需要现有几何信息的整理使用。

UTF-8 `.md` 和 `.markdown` 会成为可编辑便签。静态 PNG、JPEG 和 WebP 可成为图片卡片，其他文件作为附件保存。托管文件保存原始字节。文件和卡片均已提交后，AtlasDesk 才移走收件目录里的原件。若原件在导入期间变化或无法移走，检查 `fileMoves` 中该文件的结果。每批最多 200 项，文件总量最多 100 MiB，Markdown 单个最多 128 KiB，图片最多 10 MiB，普通附件最多 25 MiB，PDF 可使用剩余批次额度。MCP 的内容读取限定在画布节点。

URL 导入可离线完成。成功获取的网页标题、简介和图标保存在画布数据目录，重新打开画布或重启直接读回。需要更新时可点「刷新预览」。后台保存预览时可能提高画布 revision。

Agent 可在 `import_items` 设置 `duplicates: "skip"` 跳过与可见卡片或同批前项重复的网址，或用 `"keep"` 保留重复。两种模式均报告 `added`、`skipped`、`failed`，并用 `skippedIndices`、`failedIndices` 标明从零开始的输入序号。无效网址记为失败，未新增时版本不变。未指定模式沿用旧行为，重复照常添加，无效网址拒绝整批。文件校验错误仍会中止整批。

导入和整理各自整批提交。先用 `revision` 取版本，之后可将 `import_items` 返回的新版本和节点 ID 直接交给 `batch_arrange`。`REVISION_CONFLICT` 会返回 `currentRevision`，按需查看受影响的卡片或分区再提交。分页期间若画布发生变化，从第一页重新查询。`import_items` 可设 `retryOnConflict: true`，授权服务端在导入开始前遇到版本冲突时重试一次。提交超时后先用 `search` 或 `get` 核对结果，以免重复提交。页面打开时会自动同步，重启后可重新连接 MCP 读取已保存的画布。

### Agent 轻量整理和消耗诊断

「连接 Agent」里的「轻量整理」适用于查找、收藏网页、建区、移动、排版和增量核对。全量导出、改名、删卡、读取原文和图片、列出收件目录可使用「完整工具集」。已有配置默认连接完整工具集。命令行可显式使用 `--tool-set organize`。文件导入仍受启动时的目录授权限制。

### Agent 授权与连接管理

选中卡片，在选区工具栏点「共享选区」，按名称和授权编号选定来源画布上的有效授权。离线授权也可选；同一授权可以接收多份共享，其不同 MCP 进程都能按完整编号使用。成员固定，只返回原画布内当前仍有权查看的卡片和最新已保存内容；移板不会跟随。断连、刷新、切板、关窗或重启不清除单独授权的共享；程序退出期间不对外服务。重新启动后，不用先打开来源板就能用旧配置连接仍有有效共享的附加画布。

在任意画布从顶部「整理」菜单打开「共享管理」，按来源板查看可用／原选数量、改名、定位或逐份停止；批量停止只作用于按钮写明的范围。在别的画布定位会跳到来源板的第一张可用卡。停止共享不收回原授权，取消访问请在来源板撤销授权。长期授权下，共享会一直保留到主动停止或撤权。升级后的私有授权文件不要交给旧程序直接打开；回退仍使用升级前的独立恢复点。**旧版无单独授权的连接**仍只能在线临时共享，换板、关窗或断连即结束。

让指定 Agent 调用 `revision({"selection":true})`。单份返回当前版本和可用卡片 ID，多份提示选择。也可用 `revision({"selection":"list"})` 查看名称、编号和数量，按 `revision({"selection":"完整共享编号"})` 取一份。同名请核对界面中的编号前缀。没有有效共享时，请用户重新共享，不要回退到全板查询。按原授权读取最新保存的正文。共享或停止共享只改变任务引用，不改变工具权限。如需收回访问权，请撤销授权。

在「连接 Agent」打开「授权与连接管理」。为独立客户端选择当前画布的分区范围、有效期和权限档位，核对权限摘要后再生成新的 MCP 配置。新建编辑、完整管理授权预选正文与图片，可手动关闭，关闭后不能读写正文或新建便签。旧授权不变。可分别授权未分区卡片、便签正文与图片内容，以及本机已配置收件箱的文件导入。授权令牌仅在生成时显示，可以从面板查看连接和撤销授权。

| 权限档位 | 允许的操作                                                               |
| -------- | ------------------------------------------------------------------------ |
| 只读     | 查找、查看与核对授权范围内的卡片。正文和图片需要额外开启。               |
| 整理     | 增加移动及排版。覆盖整张画布时可建区。                                   |
| 编辑     | 增加改名、便签编辑和导入。导入落在未分区区域，文件导入还需要收件箱权限。 |
| 完整管理 | 增加移入回收站。覆盖整张画布且启用正文时，可以选择允许转移到的其他画布。 |

单独授权的编辑或完整管理连接开启正文后，可调用 `create_markdown`。传入当前 `expectedRevision`、新生成的小写 UUID v4 `id`、`markdown`、左上角坐标 `x`、`y` 和 `zoneId`。320×220 的便签须完整落在获准分区的内容区，或用 `zoneId: null` 放在获准的未分区区域。可选 `appearance`。成功返回 `revision` 和 `nodeId`。回执丢失时先按原 ID 用 `get` 核对，重试沿用原 ID 和版本，避免重复创建。已有便签仍用 `write_markdown` 全文替换，遇到版本冲突先核对用户改动。创建和替换可分别撤销。

旧配置沿用 v0.4.6 的实际能力和 STDIO 参数。可按画布关闭「允许旧版连接」，随后该画布仅接受单独授权。授权通过 AtlasDesk MCP 生效，本机进程的文件权限由操作系统管理。

在同一窗口打开「消耗诊断」，可以按连接和工具查看调用、错误、重试、累计耗时、请求和响应字节，也能刷新、清空或下载脱敏 JSON。初始化和工具发现各有一行。字节基于紧凑 JSON 的 UTF-8 序列化，计入 JSON-RPC 外层，省略行结束符。统计保存在当前画布的运行内存，服务停止时清空。

### 操作历史

从「画布菜单」打开「操作历史」，可以撤销或重做同一画布上的移动、分区编辑与编组、排版、改名和便签编辑。界面和 Agent 发起的布局批次各记为一条操作。记录会显示来源、时间、影响数量和当前状态，重启后仍可查看。历史面板也可打开原有的跨画布撤销窗口。

画布中使用 `Ctrl+Z` 撤销，`Ctrl+Y` 或 `Ctrl+Shift+Z` 重做。焦点在输入控件或便签编辑器时，快捷键优先编辑草稿。后续编辑改变了相关对象，或目标位置和文件名已被占用时，AtlasDesk 会提示冲突并保留当前数据。

### 回收站与便签版本

界面和 Agent 删除的卡片进入当前画布的「回收站」，随后从普通搜索中隐藏。可从「画布菜单」打开回收站，将卡片及原文件恢复到原位置。原分区消失时，可按原坐标恢复为散卡。文件名冲突时，填写保留原扩展名的新文件名。回收站条目保留至用户恢复或确认永久清除；永久清除只能通过已授权的本机界面执行。

编辑便签时打开「便签版本」，可查看最近 20 个已保存旧版本的原文和纸张样式。恢复前会自动保留当前版本。若编辑器已有未保存草稿，可先继续编辑或保存，再恢复旧版本。画布外直接覆盖原文件时，AtlasDesk 无法补存被覆盖的内容。

## 本地数据与恢复

- 一个数据目录对应一个画布和一个服务进程。使用工作区及前端静态目录外的本地磁盘目录，如 `%LOCALAPPDATA%\AtlasDesk\Board`。启动时会检查目录链接解析后的真实位置。若曾将数据放在工作区内，停服后复制整个数据目录到外部位置，再更新 `--data-dir`。运行期间请通过 AtlasDesk 写入，同步盘、网络盘和直接修改运行中的数据目录不在支持范围内。
- `board.json` 保存当前布局，`board.json.bak` 是上一份已提交的清单。新便签、图片和附件保存在 `files/<卡片ID>/`，`assets/` 保存网页图标和旧版文件资源。旧便签迁入 `files/` 后，历史原文归档在 `legacy-notes/`。备份时先正常退出，再复制完整的 `AtlasDesk-Data/`。Windows 上会刷新文件内容并替换文件，断电后的持久性仍依赖文件系统。
- `recovery/` 保存该画布的回收站和便签版本，备份时一并复制。回到旧版时使用升级前的完整数据副本。独立备份和旧版迁移留档按各自流程管理。
- 异常退出后，同一台电脑上确认已经结束的进程锁会自动归档到 `.atlasdesk-recovered-*`，画布原文件仍在原处。若检测到符合条件的 v0.1.5 旧锁，Windows 启动器会询问是否恢复。若进程还存在、来自其他电脑，或锁信息不足，先确认所有副本上的 AtlasDesk 都已退出，再按诊断手动改名保留 `.atlasdesk.lock` 或在受控条件下针对旧锁使用 `--recover-legacy-lock`。PID 可能被复用，单凭 PID 数字无法判定进程身份。
- 如果 `board.json` 损坏，先停服并保留原目录。把完整数据复制到新目录，确保副本内没有运行锁，再将副本中的 `board.json.bak` 复制为 `board.json`。使用 `--data-dir` 指向副本启动，AtlasDesk 会校验清单和引用文件。备份不可用时启动会失败，原始文件仍可用于排查。

### 备份与恢复

恢复点包含默认画布和附加画布、托管原件、网页留存副本、回收站、便签版本、配置的收件箱及 `external-tools.json`、`backup-settings.json`。运行锁与会话凭据由各次启动生成，备份仓库单独管理。恢复副本保留「允许旧版连接」设置，单独授权需要重新生成。Windows 启动器在已有数据首次用新版本打开时自动创建升级前恢复点，完成后才打开画布。升级检查按版本号记录；如果正式版与体验版的内部版本号相同，或对自动恢复点不确定，退出当前程序后先显式执行 `--backup-before-upgrade`，再用 `--verify-backup` 核对该点，不要仅凭启动成功判断已备份。

在 Windows 终端用 `AtlasDesk.Cli.exe` 管理恢复点。创建手动恢复点前先退出正在使用同一数据的 AtlasDesk。

```powershell
.\AtlasDesk.Cli.exe --backup-now
.\AtlasDesk.Cli.exe --backup-incremental
.\AtlasDesk.Cli.exe --list-backups
.\AtlasDesk.Cli.exe --verify-backup <恢复点ID>
.\AtlasDesk.Cli.exe --restore-backup <恢复点ID> --restore-to 'D:\AtlasDesk-恢复副本'
.\AtlasDesk.Cli.exe --data-health
```

默认仓库位于设置根目录的 `backups/`。开发环境可将上述命令选项传给 `pnpm start`，通过 `--data-dir`、`--import-root`、`--tools-root` 选择来源。仅有备份时，用 `--backup-root` 指定恢复点目录的上一级（仓库根目录）。在 Windows 启动器中，第一个参数必须是操作，例如 `.\AtlasDesk.Cli.exe --verify-backup <恢复点ID> --backup-root "D:\AtlasDesk 备份"`；恢复时把 `--restore-backup <恢复点ID>` 放在前面，再传 `--backup-root` 和 `--restore-to`。恢复要求目标目录尚不存在，输出位于目标下的 `AtlasDesk-Data/`。回退时把旧版便携程序放在这份 `AtlasDesk-Data/` 旁启动，或在命令行将 `--data-dir` 和设置、收件箱路径指向副本。整区有待完成传输时，先用能识别该记录的版本确认操作，必要时选择「保留为复制」，再做恢复点。不要用旧程序打开新版活动目录：回退只恢复当时的内容，升级后的编辑和授权不会自动带回。

新恢复点根目录的 `RECOVERY.txt` 是私密的 UTF-8 取回索引，列出卡片 ID、分区、标签和文件位置及 SHA-256。没有 AtlasDesk 时，完整点从 `data/` 复制所需文件；增量点需保留同一仓库的 `objects/`，将对应哈希的对象复制后以原文件名另存。旧恢复点没有索引时，仍可对照 `manifest.json` 和画布的 `board.json`。索引仅用于查找，不参与恢复或校验，也不能重建备份时已缺失的原件。

完整恢复点含私密数据和本机设置，不能当作分享包。运行凭据、Agent 临时附件副本和选区导出不进入恢复点。分享请用「导出选区」，发出前核对原文、附件及网址是否适合分享。

定期备份通过设置根目录的 `backup-settings.json` 启用。设置示例如下。

```json
{ "intervalHours": 24, "keep": 5, "maxBytes": 5368709120, "incremental": true }
```

未配置时仅启用手动和升级前备份，默认保留 5 个恢复点及最多 5 GiB 数据文件。定期备份在程序运行期间执行，间隔从最近成功的恢复点计算。每次备份校验成功后才应用保留策略，创建时需要容纳新文件和保留点的可用空间。恢复按文件校验 SHA-256；复制或校验失败时保留原目录与已有恢复点。

增量模式按 SHA-256 复用已有内容。每个恢复点有完整清单，删除旧点后，保留的恢复点仍可独立恢复。`--backup-incremental` 可单次创建增量点，设置中的 `incremental` 适用于手动和定期备份。升级前恢复点沿用完整备份格式。

从「画布菜单」打开「数据健康」，可查看备份范围内的空间占用、最近成功备份及异常路径。扫描只读，可能报告缺失原件、损坏清单、疑似无主文件和未完成的文件事务。画布无法启动时可在终端执行 `--data-health`。需要重新核对备份文件内容时，使用 `--verify-backup` 验证 SHA-256。

## 验证

```sh
pnpm check
pnpm build
pnpm exec playwright install chromium
pnpm test:e2e
```

`pnpm check` 依次运行静态检查、格式校验、类型检查和 Vitest。可用 `pnpm test:unit` 或 `pnpm test:integration` 单独执行某组测试。Playwright 用临时目录和独立端口启动构建后的 AtlasDesk，验证浏览器交互与进程重启。本机有 Google Chrome 时，PowerShell 可设置 `$env:ATLASDESK_E2E_CHANNEL = 'chrome'` 复用已安装的浏览器。

在 Windows 上运行 `pnpm test:e2e external-attachments.spec.ts --workers=1` 验证便携工具路径。可设 `ATLASDESK_OFFICE_E2E=1` 启用 Word、Excel 和 PowerPoint 实际编辑测试，或设 `ATLASDESK_LIBREOFFICE_E2E=1` 用 Writer、Calc 和 Impress 验证相同的文件格式。LibreOffice 的 `program` 目录可通过 `ATLASDESK_LIBREOFFICE_PROGRAM` 指定。

在交互式 Windows 桌面上可单独运行真实系统剪贴板测试。测试会暂存原剪贴板并在结束时恢复。

```powershell
$env:ATLASDESK_E2E_CHANNEL = 'chrome'
$env:ATLASDESK_SYSTEM_CLIPBOARD = '1'
pnpm test:e2e windows-clipboard.spec.ts
```

将 `ATLASDESK_SYSTEM_CLIPBOARD` 设为 `1` 后运行 `pnpm test:e2e`，也可在全套 Windows 回归中启用这一项。套件包含单目录离线闭环，保留本机回环，阻断浏览器外网请求和测试服务的出站 DNS／TCP。

CI 在 Windows 和 Linux 上执行质量检查与构建，在 Linux 上执行 Chromium 冒烟测试。

### Agent Token 验收

从 v0.4.6 开始，每个版本都要完成[离线 Token 基准和真实 Agent 任务验收](docs/MCP_TOKEN_BENCHMARK.md)。涉及 MCP、连接指令、工具说明、检索或响应结构时，同步更新对应测试。比较完整任务的调用次数、请求、响应、工具发现成本和全板读取次数，不能只看单次响应大小。

先运行 `pnpm build`，再运行 `pnpm test:tokens`。依赖安装后，基准通过本机 STDIO 运行，阻断测试进程的出站 TCP 和 DNS，并将明细与摘要写入 `validation-results/mcp-tokens/`。真实 Agent 另用已登录 ChatGPT 的 Codex CLI 验证。执行 `pnpm exec tsx server/test/tokens/agent.ts` 跑冷连接任务，再用 `pnpm exec tsx server/test/tokens/agent-reuse.ts` 验证同一连接上的后续任务。两项验收均使用合成画布。

### 画布性能采样

以下命令分别对 500 和 2,000 个混合节点进行 5 秒拖拽与缩放采样。它会输出浏览器版本、CPU、挂载和可见节点数、预览请求数及帧间隔。

```powershell
$env:ATLASDESK_E2E_CHANNEL = 'chrome'
$env:ATLASDESK_PERF = '1'
pnpm test:e2e canvas-performance.spec.ts
```

Windows、Intel Core i5-8400、无头 Chrome 158.0.8127.108 下，42% 缩放时两档各挂载 100 张、可见 81 张。5 秒采样的帧间隔中位数均约 16.7 ms，P95 均约 16.9 ms，达到 25 ms 的参考目标。详见版本开发记录。

## Agent 接手开发

继续开发从 `main` 开始。需要复现 v0.4.6 时，检出 `v0.4.6` 并按上面的打包步骤构建。如果要让 Agent 整理画布，请按 [连接 MCP Agent](#连接-mcp-agent) 操作。

后续版本按[版本开发路线与验收标准](<docs/AtlasDesk 下一版本开发记录.md#从哪里开始>)排期。先确认任务编号、验收条件和工作区已有进度，再用下表定位实现与回归。以下资料按变更范围查阅。

1. 本 README 的[本地启动](#本地启动)、[本地数据与恢复](#本地数据与恢复)和[验证](#验证)，了解怎么启动、隔离数据和运行检查。
2. 查[技术规范](docs/TECH_SPEC.md)中对应的画布提交、MCP 边界或网页抓取约束。[架构审阅](docs/ARCHITECTURE_REVIEW.md)记录 v0.4.4 的风险，当前行为以源码和测试核对。
3. [共享画布契约](shared/src/board.ts)、[共享接口定义](shared/src/index.ts)及[代码与测试规范](docs/CODE_AND_TEST_STANDARDS.md)。用源码和现有测试核对数据字段和边界行为。

| 维护主题             | 实现入口                                                                                                                                                           | 优先运行的回归                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 多画布、保存与恢复   | [`board-library.ts`](server/src/storage/board-library.ts)、[`board-store.ts`](server/src/storage/board-store.ts)、[`App.tsx`](frontend/src/App.tsx)                | [`boards.spec.ts`](tests/e2e/boards.spec.ts)、[`board-store.test.ts`](server/test/board-store.test.ts)                     |
| 分区与拖拽           | [`Canvas.tsx`](frontend/src/canvas/Canvas.tsx)、[`zone-geometry.ts`](frontend/src/canvas/zone-geometry.ts)、[`arrangement.ts`](frontend/src/canvas/arrangement.ts) | [`canvas.spec.ts`](tests/e2e/canvas.spec.ts)、[`board.test.ts`](shared/src/board.test.ts)                                  |
| 网站图标与预览       | [`link-preview.ts`](server/src/media/link-preview.ts)、[`preview-queue.ts`](server/src/media/preview-queue.ts)                                                     | [`link-preview.unit.test.ts`](server/test/link-preview.unit.test.ts)、[`media-api.test.ts`](server/test/media-api.test.ts) |
| MCP 连接、导入与整理 | [`server/src/mcp/`](server/src/mcp/)                                                                                                                               | [`mcp.test.ts`](server/test/mcp.test.ts)、[`agent-content.spec.ts`](tests/e2e/agent-content.spec.ts)                       |

用临时数据目录或仓库的测试夹具验证，个人的 `AtlasDesk-Data/`、`Inbox/` 和 Agent 配置无需复制到工作区。先运行相关回归，提交前按变更范围执行[验证](#验证)中的检查。

涉及选区共享与授权时，先查 [授权面板](frontend/src/agent/AgentAccessPanel.tsx)、[连接登记](server/src/mcp/agent-registry.ts)、[访问上下文](server/src/mcp/access-context.ts)和[授权场景](tests/e2e/agent-access.spec.ts)。涉及写入时，沿[画布路由](server/src/routes/board.ts)或 [MCP 工具](server/src/mcp/tools.ts)追到对应的存储方法，核对权限、版本和恢复行为。

### 发布 Windows 便携版

1. 确认根目录和各工作区的版本号一致，更新 `docs/RELEASE_v<版本>.md`，记录变更、适用的旧版本和回退步骤。
2. 先完成 [Agent Token 验收](#agent-token-验收)并关联报告。从待发布的源码执行 `pnpm check`、`pnpm build` 和浏览器回归。按 [Windows 便携版](#windows-便携版) 的命令生成 ZIP 和 `.sha256` 文件。
3. 在独立目录解压，用旧数据的副本验证升级、重启和 Agent 连接。确认压缩包中没有个人画布和设置。
4. 将版本标签指向已验证的源码提交。在 GitHub Release 附上 ZIP、`.sha256` 和更新说明。发布后核对标签提交、资产大小和发布包 SHA-256。

## 工程文档

- [版本开发路线与验收标准（v0.4.6 至 v1.0.0）](<docs/AtlasDesk 下一版本开发记录.md>)
- [架构审阅与风险清单](docs/ARCHITECTURE_REVIEW.md)
- [技术规范](docs/TECH_SPEC.md)
- [代码规范与测试策略](docs/CODE_AND_TEST_STANDARDS.md)
- [MCP Token 基准、任务预算与验收记录](docs/MCP_TOKEN_BENCHMARK.md)
- [开发里程碑与验收记录](docs/MILESTONES.md)
- 历史规划 · [下一大版本开发大纲](<docs/AtlasDesk 下一大版本开发大纲.md>) · [分阶段开发细则](<docs/AtlasDesk 下一大版本开发细则.md>)

## 许可证

AtlasDesk 采用 [MIT 许可证](LICENSE)。
