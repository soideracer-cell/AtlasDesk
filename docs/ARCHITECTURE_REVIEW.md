# AtlasDesk 架构审阅与风险清单

AtlasDesk MVP 运行在本机浏览器，由一个 Node.js 进程提供界面和 API。一个本地数据目录对应一块画布。便签、图片和链接徽章始终可离线使用。用户主动开启网页预览后，服务器可尝试补充标题和图标。外部 Agent 通过受限的本机 HTTP API 读取摘要、批量调整布局。

## 优先处理的风险

| 优先级 | 风险 | 架构决策与验收要点 |
| --- | --- | --- |
| P0 | 两个标签页、Agent 和两个服务进程同时保存 | 每个数据目录持有进程级排他锁，进程内只有一条提交队列。所有修改带 `expectedRevision` 并在队列内比对。相同版本的两个不同修改至多有一个提交成功，另一个收到 `409 REVISION_CONFLICT`。 |
| P0 | 在写入 Markdown、图片或 `board.json` 的中途退出 | 新内容以不可变文件写入，最后以原子替换 `board.json` 作为提交点。提交前失败只能留下未引用文件。恢复时验证画布及引用，禁止将损坏文件当成空画布。上线前用 Windows 实测写入、重启和恢复。 |
| P0 | 路径穿越、符号链接、Windows junction 或硬链接 | API 只接收规范 ID，后端固定映射文件名。逐级检查真实路径、文件类型、普通文件的链接数及根目录边界。目录由当前用户控制，运行时禁止其他进程改写或重定向数据目录结构。 |
| P0 | 本机网页滥用 Agent API 或读取本机资料 | 仅监听 IPv4 loopback，校验 `Host` 和浏览器提供的 `Origin`，禁用 CORS。UI 和 Agent 使用不同权限的 Bearer token。Agent 只能读取摘要和改布局。 |
| P0 | 网页标题或图标抓取访问内部服务 | 抓取默认关闭。启用后，HTML、图标、每跳重定向均验证公开目标，连接只使用通过检查的地址并保留 TLS 主机名校验。受限目标在建连前失败，卡片继续显示域名徽章。 |
| P1 | 表面上保存成功，崩溃恢复后丢数据 | 区分单文件替换的可见性和断电后的持久性。临时文件与目标同目录，刷新文件内容，并在目标平台支持时刷新目录。保留一份已验证的上一版 `board.json.bak`。Windows 遇到占用或 AV 干扰时，有限重试后返回错误，禁止先删目标再写。 |
| P1 | 缩放后鼠标偏移、拖动速度错误、Agent 移动与本地拖拽打架 | `screen = world × zoom + offset`，反变换先减偏移再除缩放。浏览器指针先转为容器局部 CSS 像素。拖动期间保留临时位置和起始 revision，放手后一次提交。并发冲突保留用户草稿并提示重试。 |
| P1 | 节点增多后，每次指针移动都重渲染或重写全板 | 单一视口变换层、按可见范围挂载节点、低缩放简化内容、延迟加载图片、使用 `requestAnimationFrame` 合并输入。线性可见性扫描先支撑有上限的 MVP，性能基准决定后续是否需要空间索引。 |
| P1 | Markdown、图片或远程元数据变成可执行内容或消耗过多资源 | Markdown 关闭原始 HTML 和远程资源嵌入，标题按纯文本渲染。上传和图标按受限栅格格式解码、重编码，限制字节、像素、并发和耗时。所有资源经受控 API 服务。 |
| P1 | 原始数据格式变动使旧画布打不开 | 落盘含 `schemaVersion`，读取时先判版本再校验全板和引用。首版识别 v1，遇到未知版本给出可诊断错误。首次改变格式时再加入显式迁移和旧版本夹具。 |

## 取舍与适用边界

- **便签版本化。** `node.id` 稳定，`notes/<contentId>.md` 是本次保存的完整 UTF-8 Markdown。显式保存生成新的 `contentId`，`board.json` 指向当前版本。这使跨文件提交回到单一提交点。旧文件和逻辑删除的内容保留在目录，MVP 不自动回收。导出、备份须包含整个目录，删除节点没有磁盘擦除语义。
- **文件夹管理。** 首个验收平台是 Windows 本地 NTFS。运行期间可用外部编辑器查看文件，编辑通过应用写入。运行中双向同步、网络盘和云同步目录、多进程共享写入均延后。面对能够任意修改同一目录的本机进程，路径检查存在检查与使用之间的竞态。这个部署边界必须明确写进 README。
- **网站卡片。** 离线时使用域名和本地图形，已经持久化的标题与图标照常显示。启用预览会把访问地址交给目标网站，点击卡片会在浏览器打开真实链接。网站预览的安全测试未通过时，发行构建只能提供离线卡片。
- **同步机制。** 前端通过短间隔条件 GET 感知提交，并对同一节点的新旧 World 坐标做过渡。MVP 允许从旧版直接动画到最新版本，事件历史和排队回放留给明确需求。
- **MVP 之外。** 多画布、云同步、桌面壳、原位监听 Markdown、完整撤销历史和 MCP Server 均延后。Agent 批量整理应用服务为未来 MCP 适配保留边界。

文件系统、条件请求和地址分类所依据的参考资料见 [Node.js 文件系统文档](https://nodejs.org/api/fs.html)、[HTTP 条件请求（MDN）](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Conditional_requests)、[OWASP SSRF 防护指南](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html) 和 [IANA IPv4 特殊地址表](https://www.iana.org/assignments/iana-ipv4-special-registry)、[IANA IPv6 特殊地址表](https://www.iana.org/assignments/iana-ipv6-special-registry)。
