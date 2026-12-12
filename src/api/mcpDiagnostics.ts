// MCP 服务（MCP over HTTP）的前端入口。
//
// 三条约束写在这里，别在组件里重新发明：
//   1. 默认只监听 127.0.0.1；切到 0.0.0.0 是「让别的机器连进来」，必须二次确认；
//   2. 令牌只在界面显示一次也能复制，随时可重置（重置即踢掉旧客户端）；
//   3. 只读档只挂查询工具，前端不要给它加写操作入口。
import {
  GetMcpDiagnosticsStatus,
  ListMcpDiagnosticsLogs,
  ResetMcpDiagnosticsToken,
  SetMcpDiagnosticsAllowedConnections,
  StartMcpDiagnostics,
  StopMcpDiagnostics,
} from "../../wailsjs/go/app/App";

export type McpBind = "127.0.0.1" | "0.0.0.0";

/**
 * 权限档位：
 *  - readonly：只有查（列连接/配置/服务、读正文、看审计），写工具在 tools/list 里根本不出现；
 *  - full：额外挂 publish_config / delete_config，但每次写都要 confirm 串，生产目标还要 allowProduction。
 */
export type McpPermission = "readonly" | "full";

export interface McpDiagnosticsStatus {
  running: boolean;
  bind: string;
  port: number;
  address: string;
  /** 可直接粘给客户端的完整地址；绑 0.0.0.0 时后端已经换成网卡地址。 */
  endpoint: string;
  permission: string;
  token: string;
  clientConfig: string;
}

export interface McpCallLog {
  at: string;
  remote: string;
  tool: string;
  ok: boolean;
  durationMs: number;
  note: string;
}

export function startMcpDiagnostics(
  bind: McpBind,
  port: number,
  permission: McpPermission,
  token = ""
): Promise<McpDiagnosticsStatus> {
  return StartMcpDiagnostics(bind, port, token, permission);
}

export function stopMcpDiagnostics(): Promise<McpDiagnosticsStatus> {
  return StopMcpDiagnostics();
}

export function resetMcpDiagnosticsToken(): Promise<McpDiagnosticsStatus> {
  return ResetMcpDiagnosticsToken();
}

/** 设置「哪些连接允许被 MCP 使用」：传 [] 表示一个都不许，传 null 语义为不限（前端不暴露）。 */
export function setMcpAllowedConnections(ids: string[]): Promise<string[]> {
  return SetMcpDiagnosticsAllowedConnections(ids);
}

export function getMcpDiagnosticsStatus(): Promise<McpDiagnosticsStatus> {
  return GetMcpDiagnosticsStatus();
}

export function listMcpDiagnosticsLogs(): Promise<McpCallLog[]> {
  return ListMcpDiagnosticsLogs();
}
