# AtlasDesk MVP 技术规范

状态为待确认。本文中的 Zod 代码块是数据契约草案，目录树是规划结构。

## 1. 范围与技术栈

- **客户端**用 React、Vite、Tailwind CSS，在本机 Chromium 系浏览器中运行。画布采用 DOM 节点与 CSS 变换，便签、链接继续使用原生的文本、焦点和链接交互。
- **服务端**用 Node.js 24 LTS、Fastify 5、Zod 4。生产环境由 Fastify 同源提供界面静态文件和 API。开发时 Vite 在 loopback 运行，代理同源的 `/api` 请求。
- **工程组织**用全栈 TypeScript 和 pnpm workspace。`shared` 提供 Zod 契约与可共享纯逻辑，禁止依赖浏览器或 Node.js 专属 API。`frontend` 和 `server` 通过 `@atlasdesk/shared` 导入。构建先生成共享包的 ESM 和类型声明，随后构建服务端与客户端。
- **用户可用功能**包括平移、指针锚定缩放、拖动、删除、Markdown 便签双击编辑和实时预览、图片粘贴和拖放、链接卡片与可选元数据、Zone 分组及 Agent 批量整理。MVP 的图片与便签使用固定画框，Zone 使用一个可任意摆放的矩形，暂缓尺寸调节控件。用户可通过 Agent 契约创建、修改和删除 Zone。
- **离线边界**是首次安装和构建完成后，本地工作无需网络。资源、字体与 UI 文件随构建提供。卡片点击会打开目标网页，元数据预览默认关闭。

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
│   │   ├── board/            # 读取、编辑与 arrangeBoard 应用服务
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
        └── nodes/            # 三类节点及编辑器
```

运行时数据目录由启动参数 `--data-dir` 指定，位于工作区和前端静态目录之外。启动时同时检查指定路径与解析后的真实路径。`--init` 仅允许在空数据目录中显式初始化，正常启动要求 `board.json` 已存在。

```text
<dataDir>/
├── board.json
├── board.json.bak            # 最近一次替换前的已提交画布
├── notes/<contentId>.md      # 不可变的完整 UTF-8 Markdown
├── assets/<assetId>.<ext>    # 不可变的图片和本地化图标
└── .atlasdesk.lock/          # 服务持有的进程级排他锁
```

`.bak` 保存本次提交前的 `board.json`。首次创建空画布后，第一次业务提交即可生成备份。提交中断时，主文件与备份可能是同一版本。根目录、`notes/` 和 `assets/` 可暂存原子写入所需的同目录临时文件。

## 3. 核心领域模型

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

const Box = z.strictObject({ x: Axis, y: Axis, width: Size, height: Size });
const NodeBase = Box.extend({ id: Id, zoneId: Id.nullable() });

export const Zone = Box.extend({ id: Id, title: Label });

export const MarkdownNode = NodeBase.extend({
  kind: z.literal('markdown'),
  contentId: Id,
});

export const ImageNode = NodeBase.extend({
  kind: z.literal('image'),
  asset: AssetRef,
});

export const LinkNode = NodeBase.extend({
  kind: z.literal('link'),
  url: HttpUrl,
  title: z.string().trim().min(1).max(160).nullable(),
  favicon: AssetRef.nullable(),
});

export const CanvasNode = z.discriminatedUnion('kind', [
  MarkdownNode,
  ImageNode,
  LinkNode,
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

- `schemaVersion` 是磁盘格式版本。`revision` 是整个画布的提交号，从 `0` 开始。一次有效修改加 `1`，空操作保留当前 revision。任何写入还需通过领域规则和文件引用校验。
- `node.id` 与 `zone.id` 分别全板唯一，创建时由调用者提供小写 UUIDv4，界面可用 `crypto.randomUUID()`。`boardId`、`contentId` 和 `asset.id` 由服务端生成。文件引用不接受客户端赋值。同一个资产 ID 只能对应一种 `ext`。
- `x/y` 是节点或 Zone 左上角在 World 中的位置，向右、向下为正。新建 Markdown、图片、链接画框分别为 `320×220`、`360×240`、`320×112`，图片在画框内按比例适配。Zone 渲染在节点下方，节点按 `nodes` 数组顺序叠放。
- 一个节点最多属于一个 Zone。`zoneId: null` 表示无分组。成员关系由 `zoneId` 显式提供，几何越界和相互重叠允许出现。移动 Zone 只改变 Zone 自身位置。需要同时移动成员时，将成员移动放进同一批次。
- `HttpUrl` 是 URL 形状校验。服务端随后以 WHATWG URL 解析，拒绝用户名、密码以及非默认端口，将规范化结果保存并重新校验长度。卡片可以保留链接锚点，对外拉取时移除锚点。连接前仍需执行第 7 节的网络策略。

## 4. 持久化与目录边界

1. 启动时先将 `dataDir` 规范化为真实路径，再利用独占创建 `.atlasdesk.lock/` 取得目录锁并记录运行标识。正常退出时释放自身持有的锁。发现遗留锁则拒绝启动，确认原进程已结束后，由用户依 README 指引离线处理。首版在本地 NTFS 验证，网络盘、同步盘和服务运行期间编辑数据文件超出支持范围。
2. 读取先判 `schemaVersion`，再校验 JSON 结构、领域规则及所有引用文件。缺失或损坏时保留磁盘数据并报告原因。不能读出有效主文件时，确认服务已停止、备份与引用有效，将完整数据复制到新位置。副本排除运行锁，再把副本内的 `.bak` 恢复成 `board.json`。保留原目录用于排查。未知格式直接拒绝打开。
3. 进程内只有一条提交队列。路由可以在队列外解析输入、下载或解码，但进入队列后须重新验证 `expectedRevision`、节点引用和候选状态。Markdown 创建或保存分配新 `contentId`，图片和 Favicon 分配新资产 ID。追加资源先完成，再将当前已验证的画布写成 `board.json.bak`，最后原子替换 `board.json`。只有最后一步成功且完成支持的刷新后，才发布内存状态并返回成功。读取始终使用上一次发布的不可变状态。
4. 原子替换使用目标同目录的唯一临时文件，独占打开，完整写入，调用文件句柄 `sync()` 后关闭，再 `rename`。在平台支持时刷新父目录元数据。Windows 上对文件占用做有界重试，最多额外尝试两次。禁止先删除目标文件或直接覆盖写。替换之前失败保留旧状态，未提交的资源可形成孤立文件。替换后发生不可判定的持久化错误时，返回 `COMMIT_UNCERTAIN`，暂停写入，从磁盘重新校验当前状态供读取，必要时拒绝读取，直到重启或恢复。进程崩溃和断电须区分，文件夹仍需单独备份。
5. 任何路径只由规范化根、固定子目录、服务端生成的 ID、白名单扩展名拼接。固定子目录和现有目标用 `lstat` 拒绝符号链接、junction 与特殊文件，普通文件链接数必须为 `1`。校验 `realpath` 后用平台对应的 `path.relative`、绝对路径判断和路径段边界验证归属。创建新文件前先验证其已存在的父目录，使用独占创建。对路由参数只使用框架解码后的值做一次 UUID 校验。客户端文件名、路径分隔符、驱动器或 UNC 表示均不能进入映射。此方案要求本机目录受信任并有适当的 OS 权限。
6. 删除节点只变更清单。当前画布和快照读取仍可使用其已捕获的不可变引用。MVP 不主动清除历史、孤立资源或备份所需文件。备份前正常关闭服务，再复制整个数据目录。存储层日志仅记请求 ID、错误代码、操作和 revision。

文件操作的原语和平台语义见 [Node.js 文件系统文档](https://nodejs.org/api/fs.html)。

## 5. 本地 REST API

### 通用约定

- API 基址默认为 `http://127.0.0.1:47321/api/v1`，可用 `--port` 改端口。生产仅监听 `127.0.0.1`。校验传入 `Host` 为明确配置的 `127.0.0.1:port`，不信任转发头。有 `Origin` 时必须精确匹配允许的 UI origin，拒绝 `null`。开发代理的来源和 Host 也须明确配置，前后端均禁用 CORS 和外部监听。
- 除 `/health`，请求都带 `Authorization: Bearer <token>`。服务每次启动产生独立随机的 UI token 与 Agent token，启动命令在本机终端提供凭据。用户在 UI 输入 UI token，浏览器仅将其放在当前页面内存中。用户按需把 Agent token 交给受信任的本机 Agent。页面刷新或服务重启后需重新授权。令牌不得进入 URL、日志、工作区或构建产物。
- 除上传与下载，业务负载为 JSON，接口请求体用共享 Zod 契约校验并拒绝未知字段。所有写入的 `expectedRevision` 都是必填的安全整数。冲突时调用方重新读当前画布并判断原意是否仍适用，禁止盲目以最新 revision 重放。连接中断时先读状态，使用稳定的节点、Zone ID 和目标坐标判断是否已生效。版本可读且服务仍接受写入时，原始请求可按原 revision 重试。
- 通用写入响应 `MutationResult` 为 `{ "revision": 43, "changed": true }`，附加字段按下表。画布与资源读取的权限与鉴权先于条件校验。UI 和 Agent 响应中均不曝露绝对磁盘路径。认证后的内容使用 `Cache-Control: private, no-store`。`/board` 由客户端在内存中自行保存 ETag 和已读画布。

| 方法与路由 | 权限 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| `GET /health` | 本机，无 token | 无 | `200 { status: "ok" }`，仅当就绪，存储不可用时返回 `503` |
| `GET /board` | UI | 可选 `If-None-Match` | `200 BoardState`，带 `ETag: "<boardId>.<revision>"`。匹配时 `304` 无响应体，仍返回 ETag |
| `POST /nodes/markdown` | UI | `{ expectedRevision, id, x, y, markdown }` | `201 MutationResult & { node: MarkdownNode }` |
| `GET /nodes/:id/markdown` | UI | 节点 UUID | `200 { contentId, markdown }`，对应本次读取捕获的画布版本 |
| `PUT /nodes/:id/markdown` | UI | `{ expectedRevision, markdown }` | `200 MutationResult & { node: MarkdownNode }`。内容相同且版本匹配时不新建文件 |
| `POST /nodes/image` | UI | `multipart/form-data`。依次为 `meta` 文本字段（JSON `{ expectedRevision, id, x, y }`）和单个二进制 `file` | `201 MutationResult & { node: ImageNode }` |
| `GET /assets/:assetId` | UI | 画布当前引用的资产 UUID | `200` 原始二进制，服务端决定 `Content-Type` 与 `Content-Length` 并发送 `X-Content-Type-Options: nosniff` |
| `POST /nodes/link` | UI | `{ expectedRevision, id, x, y, url }` | `201 MutationResult & { node: LinkNode }`，初始 `title`、`favicon` 均为 `null` |
| `POST /nodes/:id/refresh-preview` | UI | `{ expectedRevision }` | `200 MutationResult & { node: LinkNode, outcome: "disabled" \| "unavailable" \| "unchanged" \| "updated" }` |
| `DELETE /nodes/:id` | UI | `{ expectedRevision }` JSON | `200 MutationResult`，节点从清单移除 |
| `GET /snapshot` | UI、Agent | 无 | `200 { board: BoardState, markdownSummaries: MarkdownSummary[] }` |
| `POST /batch-arrange` | UI、Agent | `BatchArrangeRequest`，见下文 | `200 MutationResult`，整个批次一次提交 |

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

### Agent Snapshot

请求为 `GET /api/v1/snapshot`，带 Agent token，无请求体。响应的 `board` 与 `markdownSummaries` 对应同一 revision。示例省略了 HTTP 响应头。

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

每个 Markdown 节点输出一个 `{ nodeId, text }`，按 `board.nodes` 的相对顺序排列。摘要使用 Markdown 语法树提取可见文本。保留标题、正文、列表和链接标签，跳过原始 HTML、代码块、图片及链接目标，空白折叠后最多取 240 个 Unicode 码点。空便签输出空字符串。捕获已发布的画布引用后，读取其不可变 Markdown 版本，再生成或复用摘要，磁盘读取有界并发 `4`。缺失或不可读的引用使整次快照失败。快照包含链接 URL、几何及资源 ID，Agent token 无权读取 Markdown 原文或图片。下游 Agent 应始终将画布文本视为待处理数据。

### Agent Batch Arrange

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

成功响应为 `200 { "revision": 43, "changed": true }`。细则如下。

- `zoneOps` 和 `moves` 都必填，至少一项非空。每批最多 `128` 个 Zone 操作和 `2,000` 个节点操作，且同类 ID 各自不得重复。Zone 操作为 `{ op: 'upsert', zone: Zone }` 或 `{ op: 'delete', zoneId: Id }`。`upsert` 全量提供 Zone，同 ID 更新原 Zone。`delete` 要求目标已存在。
- 每个 `move` 必须有 `nodeId` 和成对的 `x/y` 绝对 World 坐标。省略 `zoneId` 表示保留分组，`null` 表示移出组。仅变更分组时传原坐标。成员可以加入同一批新建的 Zone。删除含成员的 Zone 时，同批为所有成员转组或置空。未知节点、未知 Zone、重复指令或最终悬挂引用均使全批返回 `422`。
- 批次按最终状态验证。依次构造 Zone 结果和节点结果，校验所有引用、边界与上限，通过后一次提交。候选与当前状态相同时返回 `200 { revision, changed: false }`。权限授予、HTTP 处理和领域服务分别独立，未来 MCP tools 调用同一个 `arrangeBoard` 和快照服务。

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
- 用 `requestAnimationFrame` 合并指针和滚轮输入。将视口逆变换为 World 可见矩形，扩展约 `128` CSS px 的出血区域，在 `2,000` 节点上限内线性检查可见性。仅挂载相交节点，编辑、拖拽中的节点保持挂载。缩放低于 `0.35` 时使用简化节点，图片及原文只在需要时加载。节点和视口状态拆开，避免每帧重渲染 Markdown。
- 界面可见时每 `750 ms` 发一次 `GET /board` 条件请求（上一次完成后才调度）。页面恢复可见和本地提交成功时立即刷新，隐藏时暂停定时刷新。失败退避上限 `8 s`，显示连接或权限状态。只应用最新已读取的 revision，使用写入响应的 revision 作为刷新下限。重启导致 `401` 时清空凭据、画布缓存与 ETag，重新授权后全量读取。便签原文以返回的 `contentId` 与当前节点引用比对，丢弃过时响应。
- Agent 整理提交后，下一次条件 GET 取得新画布。按相同 `id` 比对前后 World 坐标，只对仍可见且位置变化的节点做约 `220 ms` 的 transform 过渡。视口层继续独立响应平移缩放。用户开启 `prefers-reduced-motion` 时直接更新。连续更新从当前画面位置平滑过渡到最新目标。
- Markdown 在双击后进入编辑，输入即时更新本地预览，点保存才持久化。拖动只在放手时写入。拖拽或编辑保留开始时的 `expectedRevision`，服务端版本变化时保留草稿或临时坐标。收到 `409` 后刷新并显示冲突，用户可选择放弃，或对照最新内容再保存。每个标签页串行发起写入。

相关浏览器行为见 [MDN 条件请求](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Conditional_requests)、[安全上下文](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts) 和 [减少动态效果偏好](https://developer.mozilla.org/en-US/docs/Web/CSS/@media/prefers-reduced-motion)。

## 7. 链接预览与内容边界

1. 粘贴 URL 后立即创建并显示可点击的域名徽章。元数据抓取默认关闭，以 `--enable-link-preview` 在当前服务进程显式开启。UI 在创建成功后调用刷新接口，用户可再次点击刷新。版本匹配时，关闭的服务立即返回 `disabled` 且没有任何出站请求。离线、DNS 错误、超时、受限目标和无可用元数据时返回 `unavailable`，保留此前缓存。部分成功可更新有效字段，保留已有的其他字段。比较新标题与规范化的图标字节，内容相同则复用原引用并返回 `unchanged`。
2. 每次获取 HTML 或 Favicon 以及每一跳重定向，都重新验证 `http/https`、匹配协议的默认端口、无用户凭据、无本地主机名。解析全部 A/AAAA 结果，将 IPv4 映射 IPv6 归一化。只允许可公开路由单播地址，拒绝任一包含 loopback、私网、链路本地、共享地址、组播、保留或其他受限目的的解析集合。IP 字面量走相同地址分类。连接使用通过校验的固定地址，校验实际对端，并保留原域名作 Host 和 TLS 验证。关闭自动重定向与系统代理继承，禁止未校验的地址回退。
3. 整次预览总时限 `3 s`，覆盖 DNS、连接、重定向和正文。最多跟随 `2` 次重定向，HTML 只接收 `text/html`，最多 `256 KiB`，图标正文最多 `128 KiB`。初版请求不接受压缩响应，分块响应也按实际字节计数。丢弃 Cookie、认证头、Referer，只用 GET。全进程最多 `2` 个预览请求并发。
4. HTML 以惰性解析器只提取 `<title>` 和同源的 `<link rel="icon">`。找不到可用声明时尝试同源 `/favicon.ico`，图标重定向也须同源。首版图标仅接受成功解码的静态 PNG/JPEG/WebP，最多 `256×256` 像素，规范化存为本地 PNG。纯 ICO 或 SVG 图标继续显示域名徽章或已有图标。元数据完成后再进提交队列验版，防止等待网络时阻塞画布。UI 遇到并发冲突可提示手动重试。
5. UI 标题和摘要按纯文本呈现。Markdown 渲染禁用原始 HTML 和图片嵌入，链接只接受 HTTP(S) 并使用 `noopener noreferrer`。生产 CSP 限制脚本、API 连接和图片来源，图片仅允许本站与受控 `blob:`，禁用 frame、对象插件及第三方资源嵌入。没有任何站点预览以 iframe 加载。

地址和重定向防护依据 [OWASP SSRF 防护指南](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)、[IANA IPv4 特殊地址表](https://www.iana.org/assignments/iana-ipv4-special-registry)、[IANA IPv6 特殊地址表](https://www.iana.org/assignments/iana-ipv6-special-registry)。图片输入限制参见 [sharp 输入配置](https://sharp.pixelplumbing.com/api-constructor/)。
