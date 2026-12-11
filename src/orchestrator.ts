import { CliAdapter } from './cliAdapter';
import { ConfigStore } from './configStore';
import { GitService } from './gitService';
import { LlmService } from './llmService';
import { ProcessRadar } from './processRadar';
import { AgentNode, LogEntry, TaskOperation, TaskRun } from './types';

export class Orchestrator {
  public store: ConfigStore;
  public llm: LlmService;
  public cli: CliAdapter;
  public git: GitService;
  public radar: ProcessRadar;

  public nodes: Map<string, AgentNode> = new Map();
  private approvalWaiters: Map<string, (decision: { approved: boolean; editedPrompt?: string }) => void> = new Map();
  private cancelledTasks: Set<string> = new Set();
  private broadcastFn: (payload: any) => void;

  constructor(broadcastFn: (payload: any) => void) {
    this.broadcastFn = broadcastFn;
    this.store = new ConfigStore();
    this.llm = new LlmService(this.store);
    this.cli = new CliAdapter();
    this.git = new GitService(this.store);
    this.radar = new ProcessRadar();

    this.initNodes();
  }

  private initNodes() {
    // 探测覆盖市面上主流的本地 Agent CLI 工具，只有探测到的才会在画布上显示！
    const builtin: AgentNode[] = [
      { id: 'node-router', name: '智能决策路由器 (Rule Engine)', category: 'ROUTER', available: true, status: 'IDLE', progress: 0, currentAction: '等待下发任务...', activeTaskIds: [], externalProcs: [], x: 400, y: 30 },
      { id: 'node-free-pool', name: '官方免费 API 算力池', category: 'FREE_POOL', available: true, status: 'IDLE', progress: 0, currentAction: '0成本轮询 + Ollama/OpenCode 免费池', activeTaskIds: [], externalProcs: [], x: 40, y: 210 },
      { id: 'node-deepseek', name: 'DeepSeek 官方 API', category: 'PAID_API', available: false, status: 'IDLE', progress: 0, currentAction: '未配置 API Key', activeTaskIds: [], externalProcs: [], x: 360, y: 210 },
      { id: 'node-claude', name: 'Claude Code (CLI)', category: 'LOCAL_CLI', command: 'claude', cliMode: 'claude-stream', installed: false, available: false, status: 'OFFLINE', progress: 0, currentAction: '扫描中...', activeTaskIds: [], externalProcs: [], x: 680, y: 210 },
      { id: 'node-codex', name: 'OpenAI Codex (CLI)', category: 'LOCAL_CLI', command: 'codex', cliMode: 'arg', installed: false, available: false, status: 'OFFLINE', progress: 0, currentAction: '扫描中...', activeTaskIds: [], externalProcs: [], x: 1000, y: 210 },
      { id: 'node-opencode', name: 'OpenCode (CLI)', category: 'LOCAL_CLI', command: 'opencode', cliMode: 'opencode-json', installed: false, available: false, status: 'OFFLINE', progress: 0, currentAction: '扫描中...', activeTaskIds: [], externalProcs: [], x: 1320, y: 210 },
      { id: 'node-gemini-cli', name: 'Gemini CLI', category: 'LOCAL_CLI', command: 'gemini', cliMode: 'arg', installed: false, available: false, status: 'OFFLINE', progress: 0, currentAction: '扫描中...', activeTaskIds: [], externalProcs: [], x: 1640, y: 210 },
      { id: 'node-aider', name: 'Aider (CLI)', category: 'LOCAL_CLI', command: 'aider', cliMode: 'arg', installed: false, available: false, status: 'OFFLINE', progress: 0, currentAction: '扫描中...', activeTaskIds: [], externalProcs: [], x: 1960, y: 210 },
      { id: 'node-qwen', name: 'Qwen Code (CLI)', category: 'LOCAL_CLI', command: 'qwen', cliMode: 'arg', installed: false, available: false, status: 'OFFLINE', progress: 0, currentAction: '扫描中...', activeTaskIds: [], externalProcs: [], x: 2280, y: 210 },
      { id: 'node-kimi', name: 'Kimi CLI', category: 'LOCAL_CLI', command: 'kimi', cliMode: 'arg', installed: false, available: false, status: 'OFFLINE', progress: 0, currentAction: '扫描中...', activeTaskIds: [], externalProcs: [], x: 2600, y: 210 },
      { id: 'node-git-gate', name: 'GitHub 质检与推送网关', category: 'GIT_GATE', available: true, status: 'IDLE', progress: 0, currentAction: '红绿 Diff 审查 / 一键回滚与 Push', activeTaskIds: [], externalProcs: [], x: 400, y: 540 }
    ];

    for (const n of [...builtin, ...this.store.config.customNodes]) {
      n.selectedModel = this.store.config.selectedModels?.[n.id] || n.selectedModel;
      n.activeTaskIds = [];
      n.externalProcs = [];
      if (n.custom) n.available = true;
      this.nodes.set(n.id, n);
    }
    this.refreshAvailabilityAndVerticalLayout(false);
  }

  // 自动计算【上 -> 中 -> 下】垂直对称布局（只排布探测到的可用节点，确保界面干净不拥挤）
  public refreshAvailabilityAndVerticalLayout(forceResetPos = false) {
    const keys = this.store.config.apiKeys;
    const hasCloudFreeKey = Boolean(keys.openrouter || keys.siliconflow || keys.gemini);
    const hasOllama = this.llm.freePool.some(m => m.provider === 'ollama');
    const hasOpenCodeFree = this.llm.freePool.some(m => m.provider === 'opencode');

    this.nodes.forEach(node => {
      if (node.id === 'node-router' || node.id === 'node-git-gate' || node.custom) {
        node.available = true;
      } else if (node.id === 'node-free-pool') {
        node.available = hasCloudFreeKey || hasOllama || hasOpenCodeFree;
        if (hasOpenCodeFree && !hasCloudFreeKey && !hasOllama) {
          node.currentAction = '已接入 OpenCode 内部免费模型';
        }
      } else if (node.id === 'node-deepseek') {
        node.available = Boolean(keys.deepseek || keys.siliconflow);
        node.currentAction = node.available ? 'DeepSeek API 已配置就绪' : '未配置 DeepSeek Key';
      } else if (node.category === 'LOCAL_CLI') {
        node.available = Boolean(node.installed);
      }
    });

    const visibleMiddle = Array.from(this.nodes.values()).filter(
      n => n.id !== 'node-router' && n.id !== 'node-git-gate' && (this.store.config.showUnavailableNodes || n.available)
    );

    const cardWidth = 310;
    const gapX = 36;
    const totalMiddleWidth = Math.max(cardWidth, visibleMiddle.length * cardWidth + Math.max(0, visibleMiddle.length - 1) * gapX);
    const startX = 60;
    const centerX = startX + Math.round((totalMiddleWidth - cardWidth) / 2);
    const savedPos = forceResetPos ? {} : (this.store.config.nodePositions || {});

    const router = this.nodes.get('node-router');
    if (router) {
      router.x = savedPos[router.id]?.x ?? centerX;
      router.y = savedPos[router.id]?.y ?? 30;
    }

    visibleMiddle.forEach((n, idx) => {
      n.x = savedPos[n.id]?.x ?? (startX + idx * (cardWidth + gapX));
      n.y = savedPos[n.id]?.y ?? 215;
    });

    const gitGate = this.nodes.get('node-git-gate');
    if (gitGate) {
      gitGate.x = savedPos[gitGate.id]?.x ?? centerX;
      gitGate.y = savedPos[gitGate.id]?.y ?? 545;
    }
  }

  public addCustomNode(params: {
    name: string;
    category: 'LOCAL_CLI' | 'PAID_API';
    command?: string;
    cliMode?: 'stdin' | 'arg';
    customEndpoint?: string;
    customModel?: string;
  }): AgentNode {
    const id = `node-custom-${Date.now()}`;
    const node: AgentNode = {
      id,
      name: params.name,
      category: params.category,
      command: params.command,
      cliMode: params.cliMode || 'stdin',
      customEndpoint: params.customEndpoint,
      customModel: params.customModel,
      custom: true,
      available: true,
      installed: params.category === 'PAID_API',
      status: params.category === 'PAID_API' ? 'IDLE' : 'OFFLINE',
      progress: 0,
      currentAction: '自定义节点已就绪',
      activeTaskIds: [],
      externalProcs: [],
      x: 400,
      y: 215
    };
    this.nodes.set(id, node);
    const updatedCustom = [...this.store.config.customNodes, node];
    const cliTemplates = { ...this.store.config.cliTemplates };
    if (params.category === 'LOCAL_CLI' && params.command) {
      cliTemplates[id] = { command: params.command, mode: params.cliMode || 'stdin' };
    }
    this.store.saveConfig({ customNodes: updatedCustom, cliTemplates });
    this.refreshAvailabilityAndVerticalLayout(true);
    this.emitLog(id, `✨ 已添加自定义节点 [${node.name}]`);
    if (params.category === 'LOCAL_CLI') this.scanEnvironment();
    else this.broadcastState();
    return node;
  }

  public setNodeModel(nodeId: string, modelId: string) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.selectedModel = modelId;
    const selectedModels = { ...(this.store.config.selectedModels || {}), [nodeId]: modelId };
    this.store.saveConfig({ selectedModels });
    this.emitLog(nodeId, `🎯 已切换节点 [${node.name}] 的执行模型为: ${modelId || 'CLI 默认模型'}`);
    this.broadcastState();
  }

  public async scanEnvironment() {
    this.emitLog('SYSTEM', '🔍 正在全面探测本机所有可用 Agent CLI、OpenCode 免费模型、cc-switch 网关与 Ollama...');

    for (const node of this.nodes.values()) {
      if (node.category !== 'LOCAL_CLI' || !node.command) continue;
      const bin = node.command.split(/\s+/)[0];
      const info = await this.cli.detectCliBinary(bin);
      node.installed = info.installed;
      node.available = info.installed;
      node.version = info.version;
      if (node.activeTaskIds.length === 0) {
        node.status = info.installed ? 'IDLE' : 'OFFLINE';
        node.currentAction = info.installed ? `就绪 (${info.version})` : '未检测到';
      }

      if (info.installed) {
        this.emitLog(node.id, `✅ 检测到本地 CLI [${bin}]: ${info.binPath} (${info.version})`);

        // 专项探测 1: OpenCode 内部所有模型及 Free 免费模型
        if (node.id === 'node-opencode') {
          this.emitLog(node.id, '🔎 正在运行 `opencode models` 探测 OpenCode 内置免费模型...');
          const models = await this.cli.detectOpenCodeModels();
          node.detectedModels = models;
          const freeOnes = models.filter(m => m.isFree);
          if (!node.selectedModel && freeOnes.length > 0) {
            node.selectedModel = freeOnes[0].id;
          }
          // 同步 OpenCode 免费模型进全局免费算力池
          this.llm.freePool = this.llm.freePool.filter(m => m.provider !== 'opencode');
          freeOnes.slice(0, 10).forEach(fm => {
            this.llm.freePool.unshift({
              id: fm.id,
              name: `[OpenCode 内置免费] ${fm.id}`,
              provider: 'opencode',
              endpoint: 'local-opencode-cli',
              status: 'HEALTHY'
            });
          });
          this.emitLog(node.id, `🎁 OpenCode 共探测到 ${models.length} 个模型，其中 ${freeOnes.length} 个免费模型！已自动选定: ${node.selectedModel || '默认'}`);
        }

        // 专项探测 2: Claude Code 的 cc-switch / 公司内部网关配置
        if (node.id === 'node-claude') {
          const gw = await this.cli.detectClaudeGateway();
          node.gatewayInfo = gw;
          const gwLabel = gw.source === 'cc-switch-proxy'
            ? `cc-switch 本地代理 (${gw.baseUrl} | ${gw.proxyAlive ? '在线' : '未运行'})`
            : `${gw.baseUrl} (${gw.model})`;
          this.emitLog(node.id, `🔗 检测到 Claude 网关配置: ${gwLabel}${gw.warning ? ' | ⚠️ ' + gw.warning : ''}`);
        }
      }
    }

    const ollamaCount = await this.llm.discoverOllamaModels();
    if (ollamaCount > 0) {
      this.emitLog('node-free-pool', `🟢 自动发现本地 Ollama 服务，已接入 ${ollamaCount} 个免费本地模型！`);
    }

    await this.radar.scanExternalAgents(this.nodes, this.store.config.ollamaHost);
    this.refreshAvailabilityAndVerticalLayout(false);
    this.broadcastState();
  }

  public startBackgroundRadar() {
    setInterval(async () => {
      const changed = await this.radar.scanExternalAgents(this.nodes, this.store.config.ollamaHost);
      if (changed || this.radar.ollamaRunningModels.length > 0) {
        this.broadcastState();
      }
    }, 8000);
  }

  public getVisibleNodes(): AgentNode[] {
    return Array.from(this.nodes.values()).filter(
      n => n.id === 'node-router' || n.id === 'node-git-gate' || this.store.config.showUnavailableNodes || n.available
    );
  }

  private computeEdges(): { from: string; to: string; active: boolean; label?: string }[] {
    const visibleIds = new Set(this.getVisibleNodes().map(n => n.id));
    const edgeMap = new Map<string, { from: string; to: string; active: boolean; label?: string }>();
    const addEdge = (from: string, to: string, active = false, label?: string) => {
      if (!visibleIds.has(from) || !visibleIds.has(to) || from === to) return;
      const key = `${from}->${to}`;
      const existing = edgeMap.get(key);
      if (existing) {
        if (active) {
          existing.active = true;
          if (label) existing.label = existing.label ? `${existing.label} | ${label}` : label;
        }
      } else {
        edgeMap.set(key, { from, to, active, label });
      }
    };

    for (const node of this.getVisibleNodes()) {
      if (node.id !== 'node-router' && node.id !== 'node-git-gate') {
        addEdge('node-router', node.id, false);
        addEdge(node.id, 'node-git-gate', false);
      }
    }

    for (const rule of this.store.config.rules) {
      if (rule.mode === 'DAG_COLLAB' && rule.dagSteps) {
        let prev = 'node-router';
        for (const step of rule.dagSteps) {
          addEdge(prev, step.nodeId, false);
          prev = step.nodeId;
        }
        addEdge(prev, 'node-git-gate', false);
      }
    }

    for (const task of this.store.taskRuns) {
      if ((task.status === 'RUNNING' || task.status === 'WAITING_APPROVAL') && task.activeEdge) {
        addEdge(task.activeEdge.from, task.activeEdge.to, true, task.activeEdge.label);
      }
    }

    return Array.from(edgeMap.values());
  }

  // ==================== 彻底修复：单任务停止 & 节点全部停止 ====================
  public stopSingleTask(taskId: string): boolean {
    this.cancelledTasks.add(taskId);
    // 1. 强杀关联的本地进程树
    this.cli.stopTask(taskId);
    // 2. 如果正在等待人工审批，立刻拒绝释放
    const waiter = this.approvalWaiters.get(taskId);
    if (waiter) {
      this.approvalWaiters.delete(taskId);
      waiter({ approved: false });
    }
    // 3. 清理 TaskRun 状态与节点运行状态
    const task = this.store.taskRuns.find(t => t.id === taskId);
    if (task && (task.status === 'RUNNING' || task.status === 'WAITING_APPROVAL')) {
      task.status = 'CANCELLED';
      task.currentAction = '已被人工停止';
      task.activeEdge = undefined;
      task.pendingApproval = undefined;
      task.finishedAt = new Date().toLocaleTimeString();
      task.steps.forEach(s => {
        if (s.status === 'RUNNING' || s.status === 'WAITING_APPROVAL') s.status = 'CANCELLED';
      });
      this.addTaskOperation(task, task.currentNodeId || 'SYSTEM', '人工停止', '任务已强制终止并清理进程树', 'error');
      this.store.upsertTaskRun(task);
    }

    this.nodes.forEach(node => {
      if (node.activeTaskIds.includes(taskId)) {
        node.activeTaskIds = node.activeTaskIds.filter(id => id !== taskId);
        if (node.activeTaskIds.length === 0) {
          node.status = node.category === 'LOCAL_CLI' && !node.installed ? 'OFFLINE' : 'IDLE';
          node.progress = 0;
          node.currentAction = '已停止，等待新任务';
        }
      }
    });

    this.emitLog(task?.currentNodeId || 'SYSTEM', `🛑 任务 [${taskId}] 已彻底停止并复位画布状态。`, taskId);
    this.broadcastState();
    return true;
  }

  public stopAllTasksOnNode(nodeId: string): number {
    const node = this.nodes.get(nodeId);
    const { killed, taskIds } = this.cli.stopByNodeId(nodeId);
    const allIds = new Set<string>([...taskIds, ...(node?.activeTaskIds || [])]);
    // 兜底扫一遍所有当前停在该节点的任务
    this.store.taskRuns.forEach(t => {
      if ((t.status === 'RUNNING' || t.status === 'WAITING_APPROVAL') && t.currentNodeId === nodeId) {
        allIds.add(t.id);
      }
    });
    allIds.forEach(tid => this.stopSingleTask(tid));

    if (node) {
      node.activeTaskIds = [];
      node.status = node.category === 'LOCAL_CLI' && !node.installed ? 'OFFLINE' : 'IDLE';
      node.progress = 0;
      node.currentAction = '已全部终止，等待新任务';
    }
    this.broadcastState();
    return Math.max(killed, allIds.size);
  }

  private addTaskOperation(task: TaskRun, nodeId: string, phase: string, detail: string, type: TaskOperation['type'] = 'info') {
    task.operations.push({
      timestamp: new Date().toLocaleTimeString(),
      nodeId,
      phase,
      detail: detail.slice(0, 220),
      type
    });
    if (task.operations.length > 60) task.operations.shift();
    task.currentAction = `[${phase}] ${detail.slice(0, 70)}`;
    this.store.upsertTaskRun(task);
  }

  // ==================== 任务派发与并发执行 ====================
  public async dispatchTask(prompt: string, forcedRuleId?: string): Promise<TaskRun> {
    let rule = this.store.config.rules.find(r => r.id === forcedRuleId);
    if (!rule) {
      const lower = prompt.toLowerCase();
      const sorted = [...this.store.config.rules].sort((a, b) => a.priority - b.priority);
      rule = sorted.find(r => r.keywords.some(k => lower.includes(k.toLowerCase()))) || sorted[0];
    }

    const ws = this.store.getActiveWorkspace();
    const title = this.store.summarizeTitle(prompt);
    const task: TaskRun = {
      id: `task-${Date.now().toString(36)}`,
      title,
      prompt,
      ruleId: rule.id,
      ruleName: rule.name,
      workspaceName: ws.name,
      status: 'RUNNING',
      progress: 5,
      currentNodeId: 'node-router',
      currentAction: `规则命中: ${rule.name}`,
      createdAt: new Date().toLocaleTimeString(),
      operations: [],
      steps:
        rule.mode === 'DAG_COLLAB' && rule.dagSteps
          ? rule.dagSteps.map(s => ({ stepName: s.stepName, nodeId: s.nodeId, status: 'PENDING', output: '' }))
          : [{ stepName: rule.name, nodeId: rule.targetNodeId || 'node-free-pool', status: 'PENDING', output: '' }]
    };

    this.addTaskOperation(task, 'node-router', '规则路由', `命中【${rule.name}】 (工作区: ${ws.name})`, 'info');
    this.emitLog('node-router', `📥 [${task.id}] 新任务 "${title}" -> 命中【${rule.name}】`, task.id);
    this.setNodeAction('node-router', 'SUCCESS', 100, `派发: ${title}`);
    this.broadcastState();

    this.runTaskPipeline(task, rule).catch(err => {
      if (this.cancelledTasks.has(task.id)) return;
      task.status = 'FAILED';
      task.finishedAt = new Date().toLocaleTimeString();
      task.activeEdge = undefined;
      this.addTaskOperation(task, task.currentNodeId || 'SYSTEM', '执行报错', err.message, 'error');
      this.emitLog('SYSTEM', `❌ [${task.id}] 执行异常: ${err.message}`, task.id);
      this.broadcastState();
    });

    return task;
  }

  private async runTaskPipeline(task: TaskRun, rule: any) {
    let prevNodeId = 'node-router';
    let prevOutput = '';
    const total = task.steps.length;

    for (let i = 0; i < total; i++) {
      if (this.cancelledTasks.has(task.id)) return;

      const stepRun = task.steps[i];
      const stepDef = rule.mode === 'DAG_COLLAB' ? rule.dagSteps[i] : null;
      let targetNodeId = stepRun.nodeId;
      let targetNode = this.nodes.get(targetNodeId);

      // 若目标节点本机不可用，自动找一个可用的替代节点
      if (targetNode && !targetNode.available) {
        const fallback = this.getVisibleNodes().find(n => n.category === 'LOCAL_CLI' || n.id === 'node-free-pool');
        if (fallback) {
          this.addTaskOperation(task, targetNodeId, '自动回退', `节点 [${targetNode.name}] 不可用，自动切至 [${fallback.name}]`, 'warn');
          targetNodeId = fallback.id;
          stepRun.nodeId = fallback.id;
          targetNode = fallback;
        }
      }

      let stepPrompt = stepDef
        ? stepDef.promptTemplate.replace(/\{\{task\}\}/g, task.prompt).replace(/\{\{prev_output\}\}/g, prevOutput)
        : task.prompt;

      const needApprove =
        this.store.config.requireDagApproval &&
        rule.mode === 'DAG_COLLAB' &&
        i > 0 &&
        (stepDef?.requireApproval || targetNode?.category === 'LOCAL_CLI');

      if (needApprove) {
        task.status = 'WAITING_APPROVAL';
        task.currentNodeId = targetNodeId;
        stepRun.status = 'WAITING_APPROVAL';
        task.activeEdge = { from: prevNodeId, to: targetNodeId, label: `⏸ ${task.title}` };
        task.pendingApproval = { stepIndex: i, stepName: stepRun.stepName, nextNodeId: targetNodeId, plannedPrompt: stepPrompt };
        this.addTaskOperation(task, targetNodeId, '等待审批', `已暂停在「${stepRun.stepName}」，等待人工确认放行`, 'warn');
        this.setNodeAction(targetNodeId, 'WAITING_APPROVAL', 50, `⏸️ 待审批: ${task.title}`);
        this.broadcastState();

        const decision = await new Promise<{ approved: boolean; editedPrompt?: string }>(resolve => {
          this.approvalWaiters.set(task.id, resolve);
        });

        task.pendingApproval = undefined;
        if (!decision.approved || this.cancelledTasks.has(task.id)) {
          if ((task.status as string) !== 'CANCELLED') this.stopSingleTask(task.id);
          return;
        }
        if (decision.editedPrompt && decision.editedPrompt.trim()) stepPrompt = decision.editedPrompt.trim();
        task.status = 'RUNNING';
        this.addTaskOperation(task, targetNodeId, '审批通过', '人工已批准放行，继续执行', 'success');
      }

      stepRun.status = 'RUNNING';
      stepRun.startedAt = new Date().toLocaleTimeString();
      task.currentNodeId = targetNodeId;
      task.activeEdge = { from: prevNodeId, to: targetNodeId, label: task.title };
      task.progress = Math.round(((i + 0.15) / total) * 100);
      this.enterNode(targetNodeId, task.id, task.title);
      this.addTaskOperation(task, targetNodeId, '开始阶段', stepRun.stepName, 'info');
      this.broadcastState();

      try {
        const output = await this.executeSingleNode(task, targetNodeId, stepPrompt);
        if (this.cancelledTasks.has(task.id)) return;
        stepRun.output = output;
        stepRun.status = 'SUCCESS';
        stepRun.finishedAt = new Date().toLocaleTimeString();
        prevOutput = output;
        prevNodeId = targetNodeId;
        this.leaveNode(targetNodeId, task.id, 'SUCCESS', `完成: ${task.title}`);
      } catch (err: any) {
        if (this.cancelledTasks.has(task.id)) return;
        stepRun.status = 'ERROR';
        stepRun.output = err.message;
        this.leaveNode(targetNodeId, task.id, 'ERROR', `报错: ${err.message.slice(0, 40)}`);
        throw err;
      }

      task.progress = Math.round(((i + 1) / total) * 100);
      this.store.upsertTaskRun(task);
      this.broadcastState();
    }

    if (this.cancelledTasks.has(task.id)) return;
    task.activeEdge = { from: prevNodeId, to: 'node-git-gate', label: `✓ ${task.title}` };
    task.status = 'COMPLETED';
    task.progress = 100;
    task.currentNodeId = 'node-git-gate';
    task.currentAction = '已完成交付，可审查 Git Diff';
    task.finishedAt = new Date().toLocaleTimeString();
    this.addTaskOperation(task, 'node-git-gate', '流水线完成', '全流程执行完毕', 'success');
    this.setNodeAction('node-git-gate', 'SUCCESS', 100, `交付: ${task.title}`);
    this.broadcastState();

    setTimeout(() => {
      task.activeEdge = undefined;
      this.broadcastState();
    }, 3500);
  }

  public resolveTaskApproval(taskId: string, approved: boolean, editedPrompt?: string): boolean {
    const waiter = this.approvalWaiters.get(taskId);
    if (!waiter) return false;
    this.approvalWaiters.delete(taskId);
    waiter({ approved, editedPrompt });
    return true;
  }

  private async executeSingleNode(task: TaskRun, nodeId: string, prompt: string): Promise<string> {
    const node = this.nodes.get(nodeId);
    if (!node) throw new Error(`节点不存在: ${nodeId}`);

    const streamLogId = `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.emitLog(nodeId, `▶ [${task.id} | ${task.title}] 开始执行...\n`, task.id, streamLogId);

    const onDelta = (delta: string) => {
      const existing = this.store.logs.find(l => l.id === streamLogId);
      if (existing) existing.text += delta;
      this.broadcastFn({ type: 'STREAM_DELTA', logId: streamLogId, nodeId, taskId: task.id, delta });
    };

    if (nodeId === 'node-free-pool') {
      // 如果没有配置云端免费 Key 且没装 Ollama，但本机装了 OpenCode 且探测到免费模型，自动借用 OpenCode 免费模型执行！
      const keys = this.store.config.apiKeys;
      const hasExternalFree = Boolean(keys.openrouter || keys.siliconflow || keys.gemini) || this.llm.freePool.some(m => m.provider === 'ollama');
      const opencodeNode = this.nodes.get('node-opencode');
      if (!hasExternalFree && opencodeNode?.installed) {
        this.addTaskOperation(task, nodeId, '桥接免费模型', `使用本机 OpenCode 内置免费模型 (${opencodeNode.selectedModel || '默认'})`, 'info');
        return this.executeSingleNode(task, 'node-opencode', prompt);
      }

      return this.llm.runOnFreePool(prompt, {
        onStatus: (text, prog) => {
          this.setNodeAction(nodeId, 'RUNNING', prog, text);
          task.currentAction = text;
        },
        onLog: msg => {
          this.emitLog(nodeId, msg, task.id);
          this.addTaskOperation(task, nodeId, '免费池调度', msg, 'info');
        },
        onDelta,
        onFailover: reason => {
          this.setNodeAction(nodeId, 'FAILOVER', 45, reason.slice(0, 46));
          this.addTaskOperation(task, nodeId, '429秒切', reason, 'warn');
        }
      });
    }

    if (nodeId === 'node-deepseek') {
      return this.llm.runOnDeepSeek(prompt, {
        onStatus: (text, prog) => { this.setNodeAction(nodeId, 'RUNNING', prog, text); task.currentAction = text; },
        onLog: msg => { this.emitLog(nodeId, msg, task.id); this.addTaskOperation(task, nodeId, 'DeepSeek', msg, 'info'); },
        onDelta
      });
    }

    if (node.category === 'PAID_API' && node.customEndpoint && node.customModel) {
      const key = this.store.config.apiKeys.openrouter || this.store.config.apiKeys.deepseek || this.store.config.apiKeys.siliconflow;
      return this.llm.runOnCustomEndpoint(node.customEndpoint, node.customModel, key, prompt, {
        onStatus: (text, prog) => { this.setNodeAction(nodeId, 'RUNNING', prog, text); task.currentAction = text; },
        onLog: msg => this.emitLog(nodeId, msg, task.id),
        onDelta
      });
    }

    // 本地 CLI 执行
    const ws = this.store.getActiveWorkspace();
    const tpl = this.store.config.cliTemplates[nodeId] || { command: `${node.command} {{prompt}}`, mode: node.cliMode || 'arg' };
    const selectedModel = node.selectedModel || this.store.config.selectedModels?.[nodeId];
    this.emitLog(nodeId, `🖥️ 工作区: ${ws.path} | 命令: ${tpl.command}${selectedModel ? ` | 模型: ${selectedModel}` : ''}`, task.id);

    const res = await this.cli.executeCli({
      taskId: task.id,
      node,
      cmdTemplate: tpl.command,
      mode: tpl.mode,
      selectedModel,
      cwd: ws.path,
      prompt,
      onDelta,
      onOperation: (phase, detail, type) => {
        this.addTaskOperation(task, nodeId, phase, detail, type);
        this.broadcastState();
      },
      onAction: (action, progress) => {
        this.setNodeAction(nodeId, 'RUNNING', progress, action);
        task.currentAction = action;
      }
    });
    if (!res.aborted && res.exitCode !== 0) {
      throw new Error('CLI 进程异常退出 (Exit Code: ' + res.exitCode + ')');
    }
    return res.output;
  }

  public async generateCommitMessageByFreePool(): Promise<string> {
    const info = await this.git.getStatusAndDiff();
    if (!info.diff || info.diff.startsWith('暂无')) return 'chore: update workspace files';
    const prompt = `请根据以下 git diff 内容，仅输出一行简短规范的 Conventional Commit Message（如 feat: 优化蓝图与进程停止），不要输出多余解释：\n\n${info.diff.slice(0, 3200)}`;
    const result = await this.llm.runOnFreePool(prompt, {
      onStatus: (t, p) => this.setNodeAction('node-free-pool', 'RUNNING', p, t),
      onLog: m => this.emitLog('node-free-pool', m),
      onDelta: () => {}
    });
    this.setNodeAction('node-free-pool', 'SUCCESS', 100, '已自动生成 Commit 信息');
    return result.trim().split(/\r?\n/)[0].replace(/^["'`]+|["'`]+$/g, '').slice(0, 100);
  }

  private enterNode(nodeId: string, taskId: string, title: string) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    if (!node.activeTaskIds.includes(taskId)) node.activeTaskIds.push(taskId);
    node.status = 'RUNNING';
    node.progress = 15;
    node.currentAction = node.activeTaskIds.length > 1
      ? `正在并发执行 ${node.activeTaskIds.length} 个任务...`
      : `执行中: ${title}`;
  }

  private leaveNode(nodeId: string, taskId: string, endStatus: 'SUCCESS' | 'ERROR', action: string) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.activeTaskIds = node.activeTaskIds.filter(id => id !== taskId);
    if (node.activeTaskIds.length === 0) {
      node.status = endStatus;
      node.progress = 100;
      node.currentAction = action;
    } else {
      node.status = 'RUNNING';
      node.currentAction = `仍有 ${node.activeTaskIds.length} 个任务执行中...`;
    }
  }

  private setNodeAction(nodeId: string, status: AgentNode['status'], progress: number, currentAction: string) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    if (node.activeTaskIds.length > 0 && status !== 'RUNNING' && status !== 'WAITING_APPROVAL' && status !== 'FAILOVER') {
      return;
    }
    node.status = status;
    node.progress = progress;
    node.currentAction = currentAction;
    this.broadcastState();
  }

  public emitLog(nodeId: string, text: string, taskId?: string, customId?: string) {
    const entry: LogEntry = {
      id: customId || `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      taskId,
      nodeId,
      timestamp: new Date().toLocaleTimeString(),
      text
    };
    this.store.appendLog(entry);
    this.broadcastFn({ type: 'LOG', entry });
  }

  public broadcastState() {
    this.broadcastFn({
      type: 'STATE_SYNC',
      nodes: this.getVisibleNodes(),
      allNodes: Array.from(this.nodes.values()),
      edges: this.computeEdges(),
      freePool: this.llm.freePool,
      taskRuns: this.store.taskRuns,
      ollamaRunning: this.radar.ollamaRunningModels,
      config: this.store.getSanitizedConfig()
    });
  }
}