# AtlasDesk v0.4.5-mcp.1

此 Windows x64 便携验收版基于 v0.4.4，更新了 Agent 的 MCP 读写工具。

- 用 `search` 和 `list` 查找卡片，用 `get` 读取单卡元数据，用 `revision` 获取写入版本。无参 `snapshot` 保留 v0.4.4 的响应。带参数时可限定分区、分页和摘要。
- 收件列表显示实际授权的 Inbox 路径。Agent 可以自动摆放卡片、使用网格重排分区、设置分区颜色、改名和删除卡片。
- 保留 `expectedRevision` 冲突检查。`import_items` 支持通过 `retryOnConflict` 授权一次导入前的重试。

升级前先退出 AtlasDesk，备份完整的便携目录，再替换 `app` 目录。保留同级 `AtlasDesk-Data`，其中包含画布、托管文件和 Inbox。程序路径和数据路径保持一致时，可继续使用已有的 MCP 配置，客户端需重新连接。

此版可读取 v0.4.4 数据。首次保存分区颜色会将相应画布的清单升级到 `schemaVersion: 10`。回退时关闭程序，保留新版数据供核对，把升级前备份的应用和数据恢复到原路径。
