import type { AgentSetup } from '@atlasdesk/shared';

export const agentClients = {
  generic: { label: '通用 STDIO', help: '在客户端设置中添加本机 MCP 服务器，选择 STDIO。' },
  codex: {
    label: 'Codex',
    help: '在 Codex 的 MCP 设置中选择 STDIO，也可使用下方的 Codex 命令格式。',
  },
  claude: {
    label: 'Claude Desktop',
    help: '从 Claude Desktop 的开发者设置打开本机 MCP 配置并合并该条目。',
  },
  vscode: {
    label: 'VS Code / Copilot',
    help: '在 Agent Customizations 的 MCP Servers 中添加服务器，选择个人配置并填写下方的命令和参数。',
  },
} as const;

export type AgentClient = keyof typeof agentClients;

export function connectionText(
  { name, command, args }: AgentSetup,
  client: AgentClient = 'generic',
) {
  const entry = client === 'claude' ? { command, args } : { type: 'stdio', command, args };
  const config = JSON.stringify({ mcpServers: { [name]: entry } }, null, 2);
  return {
    config,
    executable: command,
    arguments: JSON.stringify(args, null, 2),
    prompt: [
      `请连接我的本机 AtlasDesk 画布。如果当前会话已有 ${name}，直接调用它的 snapshot 并报告画布版本和节点数量。`,
      '如果尚未注册，请指出客户端的本机 STDIO 设置入口，使用下方的可执行文件和独立参数。请合并这一条配置，保留现有服务器。',
      ...(client === 'codex'
        ? ['Codex CLI 可使用 `codex mcp add <名称> -- <command> <args...>`，各参数分别传入。']
        : []),
      '注册后用 snapshot 验证连接。如果当前会话无法重新载入工具，请告诉我在哪个客户端重启或开启新会话。先只验证连接，等我发出导入或整理指令再修改画布。',
      '',
      config,
    ].join('\n'),
  };
}
