// 本机诊断通道（MCP over HTTP）的前端入口。
//
// 三条约束写在这里，别在组件里重新发明：
//   1. 默认只监听 127.0.0.1；切到 0.0.0.0 是「让别的机器连进来」，必须二次确认；
//   2. 令牌只在界面显示一次也能复制，随时可重置（重置即踢掉旧客户端）；
//   3. 通道只提供只读工具，前端不要给它加写操作入口。
import {
  GetMcpDiagnosticsStatus,
  ListMcpDiagnosticsLogs,
  ResetMcpDiagnosticsToken,
  StartMcpDiagnostics,
  StopMcpDiagnostics,
} from "../../wailsjs/go/app/App";

export type McpBind = "127.0.0.1" | "0.0.0.0";

export interface McpDiagnosticsStatus {
  running: boolean;
  bind: string;
  port: number;
  address: string;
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

export function startMcpDiagnostics(bind: McpBind, port: number, token = ""): Promise<McpDiagnosticsStatus> {
  return StartMcpDiagnostics(bind, port, token);
}

export function stopMcpDiagnostics(): Promise<McpDiagnosticsStatus> {
  return StopMcpDiagnostics();
}

export function resetMcpDiagnosticsToken(): Promise<McpDiagnosticsStatus> {
  return ResetMcpDiagnosticsToken();
}

export function getMcpDiagnosticsStatus(): Promise<McpDiagnosticsStatus> {
  return GetMcpDiagnosticsStatus();
}

export function listMcpDiagnosticsLogs(): Promise<McpCallLog[]> {
  return ListMcpDiagnosticsLogs();
}
