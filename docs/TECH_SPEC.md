# AtlasDesk v0.4.6 技术规范

本文记录 v0.4.6 的存储、接口和开发边界。字段以共享 Zod 契约为准，运行行为由对应的集成与浏览器测试覆盖。[v0.4.6 更新说明](RELEASE_v0.4.6.md) · [v0.2.1 技术文档快照](https://github.com/soideracer-cell/AtlasDesk/blob/bdab575/docs/TECH_SPEC.md)

## 启动与代码入口

- Windows 启动器运行随包分发的 Node.js 24，启动本机 Fastify 服务并在默认浏览器打开画布。浏览器端使用 React、TypeScript 和 Vite。Agent 通过本机 MCP `stdio` 连接。
- 运行和测试入口详见 [README](../README.md)。Node.js 和 pnpm 版本由根目录 `package.json` 固定。先用 `pnpm check` 检查，再用 `pnpm build` 构建共享契约、服务端和前端。
- 浏览器路由在 [board.ts](../server/src/routes/board.ts)，文件上传在 [file-upload.ts](../server/src/routes/file-upload.ts)，Agent 工具在 [tools.ts](../server/src/mcp/tools.ts)。路径和通用请求契约见 [共享索引](../shared/src/index.ts)。
- [BoardStore](../server/src/storage/board-store.ts) 负责单画布的持久化，[BoardLibrary](../server/src/storage/board-library.ts) 负责附加画布和跨画布操作。[Canvas](../frontend/src/canvas/Canvas.tsx) 负责画布交互。

## 数据目录与兼容

便携版把数据根放在程序目录旁。标准版的默认数据根为 `%LOCALAPPDATA%\AtlasDesk`。

```text
AtlasDesk-Portable/
├── app/
└── AtlasDesk-Data/
    ├── Board/
    │   ├── board.json
    │   ├── board.json.bak
    │   ├── files/<card-id>/<file-name>
    │   ├── assets/
    │   ├── legacy-notes/
    │   └── boards/<board-id>/
    │       ├── title.json
    │       └── board.json
    └── Inbox/
```

- `Board/` 是默认画布。附加画布有独立的文件、锁和提交队列。各画布共享 Inbox。目录移机时应复制完整数据根，包括嵌套的画布和跨画布操作记录。
- 新便签和导入文件以原始字节存入 `files/<card-id>/`。图片卡片显示按需生成的预览，外部打开、定位、重命名和删除使用托管文件本身。网页 URL、显示标题、原始标题和摘要保存在清单中，图标位于 `assets/`。
- 读取支持 `schemaVersion` 1–10。保存分区颜色时会将画布升级到版本 10，回到 v0.4.4 时使用升级前的数据备份。旧卡片保持原 ID、内容引用和位置，版本随需要更新。旧 Markdown 打开画布时迁移，提交清单前保留旧正文，迁移成功后将旧 `notes/` 归档到 `legacy-notes/`，并保留迁移前的清单。旧图片和附件可在首次托管文件操作时迁入。
- `exports/`、`read-only-copies/` 和 `working-copies/` 是旧流程留下的目录。升级不会删除其中的历史文件。新界面直接编辑托管文件，旧回存和导出接口保留了对部分旧卡片的兼容。
- `board.json` 上限 8 MiB。单画布最多 2,000 张卡片和 128 个分区。ID 使用 UUIDv4。节点尺寸和坐标、分区、编组及回执约束以 [BoardState](../shared/src/board.ts) 为准。

## 提交、恢复与移机

- 界面和 Agent 共用画布提交队列。变更在队列内检查 `expectedRevision`。同一 revision 上相互冲突的写入至多有一个成功。变更有效时只增加一次 revision。
- 保存会先验证候选数据，再更新上一份清单 `board.json.bak`，最后原子替换主清单。托管文件的改名和 Markdown 正文保存使用文件操作记录；常规删除走回收站恢复日志。重启时根据清单判断恢复原文件或完成已提交的文件操作。
- 浏览器拖入和 Agent Inbox 导入都先落盘托管文件与卡片，再移走原件。整批提交失败或提交耐久性尚未确认时保留来源。外部文件已变化、占用或丢失时，MCP 返回逐文件状态，请先核对画布结果再重试。
- 跨画布移动先验证目标已持久化，再处理源画布。保留空位和收紧是源布局选项。复制与移动使用操作回执，重复提交可核对同一操作。撤销移动先恢复源侧文件、位置和分区，再移除目标。目标后续编辑会触发冲突。
- 目录锁只由当前持锁进程释放。异常后仅自动恢复身份明确且已退出的本机锁。处理损坏清单时，先把完整数据复制到新目录，再在副本上恢复。已有回退备份时，应使用与旧程序配套的数据备份。
- Windows 上文件内容会刷新再替换。断电耐久性受文件系统约束。正式升级和备份建议先保存并退出 AtlasDesk。

## 浏览器接口与 Agent

- HTTP 服务默认绑定 IPv4 loopback，校验 `Host` 和 `Origin`。浏览器使用 UI token，或由 Windows 启动票据换取本机会话。MCP 配置引用本机可执行文件和绑定的画布目录，运行凭据独立保存。
- 下表是主要入口。HTTP 路由以 `/api/v1` 为前缀，参数、响应和兼容路由以源码为准。

| 功能 | 入口 |
| --- | --- |
| 画布列表、改名、跨画布操作 | `/boards` 系列，浏览器请求用 `x-atlasdesk-board` 选择当前画布 |
| 画布读取、搜索与布局 | `GET /board`、`GET /board/search`、`POST /board/layout`、`/board/zone-groups` |
| 便签与托管文件 | `POST /nodes/markdown`、`POST /nodes/managed-file`、`/nodes/:id/markdown` |
| 回收站与便签版本 | `GET /board/trash`、`POST /board/trash/:id`、`GET /nodes/:id/markdown/versions`、`GET`／`POST /nodes/:id/markdown/versions/:versionId` |
| 文件打开、定位和改名 | `POST /nodes/:id/open-file`、`POST /nodes/:id/reveal-file`、`PUT /nodes/:id/filename` |
| 卡片预览 | `/assets/:assetId`、`/nodes/:id/file-preview/:assetId`、`/nodes/:id/markdown-preview` |
| Agent 连接 | `GET /agent-setup` 生成现用画布配置，附加画布首次连接前先在界面打开 |

- MCP 的六项布局与增量工具均只发一份 JSON 文本。`find_free_space` 和 `create_zone` 按矩形边界搜索，避开所有卡片与分区。后者在写队列内选址并提交。`move_zone` 按明确的成员关系平移，包含区外成员，不带走无归属的覆盖卡片。编组需显式选择整体移动。`arrange_board` 复用前端的 `planBoardArrangement`，按编组、分区和散卡装排。预览只返回数量，不改版本。所有写入检查预期版本。
- `check_overlap` 按横轴扫描，忽略自身分区和仅边缘接触，分区筛选包含跨区冲突。返回的 `pair` 依次给出 `a` 和 `b` 的类型。`changes_since` 从每个 BoardStore 成功提交后的内存记录读取，保留最近 64 次提交的对象 ID、对象类型、操作及版本，不保留历史正文。历史不足返回 `historyAvailable:false`，未来版本返回冲突。两者均使用绑定画布、版本和查询条件的游标。无磁盘格式变化。
- MCP 在初始化说明及工具描述中指引按需读取。连接提示调用 `revision({overview:true})`，按节点类型统计并返回未分区数量。可用 `zones:true` 同时获取分区目录，均只读取内存状态。轻量查询（`overview`、`zones`、`countOnly`、`compact` 为真或便签分页）只发一份 JSON 文本。未传新参数的旧客户端保持原协议。
- `search/list` 的紧凑页默认返回 10 个 ID 和名称、总数、版本及游标，可覆盖字段和页长。`snapshot({compact:true})` 等价于显式关闭四个开关，指定字段时按需开启相关元数据，明确传入的开关优先。`read_markdown` 的 `limit` 按 Unicode 码点计，游标绑定内容版本，版本变化后重新读取。
- MCP 的 `search` 和 `list` 返回轻量卡片索引，按稳定 ID 顺序分页。三个读接口均可通过 `fields` 投影卡片字段，游标绑定画布、revision、筛选条件和字段投影。`get` 读取单卡元数据，可同时读取 Markdown 原文。`read_markdown` 和 `read_image` 保留逐节点读取方式。无参 `snapshot` 保持 v0.4.4 投影，带参数时可按分区与页读取，默认跳过摘要和相关文件 I/O。显式关闭坐标、摘要、描述和图标并省略 `fields` 时，紧凑布局索引只通过 MCP 文本返回一份 JSON，卡片 ID 保持原样。
- `import_items` 从授权目录读取并移动文件，支持同时创建网址卡片。每批最多 200 项和 100 MiB 原始文件，Markdown 单个最多 128 KiB，图片最多 10 MiB，普通附件最多 25 MiB，PDF 可使用剩余批次额度。检查 `fileMoves` 中的 `moved`、`source-changed`、`source-missing`、`source-unavailable` 或 `managed-file-unavailable`。后几种状态表示卡片已保存而来源未被正常移走。
- `batch_arrange` 接收显式 `zoneOps` 和 `moves`，也可自动追加卡片和网格排版。计算在写入队列内进行，按最终状态校验成员归属。坐标为 World 坐标。显式移动省略 `zoneId` 保持归属，`null` 清除归属。`revision` 提供写入所需版本，冲突响应提供 `currentRevision`。`update_node` 和 `delete_node` 复用浏览器的节点写操作。编组由浏览器接口发起，跨画布操作也可由具备单独授权的完整管理连接发起。
- 导入校验真实路径、类型和链接数，拒绝范围外资源。网页预览只请求通过公网地址检查的站点，代理、限时和重定向规则在 [preview-network.ts](../server/src/media/preview-network.ts)。给 Agent 的网页和文件内容按数据处理。

### 操作历史

- 按画布保存 `operation-history.json`。UI 凭据保护 `GET /api/v1/board/history` 和 `POST /api/v1/board/history`；查询返回版本、操作 ID、来源、时间、影响数量和状态。布局补丁、文件名和便签正文保留在本机数据文件中。
- 每张画布保留最近最多 64 条操作，已保留记录总量上限为 2 MiB。移动、编组、修改分区和布局使用同一组几何校验。网页改名恢复用户标题，保留后续抓取的网页元数据。文件改名和便签编辑通过原有托管文件恢复日志执行。
- 执行操作前先保存历史意图，再用原有流程提交 `board.json`。恢复时只确认修订号和清单摘要均匹配的意图。失败、预览和空操作不登记历史。主清单保持原有格式，损坏的历史文件会提示管理界面不可读，画布仍可打开。
- 撤销重做执行时校验预期 revision 和受影响的字段。新增卡片占用原位置、分区关系变化或文件名冲突时拒绝整批回放。跨画布撤销从同一面板进入，继续使用双方画布的提交与恢复流程。

### 回收站与便签版本

- 每张画布用 `recovery/` 保存删除前的卡片、位置、分区和原始托管文件。删除后，常规检索、预览与 MCP 详情只查询当前清单。恢复校验删除记录 ID、画布 revision、原分区及文件目标；发生冲突时由用户选择原坐标散卡或同扩展名的新文件名。旧格式资源在仍被当前或回收站卡片引用时继续保留。
- 恢复日志先记录提交前后的清单 revision 和摘要，再将托管原件移到恢复目录或移回活动目录。主清单提交后完成记录，日志未清理时重启会重放。主清单未提交时将文件移回原处。永久清除在主清单提交后处理回收站原件、便签版本和相关正文历史；本机 UI 鉴权与独立确认均为必需。
- 每张便签保留最近 20 个在 AtlasDesk 内被替换的版本，包含精确 UTF-8 原文和纸张样式。列表仅返回元数据，按需读取一个版本的原文。便签恢复复用保存事务，将恢复前版本归档，并生成普通编辑历史。该机制不改变 `board.json` 的 schemaVersion。跨画布操作仍使用现有独立的撤销流程。

### 备份与恢复

- 恢复点使用 `backups/<UUID>/manifest.json`。完整恢复点的数据保存在该点的 `data/`。增量恢复点保存独立清单，同内容文件在 `backups/objects/` 按 SHA-256 只保存一次。清单记录生成版本、原因、时间、文件大小及 SHA-256；增量清单还记录本次写入的文件和字节数。逻辑路径映射为 `Board/`、已配置的 `Inbox/` 和设置文件。仅应用允许的画布目录与文件进入清单，运行凭据、临时上传、备份仓库及启动日志均排除。
- 手动和升级前备份通过目录锁排除并发写入。定期备份先进入 Inbox 导入队列，再暂停画布目录、跨画布提交与各画布写队列。多个画布的锁按画布 ID 顺序获取。直接写文件或增删文件造成清单变化时，备份失败并保留已有恢复点。
- 写入暂存目录后校验文件集合、哈希和画布清单，再将恢复点发布到仓库。发布后按时间应用保留数量和文件字节上限。在新目录恢复时重新校验，先写入同盘暂存目录，最后放入新建目标下的 `AtlasDesk-Data/`。清单、文件、设置和 Inbox 均独立于活动目录。
- 恢复阶段在副本中完成未清理的事务，并按复制后的文件时间戳更新完全匹配的托管文件戳。卡片 ID、便签内容版本、布局和文件内容保持一致。旧的跨画布撤销回执仍按原始文件戳校验，恢复后的文件可能触发冲突保护。
- 增量文件写入后先校验对象和画布清单，再发布恢复点。保留字节按完整备份与增量共享文件的实际保留量计算。回收共享目录时保留所有仍被恢复点引用的对象；仓库含不可读清单时暂停对象回收。
- `GET /api/v1/data-health` 和 `--data-health` 只读扫描。检查当前清单、引用文件、历史与回收站仍持有的原件，以及备份对象是否存在、大小是否符合清单。清单或事务状态不确定时，暂停该画布的疑似无主文件判定。完整哈希校验由恢复及 `--verify-backup` 执行。

### Agent 授权

- UI 凭据保护 `/api/v1/agent-access`，用于创建、查看、撤销授权及切换旧版连接。单独授权使用随机 256 位令牌，服务端按画布保存令牌摘要、范围及有效期。运行中的 MCP 连接在调用开始时检查有效性，写入在进入队列及提交前再次检查。备份保存旧版连接策略，恢复副本里重新签发单独授权。
- 对指定分区的授权，查询、计数、快照、重叠及布局预览使用可见对象计算。混合权限分区组的元数据不返回给受限连接，且这类连接不能修改混合组成员分区的边界。增量日志保留提交前后归属，进入或离开授权范围分别表现为新增或删除。分页游标绑定当前授权连接，正文游标另绑定卡片和正文版本。
- 单独授权按档位限制可调用工具，并在服务端处理对象 ID、正文开关、收件箱开关和目标画布。编辑档可调用 `write_markdown`。完整管理档只有在授权包括整张源画布、正文及指定目标时才能调用 `preview_transfer` 和 `transfer_cards`。旧版配置沿用原有工具入口和权限。永久清除继续使用经过确认的本机界面。

### MCP 成本设计约束

旧客户端配置提供完整工具集与 `--tool-set organize`。两档继续用同一画布及目录权限，完整配置和旧启动器沿用原 STDIO 握手。轻量整理隐藏六个非整理工具，直接调用会收到工具已禁用的错误。服务端仍按原规则校验版本、导入授权和目标对象。

UI 凭据保护 `GET /api/v1/agent-diagnostics` 和 `DELETE /api/v1/agent-diagnostics`，通过画布请求头隔离统计。服务记录活动连接和最近 32 个已关闭连接的聚合值。请求及响应按含 JSON-RPC 外层的紧凑 UTF-8 字节统计，省略通知、行结束符和本机 IPC 握手。连接内短时重复参数只保留临时摘要。上次失败后的同参重发、成功后的同参重复和服务端导入重试分别计数。导出只含进程内连接序号、已知操作名和聚合值。

从 v0.4.6 起，接口设计和每版验收遵循 [MCP Token 基准](MCP_TOKEN_BENCHMARK.md)。新能力先评估能否复用现有查询、投影和批处理。默认引导按需读取，保留旧调用契约。工具清单、重复注入的说明和客户端可见工具数均纳入成本评估。

- 固定结果的任务只返回必要字段、统计和版本。服务端完成筛选、计数与排版，不能因无关卡片增多要求 Agent 拉全板。分页必须有界，正文、描述、图标和二进制按需读取。
- 轻量模式只发送一份有效数据。需要保留双通道的旧接口单独测量。优先复用写入回执，冲突、超时或历史缺失时按影响范围复核。拒绝响应不得包含未授权数据。
- 诊断分开记录发现、请求、响应正文和完整结果，同时保留任务总调用数、分页、重试与全板读取次数。区分 UTF-8 字节、本地分词估算和客户端遥测。只保存脱敏统计，禁止为测量引入对外上传资料的依赖。

## 画布性能与验证

- 画布按视口范围挂载卡片。滚轮缩放以指针为锚点，使用 `requestAnimationFrame` 合并输入。低倍缩放进入总览，快速跨过阈值时延后切换卡片内容。
- 启动分批并行校验引用文件。外部文件变动扫描在后台完成，只将变化结果送入写入队列。浏览器用带 ETag 的条件请求同步画布，写入冲突会保留草稿或临时位置。
- PDF 首页和电子书封面按需生成。服务端复用有上限的预览线程和缓存。浏览器短期缓存已获取的图片和附件预览，画布图片可请求最长边为 768 像素的预览。托管原始字节仍按原样保存。
- 本地开发使用合成夹具或真实数据的隔离副本。性能回归从启动到画布出现计时，并记录拖动、缩放和预览的完成情况。1,980 张卡片、110 张预览同屏的开发验收结果见 [v0.4.4 更新说明](RELEASE_v0.4.4.md)。
- 维护时优先运行 [存储测试](../server/test/board-store.test.ts)、[MCP 测试](../server/test/mcp.test.ts)、[跨画布撤销](../tests/e2e/board-undo.spec.ts)、[托管文件](../tests/e2e/single-source-files.spec.ts) 和 [预览测试](../tests/e2e/card-previews.spec.ts)。更多规范见 [代码规范与测试策略](CODE_AND_TEST_STANDARDS.md)。
