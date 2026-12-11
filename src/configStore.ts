import * as fs from 'fs';
import * as path from 'path';
import { LogEntry, SystemConfig, TaskRun, WorkspaceProject } from './types';

export const DATA_DIR = path.join(process.cwd(), 'data');
export const WORKSPACES_DIR = path.join(process.cwd(), 'workspaces');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const RUNS_PATH = path.join(DATA_DIR, 'runs.json');
const LOGS_PATH = path.join(DATA_DIR, 'logs.json');

export class ConfigStore {
  public config: SystemConfig;
  public taskRuns: TaskRun[] = [];
  public logs: LogEntry[] = [];
  private saveTimer: NodeJS.Timeout | null = null;

  constructor() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(WORKSPACES_DIR)) fs.mkdirSync(WORKSPACES_DIR, { recursive: true });

    this.config = this.loadAndMigrateConfig();
    this.taskRuns = this.loadJsonSafe<TaskRun[]>(RUNS_PATH, []).map(t => ({
      ...t,
      title: t.title || this.summarizeTitle(t.prompt || '未命名任务'),
      currentAction: t.currentAction || (t.status === 'COMPLETED' ? '已完成' : '已结束'),
      operations: Array.isArray(t.operations) ? t.operations : []
    }));
    this.logs = this.loadJsonSafe<LogEntry[]>(LOGS_PATH, []).slice(-350);

    this.taskRuns.forEach(t => {
      if (t.status === 'RUNNING' || t.status === 'WAITING_APPROVAL') {
        t.status = 'CANCELLED';
        t.currentAction = '上次服务重启时已终止';
        t.activeEdge = undefined;
        t.pendingApproval = undefined;
      }
    });
  }

  public summarizeTitle(prompt: string): string {
    const firstLine = prompt.trim().split(/[\r\n。！？!?]/)[0]?.trim() || prompt.trim();
    return firstLine.length > 26 ? firstLine.slice(0, 26) + '...' : firstLine;
  }

  private loadJsonSafe<T>(filePath: string, fallback: T): T {
    if (!fs.existsSync(filePath)) return fallback;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch {
      return fallback;
    }
  }

  private createDefaultConfig(): SystemConfig {
    const defaultWorkspace: WorkspaceProject = {
      id: 'ws-default',
      name: '当前系统目录 (默认沙盒)',
      path: process.cwd(),
      branch: 'main'
    };

    return {
      apiKeys: {
        openrouter: process.env.OPENROUTER_API_KEY || '',
        siliconflow: process.env.SILICONFLOW_API_KEY || '',
        deepseek: process.env.DEEPSEEK_API_KEY || '',
        gemini: process.env.GEMINI_API_KEY || ''
      },
      ollamaHost: 'http://127.0.0.1:11434',
      requireDagApproval: true,
      showUnavailableNodes: false,
      selectedModels: {},
      cliTemplates: {
        'node-claude': { command: 'claude -p --output-format stream-json --verbose', mode: 'claude-stream' },
        'node-codex': { command: 'codex exec {{prompt}}', mode: 'arg' },
        'node-opencode': { command: 'opencode run --format json {{prompt}}', mode: 'opencode-json' },
        'node-gemini-cli': { command: 'gemini -p {{prompt}}', mode: 'arg' },
        'node-aider': { command: 'aider --yes --message {{prompt}}', mode: 'arg' },
        'node-qwen': { command: 'qwen -p {{prompt}}', mode: 'arg' },
        'node-kimi': { command: 'kimi -p {{prompt}}', mode: 'arg' }
      },
      customNodes: [],
      nodePositions: {},
      workspaces: [defaultWorkspace],
      activeWorkspaceId: defaultWorkspace.id,
      rules: [
        {
          id: 'rule-free-trivial',
          name: 'Rule 1: 杂活/总结/翻译/注释 ➔ 官方免费算力池 / OpenCode免费模型',
          priority: 1,
          keywords: ['总结', '翻译', '注释', '解释', '文档', 'readme', 'commit', '杂活', 'summary'],
          mode: 'SINGLE',
          targetNodeId: 'node-opencode'
        },
        {
          id: 'rule-codex-fast',
          name: 'Rule 2: 代码分析/算法/单脚本 ➔ Codex / DeepSeek',
          priority: 2,
          keywords: ['分析', '架构', '算法', '脚本', 'sql', '正则', 'codex'],
          mode: 'SINGLE',
          targetNodeId: 'node-codex'
        },
        {
          id: 'rule-dag-collab',
          name: 'Rule 3: 核心开发/改代码/修Bug ➔ 多模型协同流水线 (DAG)',
          priority: 3,
          keywords: ['开发', '修改', '重构', '新增', '修复', 'bug', 'feature', '代码', '实现'],
          mode: 'DAG_COLLAB',
          dagSteps: [
            {
              stepName: '阶段1: 需求拆解与方案设计 (OpenCode 免费模型)',
              nodeId: 'node-opencode',
              promptTemplate: '你是一名架构师。请只输出清晰、简短的代码修改步骤（200字内，不要直接改文件）：\n任务：{{task}}'
            },
            {
              stepName: '阶段2: 动手修改代码 (Claude Code / cc-switch网关)',
              nodeId: 'node-claude',
              requireApproval: true,
              promptTemplate: '请严格按照以下方案修改当前工作区代码。\n原始任务：{{task}}\n架构方案：\n{{prev_output}}'
            },
            {
              stepName: '阶段3: 变更验收与 Commit 信息生成 (OpenCode / 免费池)',
              nodeId: 'node-opencode',
              promptTemplate: '根据以下任务结果，生成一条规范的 Conventional Commit Message（如 feat: ...）及简短改动总结：\n{{prev_output}}'
            }
          ]
        }
      ]
    };
  }

  private loadAndMigrateConfig(): SystemConfig {
    const defaults = this.createDefaultConfig();
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaults, null, 2), 'utf-8');
      return defaults;
    }
    try {
      const raw: any = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
      const cliTemplates = { ...defaults.cliTemplates };

      if (raw.cliTemplates) {
        for (const [k, v] of Object.entries(raw.cliTemplates)) {
          if (v && typeof v === 'object' && 'command' in (v as any)) {
            const cmdObj = v as { command: string; mode: any };
            // 自动修复旧版缺失 {{prompt}} 导致 opencode run 卡死的迁移 Bug！
            if (k === 'node-opencode' && !cmdObj.command.includes('{{prompt}}')) {
              cliTemplates[k] = defaults.cliTemplates['node-opencode'];
            } else if (k === 'node-codex' && cmdObj.command.trim() === 'codex -q') {
              cliTemplates[k] = defaults.cliTemplates['node-codex'];
            } else {
              cliTemplates[k] = cmdObj;
            }
          }
        }
      }

      const merged: SystemConfig = {
        ...defaults,
        ...raw,
        apiKeys: { ...defaults.apiKeys, ...(raw.apiKeys || {}) },
        cliTemplates,
        selectedModels: raw.selectedModels || {},
        showUnavailableNodes: Boolean(raw.showUnavailableNodes),
        customNodes: Array.isArray(raw.customNodes) ? raw.customNodes : [],
        // 切换上下结构时重置旧的横向坐标缓存，保证首次打开即整齐居中
        nodePositions: raw._layoutVersion === 'v3-vertical' ? (raw.nodePositions || {}) : {},
        requireDagApproval: typeof raw.requireDagApproval === 'boolean' ? raw.requireDagApproval : true
      };
      (merged as any)._layoutVersion = 'v3-vertical';
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf-8');
      return merged;
    } catch {
      return defaults;
    }
  }

  public saveConfig(patch: Partial<SystemConfig>) {
    this.config = { ...this.config, ...patch };
    (this.config as any)._layoutVersion = 'v3-vertical';
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(this.config, null, 2), 'utf-8');
  }

  public getActiveWorkspace(): WorkspaceProject {
    return this.config.workspaces.find(w => w.id === this.config.activeWorkspaceId) || this.config.workspaces[0];
  }

  public appendLog(entry: LogEntry) {
    this.logs.push(entry);
    if (this.logs.length > 400) this.logs.shift();
    this.schedulePersistHistory();
  }

  public upsertTaskRun(run: TaskRun) {
    const idx = this.taskRuns.findIndex(t => t.id === run.id);
    if (idx >= 0) this.taskRuns[idx] = run;
    else this.taskRuns.unshift(run);
    if (this.taskRuns.length > 50) this.taskRuns.pop();
    this.schedulePersistHistory();
  }

  private schedulePersistHistory() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        fs.writeFileSync(RUNS_PATH, JSON.stringify(this.taskRuns, null, 2), 'utf-8');
        fs.writeFileSync(LOGS_PATH, JSON.stringify(this.logs.slice(-260), null, 2), 'utf-8');
      } catch {}
    }, 600);
  }

  public getSanitizedConfig() {
    const mask = (k: string) => (k ? `${k.slice(0, 4)}***${k.slice(-4)}` : '');
    return {
      ...this.config,
      apiKeys: {
        openrouter: mask(this.config.apiKeys.openrouter),
        siliconflow: mask(this.config.apiKeys.siliconflow),
        deepseek: mask(this.config.apiKeys.deepseek),
        gemini: mask(this.config.apiKeys.gemini)
      }
    };
  }
}