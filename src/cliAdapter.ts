import { execFile, spawn, ChildProcess } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentNode, DetectedModel, GatewayInfo } from './types';

const execFileAsync = promisify(execFile);
const ANSI_REGEX = /\x1B\[[0-9;]*[a-zA-Z]/g;

interface RunningHandle {
  child: ChildProcess;
  taskId: string;
  nodeId: string;
  abort: () => void;
}

export class CliAdapter {
  private running: Map<string, RunningHandle> = new Map();

  public async detectCliBinary(bin: string): Promise<{ installed: boolean; version?: string; binPath?: string }> {
    const isWin = process.platform === 'win32';
    try {
      const locator = isWin ? 'where.exe' : 'which';
      const { stdout } = await execFileAsync(locator, [bin], { timeout: 4000, windowsHide: true });
      const binPath = stdout.split(/\r?\n/)[0]?.trim();
      let version = '已就绪';
      try {
        const out = await this.runQuickCommand(`${bin} --version`, 3500);
        const firstLine = out.replace(ANSI_REGEX, '').trim().split(/\r?\n/)[0];
        if (firstLine) version = firstLine.slice(0, 42);
      } catch {}
      return { installed: true, version, binPath };
    } catch {
      return { installed: false };
    }
  }

  private runQuickCommand(cmd: string, timeoutMs = 8000): Promise<string> {
    return new Promise((resolve) => {
      let done = false;
      const child = spawn(cmd, {
        shell: true,
        windowsHide: true,
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' }
      });
      let out = '';
      child.stdout?.on('data', d => (out += d.toString('utf-8')));
      child.stderr?.on('data', d => (out += d.toString('utf-8')));
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(out);
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish();
      }, timeoutMs);
      child.on('close', finish);
      child.on('error', finish);
    });
  }

  public async detectOpenCodeModels(): Promise<DetectedModel[]> {
    const raw = await this.runQuickCommand('opencode models', 12000);
    const cleaned = raw.replace(ANSI_REGEX, '');
    const seen = new Set<string>();
    const models: DetectedModel[] = [];

    for (const line of cleaned.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('http') || trimmed.includes(' ')) continue;
      if (/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:/-]+$/.test(trimmed)) {
        if (seen.has(trimmed)) continue;
        seen.add(trimmed);
        const lower = trimmed.toLowerCase();
        const isFree =
          lower.includes('free') ||
          lower.startsWith('opencode/big-pickle') ||
          lower.startsWith('opencode/grok-code') ||
          lower.startsWith('opencode/minimax') ||
          (lower.startsWith('opencode/glm') && lower.includes('flash'));
        models.push({ id: trimmed, isFree });
      }
    }
    models.sort((a, b) => Number(b.isFree) - Number(a.isFree) || a.id.localeCompare(b.id));
    return models;
  }

  public async detectClaudeGateway(): Promise<GatewayInfo> {
    const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
    let settingsEnv: Record<string, string> = {};
    if (fs.existsSync(settingsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
        settingsEnv = parsed.env || {};
      } catch {}
    }

    let ccSwitchAlive = false;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 900);
    try {
      const res = await fetch('http://127.0.0.1:15721/health', { signal: ctrl.signal });
      ccSwitchAlive = res.status > 0;
    } catch (err: any) {
      if (err && err.name !== 'AbortError' && !String(err.cause || err).includes('ECONNREFUSED')) {
        ccSwitchAlive = true;
      }
    } finally {
      clearTimeout(t);
    }

    const envUrl = process.env.ANTHROPIC_BASE_URL;
    const cfgUrl = settingsEnv.ANTHROPIC_BASE_URL;
    const baseUrl = envUrl || cfgUrl;
    const model = process.env.ANTHROPIC_MODEL || settingsEnv.ANTHROPIC_MODEL || settingsEnv.ANTHROPIC_DEFAULT_SONNET_MODEL;
    const hasAuth = Boolean(
      process.env.ANTHROPIC_API_KEY ||
      process.env.ANTHROPIC_AUTH_TOKEN ||
      settingsEnv.ANTHROPIC_API_KEY ||
      settingsEnv.ANTHROPIC_AUTH_TOKEN
    );

    let source: GatewayInfo['source'] = 'default';
    let warning: string | undefined;

    if (baseUrl && baseUrl.includes('127.0.0.1:15721')) {
      source = 'cc-switch-proxy';
    } else if (envUrl && cfgUrl && envUrl !== cfgUrl) {
      source = 'env-override';
      warning = `注意：系统环境变量 ANTHROPIC_BASE_URL (${envUrl}) 覆盖了 ~/.claude/settings.json (${cfgUrl})`;
    } else if (cfgUrl) {
      source = 'claude-settings';
    } else if (envUrl) {
      source = 'env-override';
    }

    return {
      source,
      baseUrl: baseUrl || 'Anthropic 官方默认',
      model: model || '跟随 Claude/cc-switch 默认模型',
      hasAuth,
      proxyAlive: ccSwitchAlive,
      warning
    };
  }

  private killProcessTree(child: ChildProcess) {
    if (!child || !child.pid) return;
    try {
      if (process.platform === 'win32') {
        execFile('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }
    } catch {}
    try { child.kill('SIGKILL'); } catch {}
  }

  public stopTask(taskId: string): number {
    let count = 0;
    for (const [key, handle] of this.running.entries()) {
      if (handle.taskId === taskId) {
        handle.abort();
        this.running.delete(key);
        count++;
      }
    }
    return count;
  }

  public stopByNodeId(nodeId: string): { killed: number; taskIds: string[] } {
    let killed = 0;
    const taskIds: string[] = [];
    for (const [key, handle] of this.running.entries()) {
      if (handle.nodeId === nodeId) {
        taskIds.push(handle.taskId);
        handle.abort();
        this.running.delete(key);
        killed++;
      }
    }
    return { killed, taskIds };
  }

  public async executeCli(params: {
    taskId: string;
    node: AgentNode;
    cmdTemplate: string;
    mode: 'stdin' | 'arg' | 'claude-stream' | 'opencode-json';
    selectedModel?: string;
    cwd: string;
    prompt: string;
    onDelta: (text: string) => void;
    onOperation: (phase: string, detail: string, type: 'info' | 'tool' | 'stream' | 'success' | 'error') => void;
    onAction: (action: string, progress: number) => void;
  }): Promise<{ output: string; aborted: boolean; exitCode: number }> {
    const { taskId, node, cmdTemplate, mode, selectedModel, cwd, prompt, onDelta, onOperation, onAction } = params;
    const runKey = `${taskId}:${node.id}`;

    return new Promise((resolve) => {
      let settled = false;
      let aborted = false;
      let fullOutput = '';
      let progress = 20;
      let lineBuf = '';

      let effectiveTemplate = cmdTemplate.trim();
      if (node.id === 'node-opencode' && selectedModel && !effectiveTemplate.includes('-m ') && !effectiveTemplate.includes('--model ')) {
        effectiveTemplate = effectiveTemplate.replace(/^opencode\s+run/i, `opencode run -m ${selectedModel}`);
      }

      let child: ChildProcess;
      const baseEnv: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' };

      if ((mode === 'arg' || mode === 'opencode-json') && effectiveTemplate.includes('{{prompt}}')) {
        const tokens = effectiveTemplate.split(/\s+/);
        const bin = tokens[0];
        const rawArgs = tokens.slice(1);

        if (process.platform === 'win32') {
          const psArgExpr = rawArgs
            .map(t => (t === '{{prompt}}' ? '$env:AGENT_NEXUS_PROMPT' : `'${t.replace(/'/g, "''")}'`))
            .join(' ');
          const psCmd = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; & '${bin.replace(/'/g, "''")}' ${psArgExpr}`;
          // 关键修复：加上 -ExecutionPolicy Bypass，允许本子进程执行 npm 安装的 .ps1 包装脚本（不修改系统全局策略）
          child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], {
            cwd,
            shell: false,
            env: { ...baseEnv, AGENT_NEXUS_PROMPT: prompt },
            windowsHide: true
          });
        } else {
          const finalArgs = rawArgs.map(t => (t === '{{prompt}}' ? prompt : t));
          child = spawn(bin, finalArgs, { cwd, shell: false, env: baseEnv });
        }
      } else {
        child = spawn(effectiveTemplate, {
          cwd,
          shell: true,
          env: baseEnv,
          windowsHide: true
        });
        if (child.stdin) {
          child.stdin.write(prompt + '\n');
          child.stdin.end();
        }
      }

      const finish = (output: string, wasAborted: boolean, exitCode = 0) => {
        if (settled) return;
        settled = true;
        this.running.delete(runKey);
        resolve({ output, aborted: wasAborted, exitCode });
      };

      const abort = () => {
        aborted = true;
        this.killProcessTree(child);
        onOperation('人工终止', '已强制终止该任务关联的本地进程树', 'error');
        onDelta('\n🛑 [已强制终止进程树]\n');
        finish(fullOutput + '\n[任务已被人工终止]', true, -1);
      };

      this.running.set(runKey, { child, taskId, nodeId: node.id, abort });
      onOperation('启动进程', `执行: ${effectiveTemplate.replace('{{prompt}}', '<Prompt>')} (目录: ${cwd})`, 'info');

      child.stdout?.on('data', (chunk: Buffer) => {
        if (aborted) return;
        const text = chunk.toString('utf-8').replace(ANSI_REGEX, '');
        progress = Math.min(92, progress + 4);

        if (mode === 'claude-stream' || mode === 'opencode-json') {
          lineBuf += text;
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() || '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const parsed = mode === 'claude-stream' ? this.parseClaudeEvent(line) : this.parseOpenCodeEvent(line);
            if (parsed) {
              if (parsed.op) onOperation(parsed.op.phase, parsed.op.detail, parsed.op.type);
              if (parsed.action) onAction(parsed.action, progress);
              if (parsed.display) {
                fullOutput += parsed.display;
                onDelta(parsed.display);
              }
            } else {
              fullOutput += line + '\n';
              onDelta(line + '\n');
              onAction(line.slice(0, 48), progress);
            }
          }
        } else {
          fullOutput += text;
          onDelta(text);
          const last = text.trim().split(/\r?\n/).pop();
          if (last) onAction(last.slice(0, 48), progress);
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (aborted) return;
        const text = chunk.toString('utf-8').replace(ANSI_REGEX, '');
        fullOutput += text;
        onDelta(`[STDERR] ${text}`);
      });

      child.on('close', (code) => {
        const exitCode = code ?? 0;
        if (lineBuf.trim()) {
          fullOutput += lineBuf;
          onDelta(lineBuf);
        }
        if (!aborted) {
          onAction(`执行结束 (Exit: ${exitCode})`, 100);
          onOperation('进程结束', `退出码: ${exitCode}`, exitCode === 0 ? 'success' : 'error');
        }
        finish(fullOutput || `[${node.name}] 执行完成 (退出码 ${exitCode})`, aborted, exitCode);
      });

      child.on('error', (err) => {
        const msg = `❌ 无法启动 CLI: ${err.message}`;
        onOperation('启动失败', err.message, 'error');
        onDelta(msg + '\n');
        finish(msg, false, 1);
      });
    });
  }

  private parseClaudeEvent(line: string): { display?: string; action?: string; op?: { phase: string; detail: string; type: 'tool' | 'info' | 'success' } } | null {
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'assistant' && obj.message?.content) {
        let display = '';
        let action = '';
        let op: any = undefined;
        for (const block of obj.message.content) {
          if (block.type === 'text' && block.text) display += block.text + '\n';
          if (block.type === 'tool_use') {
            const detail = `${block.name}(${JSON.stringify(block.input || {}).slice(0, 100)})`;
            action = `调用工具: ${block.name}`;
            op = { phase: 'Claude工具调用', detail, type: 'tool' };
            display += `\n🔧 [Tool] ${detail}\n`;
          }
        }
        return { display, action: action || 'Claude 正在思考输出...', op };
      }
      if (obj.type === 'result' && obj.result) {
        return {
          display: `\n✅ [Claude 完成] ${obj.result}\n`,
          action: `完成 ($${obj.total_cost_usd ?? 0})`,
          op: { phase: '任务交付', detail: `消耗约 $${obj.total_cost_usd ?? 0}`, type: 'success' }
        };
      }
      return { action: `事件: ${obj.type || 'stream'}` };
    } catch {
      return null;
    }
  }

  private parseOpenCodeEvent(line: string): { display?: string; action?: string; op?: { phase: string; detail: string; type: 'tool' | 'info' | 'success' } } | null {
    try {
      const obj = JSON.parse(line);
      const t = String(obj.type || '');
      if (t === 'text' && (obj.part?.text || obj.text)) {
        const txt = obj.part?.text || obj.text;
        return { display: txt + '\n', action: txt.slice(0, 46) };
      }
      if (t.includes('tool') || obj.part?.type === 'tool') {
        const toolName = obj.part?.tool || obj.tool || 'tool';
        const stateTitle = obj.part?.state?.title || obj.part?.state?.status || '';
        const detail = `${toolName} ${stateTitle}`.trim();
        return {
          display: `\n🔧 [OpenCode Tool] ${detail}\n`,
          action: `调用工具: ${toolName}`,
          op: { phase: 'OpenCode工具', detail, type: 'tool' }
        };
      }
      if (t === 'step_finish' || t === 'finish') {
        return { action: 'OpenCode 步骤完成', op: { phase: '步骤完成', detail: '模型推理完成', type: 'success' } };
      }
      if (obj.error) {
        return { display: `\n❌ [OpenCode Error] ${JSON.stringify(obj.error)}\n`, action: 'OpenCode 报错' };
      }
      return { action: `OpenCode: ${t || '运行中'}` };
    } catch {
      return null;
    }
  }
}