import { execFile } from 'child_process';
import { promisify } from 'util';
import { AgentNode, ExternalProcessInfo } from './types';

const execFileAsync = promisify(execFile);

export interface OllamaRunningModel {
  name: string;
  sizeVramMb: number;
}

export class ProcessRadar {
  private scanning = false;
  public ollamaRunningModels: OllamaRunningModel[] = [];

  public async scanExternalAgents(nodes: Map<string, AgentNode>, ollamaHost: string): Promise<boolean> {
    if (this.scanning) return false;
    this.scanning = true;
    let changed = false;

    try {
      const detected: ExternalProcessInfo[] = [];

      if (process.platform === 'win32') {
        const psScript = `
          Get-CimInstance Win32_Process |
          Where-Object {
            $_.Name -notmatch 'chrome|msedge|firefox|Code\\.exe|explorer|powershell' -and
            ($_.Name -match '^(claude|codex|opencode|ollama|aider|gemini|qwen|kimi)' -or
             ($_.Name -match '^node' -and $_.CommandLine -match '\\\\(claude|codex|opencode|gemini|qwen|kimi)'))
          } |
          Select-Object ProcessId, Name, WorkingSetSize, CommandLine |
          ConvertTo-Json -Compress
        `;
        try {
          const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
            timeout: 6000,
            windowsHide: true
          });
          const raw = stdout.trim();
          if (raw) {
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed) ? parsed : [parsed];
            for (const p of list) {
              if (!p || p.ProcessId === process.pid) continue;
              const cmdline = String(p.CommandLine || p.Name || '');
              if (cmdline.includes('agent-nexus') || cmdline.includes('src/server.ts')) continue;
              detected.push({
                pid: Number(p.ProcessId),
                name: String(p.Name || 'cli'),
                memMb: Math.round(Number(p.WorkingSetSize || 0) / 1024 / 1024),
                detail: cmdline.slice(0, 90)
              });
            }
          }
        } catch {}
      }

      const runningOllama: OllamaRunningModel[] = [];
      try {
        const res = await fetch(`${ollamaHost}/api/ps`, { signal: AbortSignal.timeout(1500) });
        if (res.ok) {
          const data: any = await res.json();
          for (const m of data.models || []) {
            runningOllama.push({
              name: m.name,
              sizeVramMb: Math.round((m.size_vram || m.size || 0) / 1024 / 1024)
            });
          }
        }
      } catch {}
      this.ollamaRunningModels = runningOllama;

      nodes.forEach(node => {
        const prevCount = node.externalProcs.length;
        if (node.category === 'LOCAL_CLI' && node.command) {
          const kw = node.command.split(/\s+/)[0].toLowerCase();
          node.externalProcs = detected.filter(
            p => p.name.toLowerCase().includes(kw) || p.detail.toLowerCase().includes(kw)
          );
        } else if (node.id === 'node-free-pool') {
          node.externalProcs = runningOllama.map((m, idx) => ({
            pid: 11434 + idx,
            name: 'ollama-vram',
            memMb: m.sizeVramMb,
            detail: `显存已加载: ${m.name} (${m.sizeVramMb}MB)`
          }));
        }
        if (node.externalProcs.length !== prevCount) changed = true;
      });
    } finally {
      this.scanning = false;
    }
    return changed;
  }
}