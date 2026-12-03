import type { AgentSetup } from '@atlasdesk/shared';

export function connectionText({ name, command, args }: AgentSetup) {
  const config = JSON.stringify(
    { mcpServers: { [name]: { type: 'stdio', command, args } } },
    null,
    2,
  );
  return {
    config,
    prompt: [
      `请连接我的本机 AtlasDesk 画布。如果当前会话已有 ${name}，直接调用它的 snapshot 并报告画布版本和节点数量。`,
      '否则请按你所在客户端支持的方式注册下面的本机 stdio MCP。Codex 可运行 `codex mcp add <名称> -- <command> <args...>`，把每个 args 元素作为独立参数传入。请只添加这个条目，保留其他客户端配置。',
      '注册后用 snapshot 验证连接。如果当前会话无法重新载入工具，请告诉我在哪个客户端重启或开启新会话。先只验证连接，等我发出导入或整理指令再修改画布。',
      '',
      config,
    ].join('\n'),
  };
}
