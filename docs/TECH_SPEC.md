# AtlasDesk v0.2.1 技术规范

本文描述 v0.2.1 的实际行为。画布数据和布局校验见 [`shared/src/board.ts`](../shared/src/board.ts)，画布目录列表和浏览器路由的共享契约见 [`shared/src/index.ts`](../shared/src/index.ts)。开发与测试入口见 [README](../README.md#agent-接手开发)。

## 1. 范围与技术栈

- **客户端**用 React、Vite、Tailwind CSS，在本机 Chromium 系浏览器中运行。画布采用 DOM 节点与 CSS 变换，便签、链接继续使用原生的文本、焦点和链接交互。
- **服务端**用 Node.js 24 LTS、Fastify 5、Zod 4。生产环境由 Fastify 同源提供界面静态文件和浏览器接口。开发时 Vite 在 loopback 运行，代理同源的 `/api` 请求。Agent 通过 MCP TypeScript SDK 的 `stdio` 传输连接。
- **工程组织**用全栈 TypeScript 和 pnpm workspace。`shared` 提供 Zod 契约与可共享纯逻辑，禁止依赖浏览器或 Node.js 专属 API。`frontend` 和 `server` 通过 `@atlasdesk/shared` 导入。构建先生成共享包的 ESM 和类型声明，随后构建服务端与客户端。
- **用户可用功能**包括在同一便携目录新建和切换画布、平移、指针锚定缩放、编辑及导入 Markdown、导入图片、添加网页卡片，以及手动或通过 MCP 整理画布。便签与图片使用固定画框。分区支持拖框创建、整体移动、调整大小和删除。
- **离线边界**是首次安装和构建完成后，本地工作无需网络。资源、字体与 UI 文件随构建提供。联网添加链接时默认在后台获取网页预览，成功的标题、简介和图标保存在本机供离线重开。用户也可以主动刷新预览或只补全缺失图标。

版本基线与共享包结构见 [Node.js 发布周期](https://nodejs.org/en/about/previous-releases)、[Fastify LTS](https://fastify.dev/docs/latest/Reference/LTS/)、[Vite 启动要求](https://vite.dev/guide/)、[pnpm workspace](https://pnpm.io/workspaces) 和 [Zod API](https://zod.dev/api)。

## 2. 项目布局

```text
AtlasDesk/
├── .github/workflows/ci.yml
├── .gitignore
├── .node-version
├── LICENSE
├── README.md
├── package.json
├── pnpm-lock.yaml
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── eslint.config.mjs
├── prettier.config.mjs
├── vitest.config.ts
├── playwright.config.ts
├── tests/e2e/
├── docs/
│   ├── ARCHITECTURE_REVIEW.md
│   ├── TECH_SPEC.md
│   ├── CODE_AND_TEST_STANDARDS.md
│   └── MILESTONES.md
├── shared/
│   ├── package.json
│   ├── tsconfig.json
│   └── src/                  # schemas、几何和布局纯函数、公开入口
├── server/
│   ├── package.json
│   ├── tsconfig.json
│   ├── src/
│   │   ├── app.ts            # 测试可构建的 Fastify 实例
│   │   ├── main.ts           # 参数、目录锁、启动与关闭
│   │   ├── routes/           # HTTP 校验、授权、结果映射
│   │   ├── mcp/              # stdio 入口、本机 IPC、Agent 工具契约
│   │   ├── storage/          # 文件名映射、锁、原子替换与备份
│   │   └── media/            # 图片校验、Markdown 摘要、链接预览
│   └── test/                 # 隔离数据目录的集成测试
└── frontend/
    ├── package.json
    ├── tsconfig.json
    ├── vite.config.ts
    ├── index.html
    └── src/
        ├── api/              # HTTP 与条件读取
        ├── canvas/           # 视口交互、可见性、动画
        ├── media/            # 图片、链接和附件卡片
        └── notes/            # Markdown 卡片和编辑器
```

运行时数据根由启动参数 `--data-dir` 指定，位于工作区和前端静态目录之外。启动时同时检查指定路径与解析后的真实路径。`--init` 仅允许在空数据目录中显式初始化，正常启动要求默认画布的 `board.json` 已存在。Windows 便携启动器使用应用目录同级的 `AtlasDesk-Data/Board/`，并把 `AtlasDesk-Data/Inbox/` 作为共享收件目录。

```text
<dataDir>/
├── board.json
├── board.json.bak            # 最近一次替换前的已提交画布
├── notes/<contentId>.md      # 不可变的完整 UTF-8 Markdown
├── assets/<assetId>.<ext>    # 不可变的图片、图标和附件
├── exports/                 # 手动导出生成的独立副本
├── .atlasdesk.lock/          # 默认画布的进程级排他锁和本机连接信息
└── boards/
    └── <boardId>/
        ├── title.json           # { id, title }，id 与目录 UUID 一致
        ├── board.json           # 此主题画布的清单与 revision
        ├── board.json.bak       # 此主题画布的独立备份（提交后生成）
        ├── notes/
        ├── assets/
        ├── exports/
        └── .atlasdesk.lock/     # 此画布打开期间持有的锁
```

`.bak` 保存本次提交前的 `board.json`。首次创建空画布后，第一次业务提交即可生成备份。提交中断时，主文件与备份可能是同一版本。根目录、`notes/` 和 `assets/` 可暂存原子写入所需的同目录临时文件。

原有根目录中的 `board.json` 和附件原地保留，作为「默认画布」。主题画布使用服务端生成的 UUID 命名目录，在 `boards/` 下的临时目录初始化后通过重命名发布，标题允许重名。每张画布独立保存清单、文件、revision 和布局上限。切换画布时按需打开并复用该画布的 `BoardStore`，退出服务时统一关闭。换电脑时先退出 AtlasDesk，再一起复制应用目录和整个 `AtlasDesk-Data/`（含所有画布及收件目录）。实现见 [`board-library.ts`](../server/src/storage/board-library.ts)。

## 3. 核心领域模型

以下为结构摘录，完整约束与引用校验以 Zod 实现为准。

```ts
import { z } from 'zod';

const Id = z.uuidv4().regex(/^[0-9a-f-]{36}$/);
const AssetRef = z.strictObject({
  id: Id,
  ext: z.enum(['png', 'jpg', 'webp']),
});
const Revision = z.int().nonnegative();
const Axis = z.number().min(-1_000_000).max(1_000_000);
const Size = z.number().positive().max(20_000);
const Label = z.string().trim().min(1).max(80);
const HttpUrl = z.url({ protocol: /^https?$/ }).max(2048);
const FileName = z.string().min(1).max(255).regex(/^[^\\/:*?"<>|\u0000-\u001f]+$/);

const Box = z.strictObject({ x: Axis, y: Axis, width: Size, height: Size });
const NodeBase = Box.extend({ id: Id, zoneId: Id.nullable() });

export const Zone = Box.extend({ id: Id, title: Label });

export const MarkdownNode = NodeBase.extend({
  kind: z.literal('markdown'),
  contentId: Id,
  name: FileName.optional(),
  appearance: z.enum(['paper', 'ruled', 'grid']).optional(),
});

export const ImageNode = NodeBase.extend({
  kind: z.literal('image'),
  asset: AssetRef,
  name: FileName.optional(),
});

export const LinkNode = NodeBase.extend({
  kind: z.literal('link'),
  url: HttpUrl,
  title: z.string().trim().min(1).max(160).nullable(),
  description: z.string().trim().min(1).max(240).optional(),
  favicon: AssetRef.nullable(),
});

export const FileNode = NodeBase.extend({
  kind: z.literal('file'),
  name: z.string().min(1).max(255).regex(/^[^\\/:]+$/),
  bytes: z.int().nonnegative().max(25 * 1024 * 1024),
  asset: z.strictObject({ id: Id, ext: z.literal('bin') }),
});

export const CanvasNode = z.discriminatedUnion('kind', [
  MarkdownNode,
  ImageNode,
  LinkNode,
  FileNode,
]);

export const BoardState = z.strictObject({
  schemaVersion: z.literal(1),
  boardId: Id,
  revision: Revision,
  nodes: z.array(CanvasNode).max(2_000),
  zones: z.array(Zone).max(128),
});

export type BoardState = z.infer<typeof BoardState>;
```

- `schemaVersion` 是磁盘格式版本，v0.2.1 继续使用 `1`。`revision` 是单张画布的提交号，从 `0` 开始，每次有效提交加 `1`。每张画布最多 `2,000` 个节点和 `128` 个 Zone。节点是否属于 Zone 不影响计数。
- `node.id` 与 `zone.id` 分别全板唯一，使用小写 UUIDv4。浏览器创建时提供节点 ID，MCP 导入时由服务端分配。`boardId`、`contentId` 和 `asset.id` 由服务端生成。文件引用只由服务端创建。同一个资产 ID 只能对应一种 `ext`。
- 文件节点在现有 v1 画布中增补一种节点类型。现有画布可直接打开。旧版可执行程序会拒绝打开含新附件节点的画布。
- `x/y` 是节点或 Zone 左上角在 World 中的位置，向右、向下为正。新建 Markdown、图片、链接画框分别为 `320×220`、`360×240`、`336×152`，图片在画框内按比例适配。旧链接画框使用紧凑样式并保留原尺寸。Zone 渲染在节点下方，节点按 `nodes` 数组顺序叠放。
- 一个节点最多属于一个 Zone。`zoneId: null` 表示无分组。磁盘与批量接口以 `zoneId` 保存归属，允许分区重叠及成员几何越界。浏览器的拖框、缩放、整体移动与单卡拖拽按照第 6 节生成显式布局批次。
- `HttpUrl` 是 URL 形状校验。服务端随后以 WHATWG URL 解析，拒绝用户名、密码以及非默认端口，将规范化结果保存并重新校验长度。卡片可以保留链接锚点，对外拉取时移除锚点。连接前仍需执行第 7 节的网络策略。

## 4. 持久化与目录边界

1. 打开画布时先规范化数据路径，再对画布目录独占创建 `.atlasdesk.lock/` 并记录运行标识。正常退出时释放锁。可识别且已失效的同机锁会自动归档。旧格式或归属无法确认的锁按 [README 的恢复流程](../README.md#本地数据与恢复) 处理。首版在本地 NTFS 验证，网络盘、同步盘和服务运行期间编辑数据文件超出支持范围。
2. 读取先判 `schemaVersion`，再校验 JSON 结构、领域规则及所有引用文件。缺失或损坏时保留磁盘数据并报告原因。不能读出有效主文件时，确认服务已停止、备份与引用有效，将完整数据复制到新位置。副本排除运行锁，再把副本内的 `.bak` 恢复成 `board.json`。保留原目录用于排查。未知格式直接拒绝打开。
3. 每张已打开的画布有独立的提交队列，浏览器与该画布的 MCP 共享队列。路由可以在队列外解析输入、下载或解码，用户修改进入队列后重新验证 `expectedRevision`、节点引用和候选状态。Markdown 创建或正文变化时分配新 `contentId`，新图片与变更后的图标使用新资产 ID。追加资源先完成，再将当前已验证的画布写成 `board.json.bak`，最后原子替换 `board.json`。最后一步成功且完成支持的刷新后，才发布内存状态并返回成功。读取始终使用上一次发布的不可变状态。
4. 原子替换使用目标同目录的唯一临时文件，独占打开，完整写入，调用文件句柄 `sync()` 后关闭，再 `rename`。在平台支持时刷新父目录元数据。Windows 上对文件占用做有界重试，最多额外尝试两次。禁止先删除目标文件或直接覆盖写。替换之前失败保留旧状态，未提交的资源可形成孤立文件。替换后发生不可判定的持久化错误时，返回 `COMMIT_UNCERTAIN`，暂停写入，从磁盘重新校验当前状态供读取，必要时拒绝读取，直到重启或恢复。进程崩溃和断电须区分，文件夹仍需单独备份。
5. 任何路径只由规范化根、固定子目录、服务端生成的 ID、白名单扩展名拼接。固定子目录和现有目标用 `lstat` 拒绝符号链接、junction 与特殊文件，普通文件链接数必须为 `1`。校验 `realpath` 后用平台对应的 `path.relative`、绝对路径判断和路径段边界验证归属。创建新文件前先验证其已存在的父目录，使用独占创建。对路由参数只使用框架解码后的值做一次 UUID 校验。客户端文件名、路径分隔符、驱动器或 UNC 表示均不能进入映射。此方案要求本机目录受信任并有适当的 OS 权限。
6. 删除节点只变更它所属画布的清单。已经捕获的快照仍能使用不可变引用。程序保留历史、孤立资源及备份所需文件。备份前正常关闭服务，再复制包含 `boards/` 的整个数据目录。便携版整机迁移使用第 2 节的目录范围。

文件操作的原语和平台语义见 [Node.js 文件系统文档](https://nodejs.org/api/fs.html)。

## 5. 浏览器内部接口与 Agent MCP

### 通用约定

- API 基址默认为 `http://127.0.0.1:47321/api/v1`，可用 `--port` 改端口。生产仅监听 `127.0.0.1`。校验传入 `Host` 为明确配置的 `127.0.0.1:port`，不信任转发头。有 `Origin` 时必须精确匹配允许的 UI origin，拒绝 `null`。开发代理的来源和 Host 也须明确配置，前后端均禁用 CORS 和外部监听。
- 浏览器的画布接口接受 `Authorization: Bearer <UI token>` 或 Windows 启动器建立的 UI 会话。源码启动时手动输入终端提供的 token，只在当前页面内存中保存。Windows 启动器使用一次性票据换取 `HttpOnly`、`Secure`、`SameSite=Strict` 的会话 Cookie，前端打开时移除地址中的票据片段。服务重启后重新授权。相关实现见 [`ui-session.ts`](../server/src/routes/ui-session.ts)。
- 单画布路由用 `X-AtlasDesk-Board: <boardId>` 指定目标，省略时使用默认画布。无效 UUID 返回 `422`，未知画布返回 `404`。画布列表和创建操作面向整个画布库。浏览器只将上次选择的画布 ID 存入 `localStorage`，切换时为该画布重建轮询、ETag 和内容缓存。
- JSON 请求体用共享 Zod 契约校验并拒绝未知字段。修改现有画布清单的显式请求必须提供该画布的 `expectedRevision`。冲突或连接中断时先读当前画布，再按原操作核对结果。新建画布、导出文件和补全图标排队不使用现有画布的 revision。
- 通用画布写入响应 `MutationResult` 为 `{ "revision": 43, "changed": true }`，附加字段按下表。鉴权先于条件校验，认证后的画布接口使用 `Cache-Control: private, no-store`。MCP 内容工具限制在绑定画布和授权的导入根内。UI 的 `/agent-setup` 包含连接所需的本机启动路径。

| 方法与路由 | 权限 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| `GET /health` | 本机，无 token | 无 | `200 { status: "ok" }`，仅当就绪，存储不可用时返回 `503` |
| `GET /boards` | UI | 无 | `200 { defaultBoardId, boards: [{ id, title }] }`，列表含默认画布 |
| `POST /boards` | UI | `{ title }`，去除首尾空白后为 1–80 字符 | `201 { id, title }`，新画布初始 revision 为 `0` |
| `GET /board` | UI | 可选 `If-None-Match` | `200 BoardState`，带 `ETag: "<boardId>.<revision>"`。匹配时 `304` 无响应体，仍返回 ETag |
| `GET /agent-setup` | UI | 无 | `200 { name, command, args, fileImportEnabled }`，返回当前画布的 `stdio` 启动参数和文件导入状态 |
| `POST /nodes/markdown` | UI | `{ expectedRevision, id, x, y, markdown, name?, appearance? }` | `201 MutationResult & { node: MarkdownNode }` |
| `GET /nodes/:id/markdown` | UI | 节点 UUID | `200 { contentId, markdown }`，对应本次读取捕获的画布版本 |
| `PUT /nodes/:id/markdown` | UI | `{ expectedRevision, markdown, appearance? }` | `200 MutationResult & { node: MarkdownNode }`。正文相同且版本匹配时不新建文件 |
| `POST /nodes/image` | UI | `multipart/form-data`。依次为 `meta` 文本字段（JSON `{ expectedRevision, id, x, y, name? }`）和单个二进制 `file` | `201 MutationResult & { node: ImageNode }` |
| `GET /assets/:assetId` | UI | 画布当前引用的资产 UUID | `200` 二进制和 `X-Content-Type-Options: nosniff`。普通附件使用 `application/octet-stream` 和 `Content-Disposition: attachment`。 |
| `POST /nodes/link` | UI | `{ expectedRevision, id, x, y, url }` | `201 MutationResult & { node: LinkNode }`，初始 `title`、`favicon` 均为 `null` |
| `POST /nodes/:id/refresh-preview` | UI | `{ expectedRevision, requested?: true }` | `200 MutationResult & { node: LinkNode, outcome: "disabled" \| "unavailable" \| "unchanged" \| "updated" }` |
| `DELETE /nodes/:id` | UI | `{ expectedRevision }` JSON | `200 MutationResult`，节点从清单移除 |
| `POST /nodes/:id/export` | UI | 无 | `201 { name }`，将已保存的 Markdown 或图片发布到 `exports/`，同名加编号 |
| `POST /nodes/:id/reveal-file` | UI | 无 | Windows 上验证文件节点当前引用的资产并在资源管理器选中，成功返回 `204` |
| `POST /board/layout` | UI | `BatchArrangeRequest`，见下文 | `200 MutationResult`，整个批次一次提交 |
| `POST /board/retry-icons` | UI | 无 | `202 { queued, missing }`，分别为新排队数和该画布当前缺失图标的链接数。预览成功后由画布轮询拿到新 revision |

- `id`、`x`、`y`、`url` 分别使用第 3 节的约束。`markdown` 必须是字符串，允许 `""`，以 UTF-8 字节计最多 `128 KiB`。JSON 请求体上限 `1 MiB`，磁盘 `board.json` 上限 `8 MiB`，操作超出画布容量时返回 `422 BOARD_LIMIT_EXCEEDED`。
- 图片最多 `10 MiB` 输入，最多 `16,000,000` 像素，接受可解码的静态 PNG、JPEG、WebP。用受限配置的 `sharp` 解码并重编码，丢弃嵌入元数据，保存的图片同样受 `10 MiB` 限制。忽略上传文件名和客户端 MIME 判断，拒绝 SVG、动图和损坏数据。上传请求只允许两个上述 part，解码并发为 `2`。前端用认证 Fetch 获取本地资源，创建并在替换、卸载时撤销 `blob:` URL。
- 错误 JSON 为 `{ "error": { "code": "REVISION_CONFLICT", "message": "Board revision has changed", "currentRevision": 43 } }`。`currentRevision` 在 `REVISION_CONFLICT` 中必填，其他错误返回 `code` 与 `message`。

| HTTP | 错误码与触发条件 |
| --- | --- |
| `400` | `BAD_REQUEST`，JSON 或 multipart 格式损坏 |
| `401` | `UNAUTHENTICATED`，凭据缺失、无效或已过期，带 `WWW-Authenticate: Bearer` |
| `403` | `FORBIDDEN`，权限、Host 或 Origin 不匹配 |
| `404` | `NOT_FOUND`，路由目标节点或资产不存在，或节点类型不匹配 |
| `409` | `REVISION_CONFLICT`，提交版本过期。`ID_EXISTS`，创建使用了已存在的 ID |
| `413` | `PAYLOAD_TOO_LARGE`，请求体、便签或媒体大小超过限制 |
| `415` | `UNSUPPORTED_MEDIA`，请求媒体类型或上传内容格式不支持 |
| `422` | `VALIDATION_ERROR`、`BOARD_LIMIT_EXCEEDED`，结构、业务规则、引用或图片解码失败 |
| `500` | `INTERNAL_ERROR`，非预期内部故障 |
| `503` | `STORAGE_UNAVAILABLE`、`COMMIT_UNCERTAIN` 或 `BUSY`，存储异常或处理容量已满 |

### MCP 连接与权限

启动 AtlasDesk，在浏览器选中目标画布并打开「连接 Agent」。从源码构建时，MCP 的启动形式为 `node server/dist/mcp/main.js --data-dir <所选画布目录>`。默认画布目录是数据根，其他画布使用 `boards/<boardId>/`。附加画布需要在本次服务启动后先由 UI 打开，以建立该画布的 MCP 连接。适配器从运行锁内读取连接信息，使用 Windows 命名管道或 Unix 域套接字接入当前服务。管道地址和内部连接凭据在打开时生成。MCP 进程的 stdout 保留给协议消息。UI 与绑定到同一画布的 MCP 共用提交队列和 revision。

「连接 Agent」窗口通过已认证的浏览器接口读取所选画布的 MCP 启动配置，按画布 ID 生成稳定服务名。连接指令和 JSON 仅包含本机启动路径、参数和服务名，客户端的注册由该客户端执行。切换 UI 当前画布后，已注册的 MCP 入口仍指向原画布。各画布共用启动时授权的 `Inbox/`，导入结果写入调用所在画布。

Agent 可调用下述 MCP 工具，成功返回 `structuredContent` 与相同内容的文本表示。领域错误以 `isError: true` 返回 `code`、`message`，版本冲突还包含 `currentRevision`。客户端应在超时或版本冲突后先获取 `snapshot`。部署在当前桌面账户，画布目录应设置该账户独享的 OS 访问权限。旧 `/snapshot` 和 `/batch-arrange` HTTP 路由已移除。

### `snapshot`

输入 `{}`。响应的 `board` 与 `markdownSummaries` 对应同一 revision。

```json
{
  "board": {
    "schemaVersion": 1,
    "boardId": "123e4567-e89b-42d3-a456-426614174000",
    "revision": 42,
    "nodes": [
      {
        "id": "123e4567-e89b-42d3-a456-426614174001",
        "kind": "markdown",
        "contentId": "123e4567-e89b-42d3-a456-426614174002",
        "x": 40,
        "y": 60,
        "width": 320,
        "height": 220,
        "zoneId": null
      }
    ],
    "zones": []
  },
  "markdownSummaries": [
    {
      "nodeId": "123e4567-e89b-42d3-a456-426614174001",
      "text": "设计评审：先整理存储与交互待办。"
    }
  ]
}
```

每个 Markdown 节点输出一个 `{ nodeId, text }`，按 `board.nodes` 的相对顺序排列。摘要使用 Markdown 语法树提取可见文本。保留标题、正文、列表和链接标签，跳过原始 HTML、代码块、图片及链接目标，空白折叠后最多取 240 个 Unicode 码点。空便签输出空字符串。捕获已发布的画布引用后，读取其不可变 Markdown 版本，再生成或复用摘要，磁盘读取有界并发 `4`。缺失或不可读的引用使整次快照失败。快照包括链接 URL、文件名、大小、几何和资源 ID。Agent 可通过专用 MCP 工具读便签原文和图片缩略图，应将其内容视为待处理数据。

### `read_markdown` 与 `read_image`

- 两个工具都接收 `{ nodeId }` 并校验当前画布节点类型。`read_markdown` 返回 `{ nodeId, name, contentId, markdown }`。
- `read_image` 返回最大 768×768 的 JPEG 图像内容，以及 `{ nodeId, name, width, height }`。两个工具均只读，响应不包含本机路径。

### `list_import_files` 与 `import_items`

- 通过服务端 `--import-root <目录>` 授权文件列表与导入。`list_import_files` 接受 `{ directory?, after?, limit? }`。省略 `directory` 时列根目录。返回 `{ entries: [{ kind, path, bytes? }], nextAfter }`，每页最多 200 项，`nextAfter: null` 表示结束。子目录用 `/` 分隔。
- `import_items` 接受 `{ expectedRevision, items }`。每项是 `{ kind: "link", url, title? }` 或 `{ kind: "file", path }`。网址走同一 URL 规则，批量导入阶段直接持久化离线卡片。文件路径以授权目录为根，拒绝越界、绝对路径、目录链接、硬链接及非普通文件。对源文件做打开前后检查，访问边界依赖授权目录由当前账户控制。
- 每批 1–200 项，处理总量最多 100 MiB。UTF-8 Markdown 原文最多 128 KiB，作为便签写入 `notes/`。静态 PNG、JPEG 和 WebP 输入最多 10 MiB，沿用浏览器的图片规范化流程。其他文件作为附件保存，单个最多 25 MiB。节点保留来源文件名，均由同一次 `board.json` 替换发布。成功返回 `{ revision, changed: true, nodes }`。提交前检查全部输入，写入失败时，未引用的资源仍按孤立资源处理。

### `batch_arrange`

```json
{
  "expectedRevision": 42,
  "zoneOps": [
    {
      "op": "upsert",
      "zone": {
        "id": "123e4567-e89b-42d3-a456-426614174003",
        "title": "设计任务",
        "x": 100,
        "y": 160,
        "width": 560,
        "height": 480
      }
    }
  ],
  "moves": [
    {
      "nodeId": "123e4567-e89b-42d3-a456-426614174001",
      "x": 140,
      "y": 220,
      "zoneId": "123e4567-e89b-42d3-a456-426614174003"
    }
  ]
}
```

成功响应为 `{ "revision": 43, "changed": true }`。细则如下。

- `zoneOps` 和 `moves` 都必填，至少一项非空。每批最多 `128` 个 Zone 操作和 `2,000` 个节点操作，且同类 ID 各自不得重复。Zone 操作为 `{ op: 'upsert', zone: Zone }` 或 `{ op: 'delete', zoneId: Id }`。`upsert` 全量提供 Zone，同 ID 更新原 Zone。`delete` 要求目标已存在。
- 每个 `move` 必须有 `nodeId` 和成对的 `x/y` 绝对 World 坐标。省略 `zoneId` 表示保留分组，`null` 表示移出组。仅变更分组时传原坐标。成员可以加入同一批新建的 Zone。删除含成员的 Zone 时，同批为所有成员转组或置空。未知节点、未知 Zone、重复指令或最终悬挂引用均使全批返回 `422`。
- 批次按最终状态验证。依次构造 Zone 结果和节点结果，校验所有引用、边界与上限，通过后一次提交。候选与当前状态相同时返回 `{ revision, changed: false }`。`VALIDATION_ERROR` 在 UI 接口映射为 HTTP `422`，MCP 作为工具错误返回。

## 6. 画布交互与同步

视口以容器局部 CSS px 表示，World 单位在 `zoom = 1` 时等于一个 CSS px。由 `getBoundingClientRect()` 减去容器左上角，将指针的 `clientX/clientY` 转成局部坐标。视口外层不做旋转或缩放，内部变换层以左上角为原点。`devicePixelRatio` 仅涉及物理像素绘制，与本 MVP 的 DOM 坐标换算无关。

```text
screen = world * zoom + offset
world = (screen - offset) / zoom
anchorWorld = (pointer - oldOffset) / oldZoom
newZoom = clamp(requestedZoom, 0.1, 4)
newOffset = pointer - anchorWorld * newZoom
```

- CSS 在同一视口层应用 `translate(offset) scale(zoom)`。拖动寻址保留最初抓取点的 World 偏移。使用 Pointer Capture 处理画布外放手及取消事件。图片拖放与粘贴坐标使用同一 `screenToWorld`。从编辑器发起的粘贴让编辑器处理，画布有焦点时优先处理剪贴板图片，其次是单个可识别 URL。
- 网格对齐将手动放置和拖拽的节点位置吸附到 32 个 World 单位。网页简化节点继续显示本地图标或站点首字母。
- 用 `requestAnimationFrame` 合并指针和滚轮输入。将视口逆变换为 World 可见矩形，扩展约 `128` CSS px 的出血区域，在 `2,000` 节点上限内线性检查可见性。仅挂载相交节点，编辑、拖拽中的节点保持挂载。缩放低于 `0.35` 时使用简化节点，图片及原文只在需要时加载。节点和视口状态拆开，避免每帧重渲染 Markdown。
- 界面可见时每 `750 ms` 发一次 `GET /board` 条件请求（上一次完成后才调度）。页面恢复可见和本地提交成功时立即刷新，隐藏时暂停定时刷新。失败退避上限 `8 s`，显示连接或权限状态。只应用最新已读取的 revision，使用写入响应的 revision 作为刷新下限。重启导致 `401` 时清空凭据、画布缓存与 ETag，重新授权后全量读取。便签原文以返回的 `contentId` 与当前节点引用比对，丢弃过时响应。
- Agent 整理提交后，下一次条件 GET 取得新画布。按相同 `id` 比对前后 World 坐标，只对仍可见且位置变化的节点做约 `220 ms` 的 transform 过渡。视口层继续独立响应平移缩放。用户开启 `prefers-reduced-motion` 时直接更新。连续更新从当前画面位置平滑过渡到最新目标。
- Markdown 在双击后进入编辑，输入即时更新本地预览，点保存才持久化。拖动只在放手时写入。拖拽或编辑保留开始时的 `expectedRevision`，服务端版本变化时保留草稿或临时坐标。收到 `409` 后刷新并显示冲突，用户可选择放弃，或对照最新内容再保存。每个标签页串行发起写入。

### 分区手动编辑

- **创建。** 点击「新建分区」进入拖框模式，可从任意角开始。拖动时显示矩形、预选卡片高亮和数量。松手后填写名称并确认。仅吸纳中心落在矩形内且尚未分组的卡片，边界计入范围。
- **调整大小。** 选中分区后显示四边和四角共八个手柄。移动指定边界，另一侧保持原位。启用网格时对齐到网格。扩大时吸纳覆盖到的未分组卡片，缩小时为已越界的现有成员清除 `zoneId`。调整大小保持卡片坐标，其他分区的成员归属不变。
- **移动与单卡拖放。** 拖分区标题栏会让分区与所有成员平移同一 World 偏移，视野外成员也参与。拖单张卡片时，高亮候选分区并提示松手后的归属变化。松手以卡片中心判断归属，开启网格时用吸附后的位置。重叠时优先保留仍命中的原分区，否则选择命中的最上层分区。移出所有分区时清空归属。
- **删除与提交。** 删除需确认。移除 Zone 与清空成员 `zoneId` 在同一批次完成，卡片留在原位置。浏览器把分区操作和节点操作一起提交给 `/board/layout`，revision 冲突时刷新后由用户重新确认或重试。MCP 使用同一批量契约，成员归属由显式 `moves` 决定。

手柄几何与卡片归属分别在 [`zone-geometry.ts`](../frontend/src/canvas/zone-geometry.ts) 和 [`arrangement.ts`](../frontend/src/canvas/arrangement.ts)，交互回归见 [`canvas.spec.ts`](../tests/e2e/canvas.spec.ts)。

相关浏览器行为见 [MDN 条件请求](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Conditional_requests)、[安全上下文](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts) 和 [减少动态效果偏好](https://developer.mozilla.org/en-US/docs/Web/CSS/@media/prefers-reduced-motion)。

## 7. 链接预览与内容边界

1. 粘贴或通过 MCP 导入 URL 后，先提交可点击的卡片，再按画布排队获取预览。`--disable-auto-link-preview` 可关闭新链接的后台抓取。已有卡片可用「刷新预览」重新获取单条标题、简介和图标，或用「补全图标」为当前画布缺失图标的链接批量排队。队列按节点 ID 去重，处理前复查节点、URL 和图标是否仍符合条件，写入前再核对节点及 URL。
2. 成功获得的标题、简介和图标引用写入相应 `board.json`，图标转为 PNG 保存在这张画布的 `assets/`。重开时读取本地缓存。失败或断网时保留已保存的预览，图标缺失时显示站点首字母。缩小到简化卡片后仍显示本站图标或字母。
3. 配置 Windows 系统代理解析器时，整个预览限时 `16 s`，网页阶段最多 `9 s`。其他平台分别为 `8 s` 和 `5 s`。网页解析器确认 `<head>` 已结束后即可停止读取正文，为图标阶段留出时间。若网页阶段超时且总限时尚未耗尽，尝试原始站点的 `/favicon.ico`。
4. HTML 只接收 `text/html`，最多取前 `256 KiB`。从标题区提取标题、简介和图标声明，最多尝试四个声明的图标及 `/favicon.ico` 回退。图标正文最多 `256 KiB`。静态 PNG、JPEG、WebP、受支持的 ICO 帧及仅含受限静态图元的 SVG 可转存为本地 PNG。gzip 和 Brotli 解码受输入和输出的字节上限约束。一次预览共用最多两次重定向，整个服务最多同时处理两次预览。
5. 网页、每个图标和每次重定向均校验协议、端口、域名和 A/AAAA 结果。图标可来自网页声明的公网 CDN，单个图标的重定向须保持其初始来源。只连接验证通过的公开单播地址，直连核对实际对端。Windows 选出 HTTP(S) 代理时，经代理访问固定的 Google Public DNS HTTPS 接口解析域名，再对图标或网页的已验证 IP 建立 CONNECT。目标网站原域名用于 Host 和 TLS 校验。抓取仅用 GET，省略 Cookie、认证头和 Referer。
6. UI 标题和摘要按纯文本呈现。Markdown 渲染禁用原始 HTML 和图片嵌入，链接只接受 HTTP(S) 并使用 `noopener noreferrer`。生产 CSP 限制脚本、API 连接和图片来源，图片仅允许本站与受控 `blob:`，禁用 frame、对象插件及第三方资源嵌入。

抓取和排队实现见 [`link-preview.ts`](../server/src/media/link-preview.ts) 与 [`preview-queue.ts`](../server/src/media/preview-queue.ts)。

地址和重定向防护依据 [OWASP SSRF 防护指南](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)、[IANA IPv4 特殊地址表](https://www.iana.org/assignments/iana-ipv4-special-registry)、[IANA IPv6 特殊地址表](https://www.iana.org/assignments/iana-ipv6-special-registry)。图片输入限制参见 [sharp 输入配置](https://sharp.pixelplumbing.com/api-constructor/)。
