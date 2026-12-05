# AtlasDesk v0.4.2 Windows 便携版

## Markdown 统一存储

- Agent 从 Inbox 导入的 `.md` 和 `.markdown` 与画布新建的便签一样，存入当前画布的 `files/<卡片ID>/`。Inbox 里的原件保留。
- 打开旧画布时，旧便签会逐字节迁入 `files/`，保留卡片位置、分区归属、外观和正文。新版日常使用无需 `notes/`。迁移完成后，旧原文归档在 `legacy-notes/`，供核对和历史恢复。

## 从 v0.4.1 升级

1. 保存正在编辑的内容并退出 AtlasDesk。备份整个 `AtlasDesk-Data/`，保留 v0.4.1 便携 ZIP。
2. 将 v0.4.2 便携 ZIP 解压为新的 `app/`。沿用原安装位置时，只替换原来的 `app/`，让 `AtlasDesk-Data/` 继续和它并排放置。
3. 打开 `app/AtlasDesk.exe`，核对原画布。有旧便签时，打开一张核对正文和外观，再重启检查。Agent 可以沿用原路径配置，换路径时可在「画布菜单 → 连接 Agent」查看新配置。
4. 把一个 Markdown 文件放入 Inbox，让 Agent 导入。在画布上打开并编辑新便签，重启后确认修改仍在。若需回退，用升级前备份的完整数据配合 v0.4.1。
