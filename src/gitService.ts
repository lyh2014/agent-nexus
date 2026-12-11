import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import { ConfigStore, WORKSPACES_DIR } from './configStore';
import { WorkspaceProject } from './types';

const execFileAsync = promisify(execFile);

export class GitService {
  private store: ConfigStore;

  constructor(store: ConfigStore) {
    this.store = store;
  }

  // 所有 Git 命令强制使用 execFile + 参数数组 (shell: false)，彻底杜绝命令注入，并关闭中文路径八进制转义
  private async runGit(args: string[], cwd: string, timeout = 60_000): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      timeout,
      maxBuffer: 1024 * 1024 * 8,
      windowsHide: true
    });
  }

  public async getCurrentBranch(dir: string): Promise<string> {
    try {
      const { stdout } = await this.runGit(['rev-parse', '--abbrev-ref', 'HEAD'], dir, 5000);
      return stdout.trim() || 'main';
    } catch {
      return '非Git目录';
    }
  }

  public async addWorkspace(urlOrPath: string, customName?: string): Promise<WorkspaceProject> {
    const trimmed = urlOrPath.trim();
    const isGitUrl = /^(https?:\/\/|git@)/i.test(trimmed);

    if (isGitUrl) {
      const cleanName = (customName || path.basename(trimmed, '.git') || `repo-${Date.now()}`).replace(/[<>:"/\\|?*]/g, '_');
      const targetDir = path.join(WORKSPACES_DIR, cleanName);
      if (!fs.existsSync(targetDir)) {
        await execFileAsync('git', ['clone', trimmed, targetDir], { timeout: 120_000, windowsHide: true });
      }
      const branch = await this.getCurrentBranch(targetDir);
      const ws: WorkspaceProject = { id: `ws-${Date.now()}`, name: cleanName, path: targetDir, gitUrl: trimmed, branch };
      const workspaces = [...this.store.config.workspaces, ws];
      this.store.saveConfig({ workspaces, activeWorkspaceId: ws.id });
      return ws;
    } else {
      if (!fs.existsSync(trimmed)) throw new Error(`本地路径不存在: ${trimmed}`);
      const repoName = customName || path.basename(trimmed);
      const branch = await this.getCurrentBranch(trimmed);
      const ws: WorkspaceProject = { id: `ws-${Date.now()}`, name: repoName, path: trimmed, branch };
      const workspaces = [...this.store.config.workspaces, ws];
      this.store.saveConfig({ workspaces, activeWorkspaceId: ws.id });
      return ws;
    }
  }

  public async getStatusAndDiff(): Promise<{ branch: string; status: string; diff: string; workspacePath: string }> {
    const ws = this.store.getActiveWorkspace();
    try {
      const branch = await this.getCurrentBranch(ws.path);
      const { stdout: status } = await this.runGit(['status', '-s'], ws.path);
      const { stdout: diff } = await this.runGit(['diff'], ws.path);
      const { stdout: cachedDiff } = await this.runGit(['diff', '--cached'], ws.path);
      const combinedDiff = [diff.trim(), cachedDiff.trim()].filter(Boolean).join('\n');
      return {
        branch,
        workspacePath: ws.path,
        status: status.trim() || '工作区干净 (无未提交修改)',
        diff: combinedDiff || '暂无代码变更 (git diff 为空)'
      };
    } catch (err: any) {
      return {
        branch: '非Git目录',
        workspacePath: ws.path,
        status: `当前目录未初始化 Git 仓库 (${err.message})`,
        diff: ''
      };
    }
  }

  public async commitAndPush(commitMsg: string, newBranch?: string): Promise<string> {
    const ws = this.store.getActiveWorkspace();
    if (newBranch && newBranch.trim()) {
      await this.runGit(['checkout', '-B', newBranch.trim()], ws.path);
    }
    await this.runGit(['add', '-A'], ws.path);
    const msg = commitMsg.trim() || 'feat: updated via AgentNexus';
    await this.runGit(['commit', '-m', msg], ws.path);
    const branch = await this.getCurrentBranch(ws.path);
    const { stdout, stderr } = await this.runGit(['push', '-u', 'origin', branch], ws.path, 60_000);
    return `${stdout}\n${stderr}`.trim() || `已成功推送到 origin/${branch}`;
  }

  // 一键回滚未提交修改（后悔药安全兜底）
  public async rollbackWorkspace(): Promise<string> {
    const ws = this.store.getActiveWorkspace();
    await this.runGit(['checkout', '--', '.'], ws.path);
    await this.runGit(['clean', '-fd'], ws.path);
    return `已安全回滚工作区 [${ws.name}] 的所有未提交修改。`;
  }
}