import express from 'express';
import cors from 'cors';
import * as http from 'http';
import * as path from 'path';
import { WebSocketServer, WebSocket } from 'ws';
import { Orchestrator } from './orchestrator';

const PORT = 3000;
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

const app = express();
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || ALLOWED_ORIGINS.has(origin)) callback(null, true);
      else callback(new Error('CORS blocked'));
    }
  })
);
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(process.cwd(), 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  verifyClient: (info, cb) => {
    const origin = info.origin;
    if (!origin || ALLOWED_ORIGINS.has(origin)) cb(true);
    else cb(false, 403, 'Forbidden Origin');
  }
});

const clients = new Set<WebSocket>();
function broadcast(data: any) {
  const payload = JSON.stringify(data);
  clients.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  });
}

const orch = new Orchestrator(broadcast);

wss.on('connection', ws => {
  clients.add(ws);
  ws.send(JSON.stringify({ type: 'LOGS_INIT', logs: orch.store.logs }));
  orch.broadcastState();
  ws.on('close', () => clients.delete(ws));
});

app.post('/api/scan-env', async (_req, res) => {
  await orch.scanEnvironment();
  res.json({ ok: true });
});

app.post('/api/layout/reset', (_req, res) => {
  orch.store.saveConfig({ nodePositions: {} });
  orch.refreshAvailabilityAndVerticalLayout(true);
  orch.broadcastState();
  res.json({ ok: true });
});

app.post('/api/free-pool/sync', async (_req, res) => {
  try {
    const count = await orch.llm.syncOpenRouterFreeModels();
    orch.emitLog('node-free-pool', `🎉 成功从 OpenRouter 官方同步 ${count} 个 0 元免费模型！`);
    orch.refreshAvailabilityAndVerticalLayout(false);
    orch.broadcastState();
    res.json({ ok: true, count });
  } catch (err: any) {
    orch.emitLog('node-free-pool', `❌ 同步官方免费列表失败: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/free-pool/test', async (_req, res) => {
  orch.emitLog('node-free-pool', '⚡ 正在并发测活测速所有官方免费模型...');
  const result = await orch.llm.testFreePoolHealth();
  orch.emitLog('node-free-pool', `✅ 测活完毕：探测 ${result.tested} 个，健康可用 ${result.healthy} 个！`);
  orch.broadcastState();
  res.json({ ok: true, ...result });
});

app.post('/api/tasks/dispatch', async (req, res) => {
  const { prompt, ruleId } = req.body;
  if (!prompt || !String(prompt).trim()) {
    res.status(400).json({ error: '任务指令不能为空' });
    return;
  }
  const task = await orch.dispatchTask(String(prompt).trim(), ruleId || undefined);
  res.json({ ok: true, task });
});

app.post('/api/tasks/:id/stop', (req, res) => {
  orch.stopSingleTask(req.params.id);
  res.json({ ok: true });
});

app.post('/api/tasks/:id/approve', (req, res) => {
  const ok = orch.resolveTaskApproval(req.params.id, Boolean(req.body.approved), req.body.editedPrompt);
  res.json({ ok });
});

app.post('/api/nodes/custom', (req, res) => {
  try {
    const node = orch.addCustomNode(req.body);
    res.json({ ok: true, node });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/nodes/:id/model', (req, res) => {
  orch.setNodeModel(req.params.id, String(req.body.modelId || ''));
  res.json({ ok: true });
});

app.post('/api/nodes/:id/stop', (req, res) => {
  const killed = orch.stopAllTasksOnNode(req.params.id);
  res.json({ ok: true, killed });
});

app.post('/api/nodes/:id/position', (req, res) => {
  const node = orch.nodes.get(req.params.id);
  if (node) {
    node.x = Math.round(Number(req.body.x) || node.x);
    node.y = Math.round(Number(req.body.y) || node.y);
    const nodePositions = { ...orch.store.config.nodePositions, [node.id]: { x: node.x, y: node.y } };
    orch.store.saveConfig({ nodePositions });
  }
  res.json({ ok: true });
});

app.post('/api/config', (req, res) => {
  const { apiKeys, cliTemplates, rules, activeWorkspaceId, requireDagApproval, showUnavailableNodes } = req.body;
  const updatedKeys = { ...orch.store.config.apiKeys };
  if (apiKeys) {
    for (const k of Object.keys(updatedKeys) as (keyof typeof updatedKeys)[]) {
      if (typeof apiKeys[k] === 'string' && apiKeys[k].trim() && !apiKeys[k].includes('***')) {
        updatedKeys[k] = apiKeys[k].trim();
      }
    }
  }
  orch.store.saveConfig({
    apiKeys: updatedKeys,
    cliTemplates: cliTemplates || orch.store.config.cliTemplates,
    rules: rules || orch.store.config.rules,
    activeWorkspaceId: activeWorkspaceId || orch.store.config.activeWorkspaceId,
    requireDagApproval: typeof requireDagApproval === 'boolean' ? requireDagApproval : orch.store.config.requireDagApproval,
    showUnavailableNodes: typeof showUnavailableNodes === 'boolean' ? showUnavailableNodes : orch.store.config.showUnavailableNodes
  });
  orch.refreshAvailabilityAndVerticalLayout(typeof showUnavailableNodes === 'boolean');
  orch.broadcastState();
  res.json({ ok: true });
});

app.post('/api/workspaces/add', async (req, res) => {
  try {
    const ws = await orch.git.addWorkspace(req.body.urlOrPath, req.body.name);
    orch.emitLog('node-git-gate', `✅ 已挂载工作区 [${ws.name}] (${ws.path} | 分支: ${ws.branch})`);
    orch.broadcastState();
    res.json({ ok: true, workspace: ws });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/workspaces/git-diff', async (_req, res) => {
  res.json(await orch.git.getStatusAndDiff());
});

app.post('/api/workspaces/git-gen-commit', async (_req, res) => {
  try {
    const message = await orch.generateCommitMessageByFreePool();
    res.json({ ok: true, message });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/workspaces/git-push', async (req, res) => {
  try {
    const output = await orch.git.commitAndPush(req.body.commitMessage || '', req.body.newBranch);
    orch.emitLog('node-git-gate', `🚀 Git Commit & Push 成功:\n${output}`);
    orch.broadcastState();
    res.json({ ok: true, output });
  } catch (err: any) {
    orch.emitLog('node-git-gate', `❌ Git Push 失败: ${err.message}`);
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workspaces/git-rollback', async (_req, res) => {
  try {
    const msg = await orch.git.rollbackWorkspace();
    orch.emitLog('node-git-gate', `↩️ ${msg}`);
    res.json({ ok: true, message: msg });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

process.on('uncaughtException', (err) => {
  console.error('💥 [UncaughtException]', err);
});
process.on('unhandledRejection', (err) => {
  console.error('💥 [UnhandledRejection]', err);
});
process.on('exit', (code) => {
  console.log('⚠️ [Process Exit] 退出码:', code);
});

server.on('error', (err: any) => {
  console.error('💥 [HTTP Server Error]', err?.message || err);
});

// 显式事件循环保活心跳，防止任何意外空闲退出
setInterval(() => {}, 60_000);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n==================================================================`);
  console.log(`🚀 AgentNexus v0.3.1 上下结构蓝图指挥中心已启动！(原生 Node 模式)`);
  console.log(`📂 项目目录: ${process.cwd()}`);
  console.log(`👉 请在浏览器打开: http://127.0.0.1:${PORT}`);
  console.log(`==================================================================\n`);
  orch.scanEnvironment()
    .then(() => {
      console.log('✅ 本机 Agent CLI、OpenCode 免费模型与 cc-switch 网关扫描完成！');
      orch.startBackgroundRadar();
    })
    .catch((err) => {
      console.error('⚠️ 启动环境扫描出现异常（不影响主服务运行）:', err);
      orch.startBackgroundRadar();
    });
});