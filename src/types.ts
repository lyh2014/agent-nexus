export type NodeStatus =
  | 'IDLE'
  | 'RUNNING'
  | 'SUCCESS'
  | 'ERROR'
  | 'FAILOVER'
  | 'OFFLINE'
  | 'WAITING_APPROVAL';

export interface ExternalProcessInfo {
  pid: number;
  name: string;
  memMb: number;
  detail: string;
}

export interface DetectedModel {
  id: string;
  isFree: boolean;
}

export interface GatewayInfo {
  source: 'cc-switch-proxy' | 'claude-settings' | 'env-override' | 'default';
  baseUrl?: string;
  model?: string;
  hasAuth: boolean;
  proxyAlive?: boolean;
  warning?: string;
}

export interface AgentNode {
  id: string;
  name: string;
  category: 'ROUTER' | 'FREE_POOL' | 'PAID_API' | 'LOCAL_CLI' | 'GIT_GATE';
  command?: string;
  cliMode?: 'stdin' | 'arg' | 'claude-stream' | 'opencode-json';
  installed?: boolean;
  available?: boolean;        // 是否可用（探测到的本地 CLI / 已配置 API / 免费池）
  version?: string;
  detectedModels?: DetectedModel[];
  selectedModel?: string;
  gatewayInfo?: GatewayInfo;
  custom?: boolean;
  customEndpoint?: string;
  customModel?: string;
  status: NodeStatus;
  progress: number;
  currentAction: string;
  activeTaskIds: string[];
  externalProcs: ExternalProcessInfo[];
  x: number;
  y: number;
}

export interface FreeModelItem {
  id: string;
  name: string;
  provider: 'openrouter' | 'siliconflow' | 'gemini' | 'ollama' | 'opencode';
  endpoint: string;
  status: 'HEALTHY' | 'COOLDOWN' | 'NO_KEY' | 'UNTESTED';
  cooldownUntil?: number;
  latencyMs?: number;
}

export interface DagStepDef {
  stepName: string;
  nodeId: string;
  promptTemplate: string;
  requireApproval?: boolean;
}

export interface RoutingRule {
  id: string;
  name: string;
  priority: number;
  keywords: string[];
  mode: 'SINGLE' | 'DAG_COLLAB';
  targetNodeId?: string;
  dagSteps?: DagStepDef[];
}

export interface WorkspaceProject {
  id: string;
  name: string;
  path: string;
  gitUrl?: string;
  branch: string;
}

export interface TaskOperation {
  timestamp: string;
  nodeId: string;
  phase: string;
  detail: string;
  type: 'info' | 'tool' | 'stream' | 'success' | 'error' | 'warn';
}

export interface TaskStepRun {
  stepName: string;
  nodeId: string;
  status: 'PENDING' | 'RUNNING' | 'WAITING_APPROVAL' | 'SUCCESS' | 'ERROR' | 'CANCELLED';
  output: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface TaskRun {
  id: string;
  title: string;              // 精简任务名（首句摘要）
  prompt: string;
  ruleId: string;
  ruleName: string;
  workspaceName: string;
  status: 'RUNNING' | 'WAITING_APPROVAL' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  progress: number;
  currentNodeId?: string;
  currentAction: string;      // 当前正在执行的具体内容
  createdAt: string;
  finishedAt?: string;
  steps: TaskStepRun[];
  operations: TaskOperation[]; // 历史操作轨迹与正在执行的内容
  activeEdge?: { from: string; to: string; label: string };
  pendingApproval?: {
    stepIndex: number;
    stepName: string;
    nextNodeId: string;
    plannedPrompt: string;
  };
}

export interface LogEntry {
  id: string;
  taskId?: string;
  nodeId: string;
  timestamp: string;
  text: string;
}

export interface SystemConfig {
  apiKeys: {
    openrouter: string;
    siliconflow: string;
    deepseek: string;
    gemini: string;
  };
  ollamaHost: string;
  requireDagApproval: boolean;
  showUnavailableNodes: boolean;
  selectedModels: Record<string, string>;
  cliTemplates: Record<string, { command: string; mode: 'stdin' | 'arg' | 'claude-stream' | 'opencode-json' }>;
  customNodes: AgentNode[];
  nodePositions: Record<string, { x: number; y: number }>;
  rules: RoutingRule[];
  workspaces: WorkspaceProject[];
  activeWorkspaceId: string;
}