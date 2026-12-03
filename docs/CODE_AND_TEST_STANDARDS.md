# AtlasDesk 代码规范与测试策略

## 1. 代码规范

- 全库 TypeScript 使用 `strict`，并启用 `noUncheckedIndexedAccess`。边界输入用 `unknown`，在解析或 Zod 校验后才进入领域层。类型从契约推导，避免不同包各维护一份。标识符与错误码使用英文，面向用户的提示文案放在显示层。
- 文件使用 `kebab-case`，React 组件、组件文件和类型使用 `PascalCase`，函数与变量使用 `camelCase`。文件按功能放置，测试名称描述用户行为、持久化保证或失败条件。注释解释关键约束，例如提交顺序、坐标单位和网络校验。
- HTTP 路由处理鉴权、验证与错误映射。应用服务处理授权范围内的画布操作和业务规则。存储层负责路径、锁与提交。领域纯函数避免依赖 I/O 或全局状态。前端仅调用 API，不能直接访问或拼装文件系统路径。
- 将启动与 Fastify 实例构建分开。通过构造参数传递数据目录、请求依赖和配置。在测试中通过少量边界替换文件故障、DNS、连接器和计时器。正常集成测试保留真实存储层。
- ESLint flat config 启用 TypeScript 与 React Hooks 规则，Prettier 统一格式。根目录命令在 Windows 和 Linux 可用，使用 `packageManager` 固定 pnpm 版本，提交锁文件。CI 使用 `pnpm install --frozen-lockfile`。真实数据目录、凭据、构建输出和测试临时产物不得提交。
- 审查优先检查用户数据与现有调用路径是否仍可用。共享契约先改，调用端和测试同一提交跟进。修复缺陷时先复现，再补最贴近问题的回归测试。覆盖率用于发现遗漏，首版按关键行为与故障点验收。

工具参考见 [ESLint 配置](https://eslint.org/docs/latest/use/configure/configuration-files)、[Prettier CLI](https://prettier.io/docs/cli) 和 [Vitest 指南](https://vitest.dev/guide/)。

## 2. 单元测试

使用 Vitest。纯函数测试使用 Node 环境，前端组件测试使用 `jsdom`。

| 对象 | 最小用例与断言 |
| --- | --- |
| 坐标转换与缩放 | 非零偏移、负坐标、非整数缩放下 Screen ↔ World 往返误差在容差内。容器有页面偏移时点击仍落在正确位置。缩放超限时限制到边界，指针下的 World 点保持不动。拖动保留抓取偏移。 |
| 可见性与变更检测 | 部分进入视口、恰好在边界、完全在出血区外。编辑或拖动中的节点仍保留。识别仅改内容、只改位置和跳过中间版本的情况。 |
| Schema 与布局校验 | 拒绝未知字段、非有限值、越界坐标、零尺寸、非法版本、重复操作、未知节点或 Zone。验证同批新建 Zone 后分组、移出组、删除 Zone 的引用校验、幂等空操作和输入对象未被改动。 |
| Markdown 摘要 | 标题和列表提取、保留链接标签、忽略代码块、HTML、图片及目标链接。覆盖空文本、普通中文、emoji 与 240 码点边界。断言稳定的纯文本输出。 |
| 路径与链接策略 | 验证规范 UUID 生成固定文件名，拒绝不合规输入。验证 URL 协议、默认端口、凭据与目标地址分类，覆盖 IPv4、IPv6 和映射地址。验证不可信解析结果不会传到连接器。 |

## 3. API 与磁盘集成测试

使用 Vitest + `fastify.inject()`。每个用例用 `fs.mkdtemp()` 在系统临时目录建立独立数据目录，关闭 Fastify 和文件句柄、撤销替身后再清理。测试通过浏览器内部接口、MCP 工具及真实存储路径验证结果。用准备好的本地数据、固定图片、注入的解析器和连接器替身完成抓取测试，CI 不依赖公网。少量真实子进程测试验证目录锁和异常退出，少量真实 loopback HTTP 用例验证请求边界。

| 必测场景 | 可观察断言 |
| --- | --- |
| 初始化、新建、编辑、删除、重启 | 明确初始化行为，磁盘能找到当前 `.md`、`assets/` 和合法的 `board.json`。重启读取内容和布局一致。删除后当前清单与直接资源读权限符合契约。空操作 revision 不变。 |
| 两个客户端同时提交 | 安排两个同版本不同写入，恰好一个成功、另一个 `409`，revision 只加一次，最终磁盘内容与成功响应相符。第二服务进程无法打开同一数据目录。 |
| 多文件写入失败和重启 | 在追加内容前、追加完成后和替换主文件前注入失败。主画布仍引用旧内容。针对替换后的异常，验证 `COMMIT_UNCERTAIN`、冻结写入、读取重新校验和重启恢复。Windows 上实测文件占用与重命名失败，验证目标未被删除。 |
| 损坏与恢复 | 错误版本、截断 JSON、缺失引用、异常终止后的遗留锁触发明确故障。正常退出释放锁。可从含合法备份的副本读回上一版，不自动覆盖主文件。 |
| 路径穿越和文件类型 | 对编码的非 UUID、Windows 分隔符、驱动器路径，验证请求被拒绝且数据根外带标记的文件未受影响。真实符号链接、junction、硬链接及非常规文件触发拒绝。平台确实无法创建的夹具注明原因，并在可创建的 CI runner 上执行对应覆盖。 |
| 浏览器 HTTP 与本机授权 | 覆盖 Host、Origin、缺失或过期 UI token、旧 Agent 路由移除、错误 JSON、未知参数和类型。验证 `/board` 的 `200`、ETag 和 `304` 空响应体，`304` 同样需要鉴权。图片及附件响应断言类型、大小和下载头。 |
| 图标预览、关停与超时 | 关闭自动抓取后，新建链接不触发出站连接。离线和超时保留已保存的图标或显示字母。覆盖网页正文较慢时先读取图标、脚本中伪造 `</head>`、地址固定、重定向和字节限制。验证批量补全只排队缺失图标的链接、重复补全不会改写已有图标。 |
| Agent MCP 快照、导入与整理 | 验证快照隐藏原文、绝对路径与二进制，摘要与画布来自同一版本。验证授权目录列表分页、拒绝目录越界与链接、文件上限及整批失败保留原清单。整理批次一次发布，覆盖 UI 写入与 MCP 批次冲突。 |

Fastify 自带请求注入，MVP 可用 `inject()` 测路由。真实网络或进程边界用 Node HTTP 客户端和子进程验证即可。详见 [Fastify 测试指南](https://fastify.dev/docs/latest/Guides/Testing/)。

## 4. 前端与端到端冒烟

- **组件层**用 Vitest、React Testing Library 与 `user-event`。验证双击进入编辑、输入预览、保存与放弃、冲突保留草稿、URL 降级及权限失败提示。采用屏幕能看到的文本、角色与标签断言，避免匹配内部状态或大块 HTML 快照。
- **Chromium E2E** 用 Playwright 启动实际构建的 UI 和真实 Fastify 服务，使用临时目录与测试进程生成的 token。覆盖平移、锚定缩放、拖动放手时提交、编辑刷新后复原、图片落盘并重启可见、URL 降级，以及 Agent 发 Batch 后当前页面无需刷新即可移动。浏览器图像导入覆盖真实文件拖放与受控剪贴板粘贴。真实系统剪贴板另在 Windows 手验。
- **多画布与分区**从已有默认画布新建主题画布，验证内容、MCP 入口和 `2,000` 节点上限相互隔离，复制数据根后所有画布可再打开。分区交互覆盖拖框预选、边缘调整改变归属、整体移动、拖入拖出提示、删除保留卡片和原坐标。入口见 [`boards.spec.ts`](../tests/e2e/boards.spec.ts) 与 [`canvas.spec.ts`](../tests/e2e/canvas.spec.ts)。
- **联调断言**由独立 Node.js MCP 客户端通过实际 `stdio` 获取快照，导入网页与文件并整理。正常动效路径验证节点过渡启动并到达目标，减少动效路径验证直接定位。离线重启后在浏览器下载附件，核对原文件已移除时仍能读取已保存副本。轮询和过渡使用自动重试断言与有界超时。
- **离线验证**在 Windows 断开外网且保留 loopback，以构建产物走完启动、便签保存、图片读写、链接徽章、重启和 Agent 整理。浏览器全局离线模拟可能也拦 loopback，可以用请求拦截阻断外部域名列为自动补充用例。

工具参考见 [React Testing Library](https://testing-library.com/docs/react-testing-library/intro/)、[Playwright Web server](https://playwright.dev/docs/test-webserver) 和 [Playwright BrowserContext 权限](https://playwright.dev/docs/api/class-browsercontext#browser-context-grant-permissions)。

## 5. 根目录命令与 CI

以下为 M0 约定的脚本契约，从首个真实用例起加入相应必跑检查。

| 命令 | 预期作用 |
| --- | --- |
| `pnpm lint` | ESLint 静态检查源码和测试，无警告退出。 |
| `pnpm format` | Prettier 在本地修复格式。 |
| `pnpm format:check` | Prettier 只检查格式，供 CI 使用。 |
| `pnpm typecheck` | 检查三个 workspace 包及测试的 TypeScript，先生成所需共享类型。 |
| `pnpm build` | 按依赖顺序构建三包，构建后可由 Fastify 提供真实 UI。 |
| `pnpm test:unit` | 单次执行纯函数与前端组件测试，适合提交前检查。 |
| `pnpm test:integration` | 单次执行 Fastify、文件系统与子进程集成测试。 |
| `pnpm test:watch` | 开发时按变更重跑指定相关测试。 |
| `pnpm test:e2e` | 使用已构建产物启动临时应用实例，跑 Chromium 冒烟用例。执行前需要 `pnpm build` 与 `pnpm exec playwright install chromium`。 |
| `pnpm check` | 汇总 lint、格式、类型、单元、集成检查。构建与浏览器测试作为单独 CI 步骤。 |

CI 对 Windows 和 Linux 跑 `pnpm check` 与构建，Linux 上另跑 Chromium 冒烟，必要时安装浏览器系统依赖。浏览器失败保留测试 trace。Windows 的文件占用、系统剪贴板、真实离线场景和性能采样按里程碑另行验收。仓库测试夹具只使用合成便签、图片和 URL。
