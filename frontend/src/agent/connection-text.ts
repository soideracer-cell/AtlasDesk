import type { AgentGrant, AgentSetup } from '@atlasdesk/shared';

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
export type AgentToolSet = 'full' | 'organize';

export function connectionText(
  { name, command, args }: AgentSetup,
  client: AgentClient = 'generic',
  toolSet: AgentToolSet = 'full',
  scoped?: { grant: AgentGrant; token: string },
) {
  const serverName = scoped
    ? `${name}-${scoped.grant.id.slice(0, 8)}`
    : toolSet === 'organize'
      ? `${name}-organize`
      : name;
  const launchArgs = scoped
    ? [...args, '--grant-token', scoped.token]
    : toolSet === 'organize'
      ? [...args, '--tool-set', 'organize']
      : args;
  const entry =
    client === 'claude'
      ? { command, args: launchArgs }
      : { type: 'stdio', command, args: launchArgs };
  const config = JSON.stringify({ mcpServers: { [serverName]: entry } }, null, 2);
  return {
    config,
    executable: command,
    arguments: JSON.stringify(launchArgs, null, 2),
    prompt: [
      `请连接我的本机 AtlasDesk 画布。如果当前会话已有 ${serverName}，直接调用 revision({"overview":true})，报告版本和节点数量后停止。`,
      '后续查卡用 search/list 加 compact:true，查分区用 revision({"zones":true})，复用返回的 revision。用 changes_since 查增量，check_overlap 查重叠。建区直接用 create_zone，找空位用 find_free_space，移动用 move_zone，全板整理用 arrange_board，均无需全板快照。',
      '如果尚未注册，请指出客户端的本机 STDIO 设置入口，使用下方的可执行文件和独立参数。请合并这一条配置，保留现有服务器。',
      ...(client === 'codex'
        ? ['Codex CLI 可使用 `codex mcp add <名称> -- <command> <args...>`，各参数分别传入。']
        : []),
      '注册后也只用 revision({"overview":true}) 验证连接，避免全量快照。如果当前会话无法重新载入工具，请告诉我在哪个客户端重启或开启新会话。先只验证连接，等我发出导入或整理指令再修改画布。',
      '',
      config,
    ].join('\n'),
  };
}
