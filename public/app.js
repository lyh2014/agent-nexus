const state = {
  nodes: [],
  allNodes: [],
  edges: [],
  freePool: [],
  taskRuns: [],
  logs: [],
  config: null,
  selectedNodeId: null,
  selectedTaskId: null,
  expandedNodeTasks: new Set(),  // 第一层展开：节点内的多任务列表
  expandedTaskDetail: new Set()  // 第二层展开：具体单任务的操作过程与历史
};

const view = { x: 20, y: 55, scale: 0.92 };
let isPanning = false;
let panStartX = 0, panStartY = 0;
let draggingNodeId = null;
let nodeDragStartX = 0, nodeDragStartY = 0;
let nodeOrigX = 0, nodeOrigY = 0;
let hasDraggedNode = false;
let initialFitDone = false;

function connectWebSocket() {
  const ws = new WebSocket(`ws://${location.host}`);
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === 'LOGS_INIT') {
      state.logs = msg.logs || [];
      renderTerminalAll();
    } else if (msg.type === 'STATE_SYNC') {
      state.nodes = msg.nodes || [];
      state.allNodes = msg.allNodes || state.nodes;
      state.edges = msg.edges || [];
      state.freePool = msg.freePool || [];
      state.taskRuns = msg.taskRuns || [];
      state.config = msg.config;

      // 当有运行中任务时自动展开该节点的任务队列，方便第一时间看到多任务进展
      state.nodes.forEach(n => {
        if (n.activeTaskIds && n.activeTaskIds.length > 0) {
          state.expandedNodeTasks.add(n.id);
        }
      });

      renderBlueprint();
      renderControls();
      renderTasks();
      if (!initialFitDone && state.nodes.length > 0) {
        initialFitDone = true;
        setTimeout(fitView, 60);
      }
    } else if (msg.type === 'LOG') {
      state.logs.push(msg.entry);
      if (state.logs.length > 400) state.logs.shift();
      appendSingleLogDom(msg.entry);
    } else if (msg.type === 'STREAM_DELTA') {
      const target = state.logs.find(l => l.id === msg.logId);
      if (target) target.text += msg.delta;
      const textEl = document.getElementById(`log-text-${msg.logId}`);
      if (textEl) {
        textEl.textContent += msg.delta;
        const box = document.getElementById('terminalOutput');
        box.scrollTop = box.scrollHeight;
      }
    }
  };
  ws.onclose = () => setTimeout(connectWebSocket, 2000);
}

// ==================== 2D 垂直蓝图画布交互 ====================
function applyTransform() {
  const world = document.getElementById('canvasWorld');
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
  document.getElementById('zoomLabel').textContent = `${Math.round(view.scale * 100)}%`;
}

function fitView() {
  if (state.nodes.length === 0) return;
  const vp = document.getElementById('canvasViewport');
  const vw = vp.clientWidth;
  const vh = vp.clientHeight;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  state.nodes.forEach(n => {
    const dom = document.getElementById(`el-${n.id}`);
    const w = dom ? dom.offsetWidth : 310;
    const h = dom ? dom.offsetHeight : 140;
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + w);
    maxY = Math.max(maxY, n.y + h);
  });
  const contentW = Math.max(360, maxX - minX);
  const contentH = Math.max(300, maxY - minY);
  const padTop = 78, padBottom = 56, padSide = 40;
  const scaleX = (vw - padSide * 2) / contentW;
  const scaleY = (vh - padTop - padBottom) / contentH;
  view.scale = Math.max(0.42, Math.min(1.02, Math.min(scaleX, scaleY)));
  view.x = (vw - contentW * view.scale) / 2 - minX * view.scale;
  view.y = padTop + (vh - padTop - padBottom - contentH * view.scale) / 2 - minY * view.scale;
  applyTransform();
}

async function resetVerticalLayout() {
  await fetch('/api/layout/reset', { method: 'POST' });
  setTimeout(fitView, 120);
}

function initCanvasInteraction() {
  const vp = document.getElementById('canvasViewport');
  vp.addEventListener('wheel', (e) => {
    // 若鼠标悬停在节点内部可滚动任务列表上，优先滚动列表而不缩放画布
    if (e.target.closest('.node-tasks-list') || e.target.closest('.op-history-list')) return;
    e.preventDefault();
    const rect = vp.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    const nextScale = Math.max(0.38, Math.min(1.8, view.scale * factor));
    view.x = mx - ((mx - view.x) / view.scale) * nextScale;
    view.y = my - ((my - view.y) / view.scale) * nextScale;
    view.scale = nextScale;
    applyTransform();
  }, { passive: false });

  vp.addEventListener('mousedown', (e) => {
    if (e.target === vp || e.target.id === 'canvasWorld' || e.target.id === 'nodesLayer') {
      isPanning = true;
      panStartX = e.clientX - view.x;
      panStartY = e.clientY - view.y;
      vp.classList.add('panning');
    }
  });

  window.addEventListener('mousemove', (e) => {
    if (isPanning) {
      view.x = e.clientX - panStartX;
      view.y = e.clientY - panStartY;
      applyTransform();
      return;
    }
    if (draggingNodeId) {
      const dx = (e.clientX - nodeDragStartX) / view.scale;
      const dy = (e.clientY - nodeDragStartY) / view.scale;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) hasDraggedNode = true;
      const node = state.nodes.find(n => n.id === draggingNodeId);
      if (node) {
        node.x = Math.round(nodeOrigX + dx);
        node.y = Math.round(nodeOrigY + dy);
        const el = document.getElementById(`el-${node.id}`);
        if (el) {
          el.style.left = `${node.x}px`;
          el.style.top = `${node.y}px`;
        }
        renderEdgesOnly();
      }
    }
  });

  window.addEventListener('mouseup', () => {
    if (isPanning) {
      isPanning = false;
      vp.classList.remove('panning');
    }
    if (draggingNodeId) {
      const node = state.nodes.find(n => n.id === draggingNodeId);
      if (node && hasDraggedNode) {
        fetch(`/api/nodes/${node.id}/position`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ x: node.x, y: node.y })
        });
      }
      draggingNodeId = null;
    }
  });
}

// ==================== 渲染上下结构节点 + 节点内双层可展开多任务 ====================
function getNodeTasks(nodeId) {
  return state.taskRuns.filter(t =>
    t.currentNodeId === nodeId || t.steps.some(s => s.nodeId === nodeId)
  ).slice(0, 12);
}

function toggleNodeTaskDrawer(nodeId, event) {
  event.stopPropagation();
  if (state.expandedNodeTasks.has(nodeId)) state.expandedNodeTasks.delete(nodeId);
  else state.expandedNodeTasks.add(nodeId);
  renderBlueprint();
}

function toggleTaskDetail(taskId, event) {
  event.stopPropagation();
  if (state.expandedTaskDetail.has(taskId)) state.expandedTaskDetail.delete(taskId);
  else state.expandedTaskDetail.add(taskId);
  renderBlueprint();
}

function renderBlueprint() {
  const nodesLayer = document.getElementById('nodesLayer');
  const existingIds = new Set(state.nodes.map(n => `el-${n.id}`));
  Array.from(nodesLayer.children).forEach(ch => {
    if (!existingIds.has(ch.id)) ch.remove();
  });

  state.nodes.forEach(node => {
    let el = document.getElementById(`el-${node.id}`);
    if (!el) {
      el = document.createElement('div');
      el.id = `el-${node.id}`;
      el.onmousedown = (e) => {
        if (e.target.closest('button, select, input, .node-tasks-list, .node-tasks-toggle')) return;
        e.stopPropagation();
        draggingNodeId = node.id;
        nodeDragStartX = e.clientX;
        nodeDragStartY = e.clientY;
        nodeOrigX = node.x;
        nodeOrigY = node.y;
        hasDraggedNode = false;
      };
      el.onclick = (e) => {
        if (e.target.closest('button, select, input, .node-tasks-list, .node-tasks-toggle') || hasDraggedNode) return;
        selectNodeFilter(node.id);
      };
      nodesLayer.appendChild(el);
    }

    const isSelected = state.selectedNodeId === node.id;
    el.className = `node-card status-${node.status}${isSelected ? ' selected' : ''}`;
    el.style.left = `${node.x}px`;
    el.style.top = `${node.y}px`;

    const iconMap = { ROUTER: '🧠', FREE_POOL: '🎁', PAID_API: '⚡', LOCAL_CLI: '🖥️', GIT_GATE: '🐙' };

    // 1. Claude Code 的 cc-switch / 公司网关展示
    let gatewayHtml = '';
    if (node.gatewayInfo) {
      const gw = node.gatewayInfo;
      const gwTitle = gw.source === 'cc-switch-proxy'
        ? `cc-switch 代理 (${gw.proxyAlive ? '在线' : '未启动'}) · ${gw.model}`
        : `网关: ${gw.baseUrl} | ${gw.model}`;
      gatewayHtml = `<div class="gw-pill" title="${escapeHtml(gwTitle)}">🔗 ${escapeHtml(gwTitle)}</div>`;
      if (gw.warning) gatewayHtml += `<div class="gw-warn">⚠️ ${escapeHtml(gw.warning)}</div>`;
    }

    // 2. OpenCode 内置免费模型下拉选择器
    let modelPickerHtml = '';
    if (node.detectedModels && node.detectedModels.length > 0) {
      const freeCount = node.detectedModels.filter(m => m.isFree).length;
      const opts = node.detectedModels.map(m =>
        `<option value="${escapeHtml(m.id)}" ${node.selectedModel === m.id ? 'selected' : ''}>${m.isFree ? '🆓 [免费] ' : ''}${escapeHtml(m.id)}</option>`
      ).join('');
      modelPickerHtml = `
        <div class="model-picker-row" onclick="event.stopPropagation()">
          <select title="已探测 ${node.detectedModels.length} 个模型（含 ${freeCount} 个免费模型）" onchange="changeNodeModel('${node.id}', this.value)">
            ${opts}
          </select>
        </div>
      `;
    }

    // 3. 外部进程雷达 / Ollama 显存监控
    const extCount = (node.externalProcs || []).length;
    const extHtml = extCount > 0
      ? `<div class="radar-pill" title="${escapeHtml(node.externalProcs.map(p => `PID:${p.pid} ${p.detail}`).join(' | '))}">📡 外部运行中: ${extCount} 实例 (${node.externalProcs[0].memMb}MB)</div>`
      : '';

    // 4. 节点内双层可展开多任务面板（除顶部路由器和底部网关外，所有执行节点都支持！）
    let tasksTrayHtml = '';
    if (node.id !== 'node-router' && node.id !== 'node-git-gate') {
      const nodeTasks = getNodeTasks(node.id);
      const runningCount = nodeTasks.filter(t => t.status === 'RUNNING' || t.status === 'WAITING_APPROVAL').length;
      const isExpanded = state.expandedNodeTasks.has(node.id);

      if (nodeTasks.length > 0) {
        const listHtml = isExpanded ? `
          <div class="node-tasks-list" onmousedown="event.stopPropagation()">
            ${nodeTasks.map(t => {
              const isRun = t.status === 'RUNNING' || t.status === 'WAITING_APPROVAL';
              const detailOpen = state.expandedTaskDetail.has(t.id);
              const opsHtml = detailOpen ? `
                <div class="mini-task-detail">
                  <div class="op-live-box">
                    <strong>⚡ 当前执行：</strong>${escapeHtml(t.currentAction || '准备中...')}
                  </div>
                  <div style="font-size:10px;color:#64748b;margin-top:2px;">📜 历史操作轨迹 (${(t.operations || []).length} 条):</div>
                  <div class="op-history-list">
                    ${(t.operations || []).slice(-15).reverse().map(op => `
                      <div class="op-item op-${op.type}">
                        <span style="color:#475569;">[${op.timestamp}]</span> <strong>${escapeHtml(op.phase)}:</strong> ${escapeHtml(op.detail)}
                      </div>
                    `).join('') || '<div class="op-item">暂无详细操作轨迹</div>'}
                  </div>
                  <button style="padding:2px 6px;font-size:10.5px;margin-top:2px;" onclick="focusTaskTerminal('${t.id}', event)">🖥️ 在右侧大屏查看完整实时输出</button>
                </div>
              ` : '';

              return `
                <div class="mini-task ${isRun ? 'is-running' : ''}">
                  <div class="mini-task-head" onclick="toggleTaskDetail('${t.id}', event)">
                    <span style="font-size:10px;color:#64748b;">${detailOpen ? '▾' : '▸'}</span>
                    <span class="mini-task-title" title="${escapeHtml(t.prompt)}">${escapeHtml(t.title)}</span>
                    <span class="badge badge-${t.status === 'COMPLETED' ? 'SUCCESS' : t.status}">${t.status === 'RUNNING' ? t.progress + '%' : t.status}</span>
                    ${isRun ? `<button class="mini-stop-btn" title="停止此任务" onclick="stopSingleTask('${t.id}', event)">⏹</button>` : ''}
                  </div>
                  <div class="mini-task-cur" title="${escapeHtml(t.currentAction)}">${escapeHtml(t.currentAction)}</div>
                  ${opsHtml}
                </div>
              `;
            }).join('')}
          </div>
        ` : '';

        tasksTrayHtml = `
          <div class="node-tasks-toggle ${runningCount > 0 ? 'has-running' : ''}" onclick="toggleNodeTaskDrawer('${node.id}', event)">
            <span>📋 ${runningCount > 0 ? `🔥 ${runningCount} 个执行中 / ` : ''}共 ${nodeTasks.length} 个任务</span>
            <span>${isExpanded ? '收起 ▲' : '展开 ▼'}</span>
          </div>
          ${listHtml}
        `;
      }
    }

    const activeCount = (node.activeTaskIds || []).length;
    el.innerHTML = `
      <div class="node-head">
        <div class="node-title" title="${escapeHtml(node.name)}">${iconMap[node.category] || '⚙️'} ${escapeHtml(node.name)}</div>
        <span class="badge badge-${node.status}">${node.status}${activeCount > 1 ? ` ×${activeCount}` : ''}</span>
      </div>
      <div class="node-action" title="${escapeHtml(node.currentAction)}">${escapeHtml(node.currentAction)}</div>
      <div class="prog-bar"><div class="prog-fill" style="width:${node.progress}%"></div></div>
      ${gatewayHtml}
      ${modelPickerHtml}
      ${extHtml}
      ${activeCount > 0 ? `
        <button class="btn-danger" style="width:100%;margin-top:6px;padding:3px;" onclick="stopNode('${node.id}');event.stopPropagation();">🛑 强制停止本节点全部任务 (${activeCount})</button>
      ` : ''}
      ${tasksTrayHtml}
    `;
  });

  // 等 DOM 实际高度计算完成后再画精准的上下垂直连线
  requestAnimationFrame(renderEdgesOnly);
}

// 绘制【上 -> 中 -> 下】垂直贝塞尔连线 + 悬浮任务流向标签
function renderEdgesOnly() {
  const edgesSvg = document.getElementById('edgesSvg');
  const nodeMap = Object.fromEntries(state.nodes.map(n => [n.id, n]));

  const parts = [];
  state.edges.forEach(edge => {
    const from = nodeMap[edge.from];
    const to = nodeMap[edge.to];
    if (!from || !to) return;

    const fromEl = document.getElementById(`el-${from.id}`);
    const toEl = document.getElementById(`el-${to.id}`);
    const fw = fromEl ? fromEl.offsetWidth : 310;
    const fh = fromEl ? fromEl.offsetHeight : 110;
    const tw = toEl ? toEl.offsetWidth : 310;
    const th = toEl ? toEl.offsetHeight : 110;

    let d = '';
    let midX = 0, midY = 0;

    // 如果两个节点在同一水平层（比如中层多模型 DAG 横向传递），用底部/顶部弧线优雅连接
    if (Math.abs(from.y - to.y) < 80) {
      const fromRight = from.x < to.x;
      const x1 = fromRight ? from.x + fw : from.x;
      const y1 = from.y + 42;
      const x2 = fromRight ? to.x : to.x + tw;
      const y2 = to.y + 42;
      const arc = fromRight ? -55 : 55;
      midX = (x1 + x2) / 2;
      midY = (y1 + y2) / 2 + arc * 0.6;
      d = `M ${x1} ${y1} Q ${midX} ${midY + arc * 0.4}, ${x2} ${y2}`;
    } else {
      // 标准上下结构：从上方节点底边中心 ➔ 下方节点顶边中心
      const x1 = from.x + fw / 2;
      const y1 = from.y + fh;
      const x2 = to.x + tw / 2;
      const y2 = to.y;
      const dy = Math.max(50, Math.abs(y2 - y1) * 0.5);
      midX = (x1 + x2) / 2;
      midY = (y1 + y2) / 2;
      d = `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
    }

    parts.push(`<path d="${d}" fill="none" stroke="rgba(71, 85, 105, 0.36)" stroke-width="2" class="${edge.active ? 'edge-active' : ''}" />`);

    // 活跃连线中央显示悬浮任务名胶囊，任务走向一目了然
    if (edge.active && edge.label) {
      const lbl = edge.label.length > 22 ? edge.label.slice(0, 22) + '...' : edge.label;
      const boxW = Math.max(96, lbl.length * 10.5 + 22);
      parts.push(`
        <g transform="translate(${midX - boxW / 2}, ${midY - 12})">
          <rect width="${boxW}" height="24" rx="12" fill="#082f49" stroke="#38bdf8" stroke-width="1.5" />
          <text x="${boxW / 2}" y="16" text-anchor="middle" fill="#e0f2fe" font-size="11" font-weight="700">⚡ ${escapeHtml(lbl)}</text>
        </g>
      `);
    }
  });

  edgesSvg.innerHTML = parts.join('');
}

// ==================== 右侧任务总览、审批与单任务终止 ====================
function renderTasks() {
  const runningOrPending = state.taskRuns.filter(t => t.status === 'RUNNING' || t.status === 'WAITING_APPROVAL').length;
  document.getElementById('pendingBadge').textContent = runningOrPending;

  const list = document.getElementById('tasksList');
  if (state.taskRuns.length === 0) {
    list.innerHTML = '<div style="color:#64748b;font-size:12px;text-align:center;margin-top:30px;">暂无任务执行记录，请在上方输入框下发任务。</div>';
    return;
  }

  list.innerHTML = state.taskRuns.map(t => {
    const isRun = t.status === 'RUNNING' || t.status === 'WAITING_APPROVAL';
    const stepsHtml = t.steps.map(s => `
      <div class="step-row">
        <span>${escapeHtml(s.stepName)}</span>
        <span class="badge badge-${s.status === 'PENDING' ? 'IDLE' : s.status}">${s.status}</span>
      </div>
    `).join('');

    const approveHtml = t.pendingApproval ? `
      <div class="approval-box">
        <div style="font-weight:700;color:#d8b4fe;margin-bottom:6px;">⏸️ 人工审批刹车：即将执行 [${escapeHtml(t.pendingApproval.stepName)}]</div>
        <textarea id="approve-edit-${t.id}" rows="4" style="width:100%;margin-bottom:6px;font-family:Consolas,monospace;">${escapeHtml(t.pendingApproval.plannedPrompt)}</textarea>
        <div style="display:flex;gap:8px;">
          <button class="btn-green" style="flex:1;" onclick="submitApproval('${t.id}', true)">✅ 批准并继续执行</button>
          <button class="btn-danger" onclick="submitApproval('${t.id}', false)">❌ 中止流水线</button>
        </div>
      </div>
    ` : '';

    return `
      <div class="card-box">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;gap:6px;">
          <span style="font-size:11px;color:#38bdf8;font-family:Consolas,monospace;">${t.id} · ${t.createdAt}</span>
          <div style="display:flex;align-items:center;gap:5px;">
            <span class="badge badge-${t.status === 'COMPLETED' ? 'SUCCESS' : (t.status === 'FAILED' ? 'ERROR' : t.status)}">${t.status} (${t.progress}%)</span>
            ${isRun ? `<button class="mini-stop-btn" onclick="stopSingleTask('${t.id}', event)">⏹ 停止</button>` : ''}
          </div>
        </div>
        <div style="font-size:12.5px;font-weight:700;margin-bottom:3px;">${escapeHtml(t.title)}</div>
        <div style="font-size:11px;color:#94a3b8;margin-bottom:6px;">当前: ${escapeHtml(t.currentAction)}</div>
        <div class="prog-bar" style="margin-bottom:6px;"><div class="prog-fill" style="width:${t.progress}%"></div></div>
        ${stepsHtml}
        ${approveHtml}
        <button style="margin-top:6px;width:100%;padding:3px;font-size:11px;" onclick="focusTaskTerminal('${t.id}', event)">🖥️ 查看此任务的完整实时日志</button>
      </div>
    `;
  }).join('');
}

async function stopSingleTask(taskId, event) {
  if (event) event.stopPropagation();
  await fetch(`/api/tasks/${taskId}/stop`, { method: 'POST' });
}

async function submitApproval(taskId, approved) {
  const editBox = document.getElementById(`approve-edit-${taskId}`);
  await fetch(`/api/tasks/${taskId}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approved, editedPrompt: editBox ? editBox.value : undefined })
  });
}

// ==================== 终端日志过滤（支持按节点或按单个任务过滤） ====================
function selectNodeFilter(nodeId) {
  state.selectedNodeId = nodeId;
  state.selectedTaskId = null;
  const node = state.nodes.find(n => n.id === nodeId);
  document.getElementById('logFilterLabel').textContent = node
    ? `按节点过滤: ${node.name}`
    : '当前显示: 全部节点实时输出流';
  renderBlueprint();
  renderTerminalAll();
  switchTab('terminal');
}

function focusTaskTerminal(taskId, event) {
  if (event) event.stopPropagation();
  state.selectedTaskId = taskId;
  state.selectedNodeId = null;
  const task = state.taskRuns.find(t => t.id === taskId);
  document.getElementById('logFilterLabel').textContent = `按任务过滤: ${task ? task.title : taskId} (${taskId})`;
  renderTerminalAll();
  switchTab('terminal');
}

function clearFilter() {
  state.selectedNodeId = null;
  state.selectedTaskId = null;
  document.getElementById('logFilterLabel').textContent = '当前显示: 全部节点实时输出流';
  renderBlueprint();
  renderTerminalAll();
}

function matchLogFilter(entry) {
  if (state.selectedTaskId) return entry.taskId === state.selectedTaskId;
  if (state.selectedNodeId) return entry.nodeId === state.selectedNodeId;
  return true;
}

function renderTerminalAll() {
  const box = document.getElementById('terminalOutput');
  box.innerHTML = '';
  state.logs.filter(matchLogFilter).forEach(entry => appendSingleLogDom(entry, false));
  box.scrollTop = box.scrollHeight;
}

function appendSingleLogDom(entry, autoScroll = true) {
  if (!matchLogFilter(entry)) return;
  const box = document.getElementById('terminalOutput');
  const row = document.createElement('div');
  row.className = 'log-row';
  row.innerHTML = `
    <div class="log-meta">[${entry.timestamp}] <span class="log-node">[${escapeHtml(entry.nodeId)}]</span>${entry.taskId ? ` (${entry.taskId})` : ''}</div>
    <div id="log-text-${entry.id}"></div>
  `;
  row.querySelector(`#log-text-${entry.id}`).textContent = entry.text;
  box.appendChild(row);
  if (autoScroll) box.scrollTop = box.scrollHeight;
}

function clearTerminalView() { document.getElementById('terminalOutput').innerHTML = ''; }

// ==================== 控制栏 & 免费池 ====================
function renderControls() {
  document.getElementById('freePoolCount').textContent = state.freePool.length;
  const poolList = document.getElementById('freePoolList');
  poolList.innerHTML = state.freePool.map(m => {
    const statusMap = {
      HEALTHY: ['badge-SUCCESS', m.latencyMs ? `${m.latencyMs}ms` : 'HEALTHY'],
      COOLDOWN: ['badge-FAILOVER', '429冷却'],
      NO_KEY: ['badge-OFFLINE', '未填Key'],
      UNTESTED: ['badge-IDLE', '待测速']
    };
    const [cls, txt] = statusMap[m.status] || ['badge-IDLE', m.status];
    return `
      <div class="card-box" style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <div style="overflow:hidden;">
          <div style="font-size:12px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(m.name)}</div>
          <div style="font-size:11px;color:#64748b;font-family:Consolas,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">[${m.provider.toUpperCase()}] ${escapeHtml(m.id)}</div>
        </div>
        <span class="badge ${cls}">${txt}</span>
      </div>
    `;
  }).join('');

  if (!state.config) return;
  document.getElementById('approvalToggle').checked = Boolean(state.config.requireDagApproval);
  document.getElementById('showUnavailableToggle').checked = Boolean(state.config.showUnavailableNodes);

  const wsSelect = document.getElementById('workspaceSelect');
  wsSelect.innerHTML = state.config.workspaces.map(w =>
    `<option value="${w.id}" ${w.id === state.config.activeWorkspaceId ? 'selected' : ''}>${escapeHtml(w.name)} (${escapeHtml(w.branch)})</option>`
  ).join('');
  wsSelect.onchange = () => {
    fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeWorkspaceId: wsSelect.value })
    });
  };

  const ruleSelect = document.getElementById('ruleSelect');
  const prev = ruleSelect.value;
  ruleSelect.innerHTML = `<option value="">⚡ 自动按 Rule 规则智能决策</option>` +
    state.config.rules.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');
  ruleSelect.value = prev;
}

async function dispatchTask() {
  const input = document.getElementById('taskInput');
  const ruleId = document.getElementById('ruleSelect').value;
  const prompt = input.value.trim();
  if (!prompt) return;
  input.value = '';
  await fetch('/api/tasks/dispatch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, ruleId: ruleId || undefined })
  });
}

async function changeNodeModel(nodeId, modelId) {
  await fetch(`/api/nodes/${nodeId}/model`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelId })
  });
}

async function toggleDagApproval() {
  await fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requireDagApproval: document.getElementById('approvalToggle').checked })
  });
}

async function toggleShowUnavailable() {
  await fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ showUnavailableNodes: document.getElementById('showUnavailableToggle').checked })
  });
  setTimeout(fitView, 150);
}

async function scanLocalEnv() { await fetch('/api/scan-env', { method: 'POST' }); }
async function syncFreePool() { await fetch('/api/free-pool/sync', { method: 'POST' }); }
async function testFreePool() { await fetch('/api/free-pool/test', { method: 'POST' }); }
async function stopNode(nodeId) { await fetch(`/api/nodes/${nodeId}/stop`, { method: 'POST' }); }

// ==================== GitHub Diff / Commit / 回滚 ====================
async function addWorkspace() {
  const urlOrPath = document.getElementById('wsUrlInput').value.trim();
  const name = document.getElementById('wsNameInput').value.trim();
  if (!urlOrPath) return;
  closeModal('workspaceModal');
  const res = await fetch('/api/workspaces/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urlOrPath, name })
  });
  const data = await res.json();
  if (!res.ok) alert(`挂载失败: ${data.error}`);
}

async function refreshGitDiff() {
  const res = await fetch('/api/workspaces/git-diff');
  const data = await res.json();
  document.getElementById('gitBranchName').textContent = `${data.branch}  (${data.workspacePath || ''})`;
  document.getElementById('gitStatusLine').textContent = `[Git Status]\n${data.status}`;
  const diffBox = document.getElementById('gitDiffBox');
  if (!data.diff) { diffBox.textContent = '暂无 Diff 内容'; return; }
  diffBox.innerHTML = data.diff.split('\n').map(line => {
    const safe = escapeHtml(line);
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) return `<span class="diff-hunk">${safe}</span>`;
    if (line.startsWith('+')) return `<span class="diff-add">${safe}</span>`;
    if (line.startsWith('-')) return `<span class="diff-del">${safe}</span>`;
    return `<span class="diff-ctx">${safe}</span>`;
  }).join('');
}

async function autoGenCommitMsg() {
  const input = document.getElementById('gitCommitMsg');
  input.value = '✨ 正在用免费 API 阅读 Diff 生成 Commit...';
  const res = await fetch('/api/workspaces/git-gen-commit', { method: 'POST' });
  const data = await res.json();
  input.value = res.ok ? data.message : 'feat: update workspace';
}

async function gitCommitAndPush() {
  const commitMessage = document.getElementById('gitCommitMsg').value.trim();
  const newBranch = document.getElementById('gitNewBranch').value.trim();
  const res = await fetch('/api/workspaces/git-push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ commitMessage, newBranch })
  });
  const data = await res.json();
  if (!res.ok) alert(`Push 失败: ${data.error}`);
  else { alert(`推送成功！\n${data.output}`); refreshGitDiff(); }
}

async function rollbackGit() {
  if (!confirm('⚠️ 确认丢弃当前工作区所有未提交修改？（git checkout -- . && git clean -fd）')) return;
  const res = await fetch('/api/workspaces/git-rollback', { method: 'POST' });
  const data = await res.json();
  alert(res.ok ? data.message : `回滚失败: ${data.error}`);
  refreshGitDiff();
}

// ==================== Rule 规则可视化表单 ====================
let editingRules = [];
function renderRulesForm() {
  const container = document.getElementById('rulesFormBody');
  const nodeOptions = (state.allNodes.length ? state.allNodes : state.nodes)
    .filter(n => n.id !== 'node-router' && n.id !== 'node-git-gate')
    .map(n => ({ id: n.id, name: `${n.name}${n.available ? '' : ' (未检测到)'}` }));

  container.innerHTML = editingRules.map((r, idx) => {
    const targetOpts = nodeOptions.map(o => `<option value="${o.id}" ${r.targetNodeId === o.id ? 'selected' : ''}>${escapeHtml(o.name)}</option>`).join('');
    const stepsHtml = (r.dagSteps || []).map((s, sIdx) => `
      <div style="background:#070b14;padding:6px;border-radius:6px;border:1px solid #1e293b;margin-top:4px;display:flex;flex-direction:column;gap:4px;">
        <div style="display:flex;gap:6px;">
          <input value="${escapeHtml(s.stepName)}" onchange="editingRules[${idx}].dagSteps[${sIdx}].stepName=this.value" style="flex:1;" />
          <select onchange="editingRules[${idx}].dagSteps[${sIdx}].nodeId=this.value">
            ${nodeOptions.map(o => `<option value="${o.id}" ${s.nodeId === o.id ? 'selected' : ''}>${escapeHtml(o.name)}</option>`).join('')}
          </select>
          <button class="btn-danger" onclick="editingRules[${idx}].dagSteps.splice(${sIdx},1);renderRulesForm();">删</button>
        </div>
        <input value="${escapeHtml(s.promptTemplate)}" onchange="editingRules[${idx}].dagSteps[${sIdx}].promptTemplate=this.value" style="width:100%;font-family:Consolas,monospace;" />
      </div>
    `).join('');

    return `
      <div class="card-box" style="display:flex;flex-direction:column;gap:6px;">
        <div style="display:flex;gap:6px;align-items:center;">
          <input value="${escapeHtml(r.name)}" onchange="editingRules[${idx}].name=this.value" style="flex:1;font-weight:700;" />
          <select onchange="editingRules[${idx}].mode=this.value;if(this.value==='DAG_COLLAB'&&!editingRules[${idx}].dagSteps)editingRules[${idx}].dagSteps=[{stepName:'步骤1',nodeId:'node-opencode',promptTemplate:'{{task}}'}];renderRulesForm();">
            <option value="SINGLE" ${r.mode === 'SINGLE' ? 'selected' : ''}>单模型直连</option>
            <option value="DAG_COLLAB" ${r.mode === 'DAG_COLLAB' ? 'selected' : ''}>多模型协同 (DAG)</option>
          </select>
          <button class="btn-danger" onclick="editingRules.splice(${idx},1);renderRulesForm();">删除</button>
        </div>
        <div>
          <label class="form-label">触发关键词（逗号分隔）:</label>
          <input value="${escapeHtml((r.keywords || []).join(', '))}" onchange="editingRules[${idx}].keywords=this.value.split(/[,，]/).map(x=>x.trim()).filter(Boolean)" style="width:100%;" />
        </div>
        ${r.mode === 'SINGLE' ? `
          <div><label class="form-label">目标执行节点:</label><select style="width:100%;" onchange="editingRules[${idx}].targetNodeId=this.value">${targetOpts}</select></div>
        ` : `
          <div>
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <label class="form-label">多模型串联步骤:</label>
              <button onclick="editingRules[${idx}].dagSteps.push({stepName:'新阶段',nodeId:'node-claude',promptTemplate:'基于前序输出继续：{{prev_output}}'});renderRulesForm();" style="padding:2px 6px;font-size:11px;">+ 添加步骤</button>
            </div>
            ${stepsHtml}
          </div>
        `}
      </div>
    `;
  }).join('');
}

function addEmptyRuleRow() {
  editingRules.push({ id: `rule-${Date.now()}`, name: '自定义新规则', priority: editingRules.length + 1, keywords: ['测试'], mode: 'SINGLE', targetNodeId: 'node-opencode' });
  renderRulesForm();
}

async function saveRulesFromForm() {
  await fetch('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rules: editingRules }) });
  closeModal('ruleModal');
}

function toggleCustomNodeFields() {
  const cat = document.getElementById('cnCategory').value;
  document.getElementById('cnCliBox').style.display = cat === 'LOCAL_CLI' ? 'block' : 'none';
  document.getElementById('cnApiBox').style.display = cat === 'PAID_API' ? 'block' : 'none';
}

async function createCustomNode() {
  const category = document.getElementById('cnCategory').value;
  const payload = {
    name: document.getElementById('cnName').value.trim(),
    category,
    command: document.getElementById('cnCommand').value.trim(),
    cliMode: document.getElementById('cnCliMode').value,
    customEndpoint: document.getElementById('cnEndpoint').value.trim(),
    customModel: document.getElementById('cnModel').value.trim()
  };
  if (!payload.name) return alert('请填写节点名称');
  await fetch('/api/nodes/custom', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  closeModal('customNodeModal');
}

function switchTab(tab) {
  ['terminal', 'tasks', 'git', 'pool'].forEach(t => {
    document.getElementById(`tab-${t}`).classList.toggle('active', t === tab);
    document.getElementById(`tabBtn-${t}`).classList.toggle('active', t === tab);
  });
  if (tab === 'git') refreshGitDiff();
}

function openModal(id) {
  if (id === 'configModal' && state.config) {
    document.getElementById('keyGemini').value = state.config.apiKeys.gemini || '';
    document.getElementById('keySiliconflow').value = state.config.apiKeys.siliconflow || '';
    document.getElementById('keyOpenrouter').value = state.config.apiKeys.openrouter || '';
    document.getElementById('keyDeepseek').value = state.config.apiKeys.deepseek || '';
    const tpl = state.config.cliTemplates || {};
    document.getElementById('cliClaudeCmd').value = tpl['node-claude']?.command || 'claude -p --output-format stream-json --verbose';
    document.getElementById('cliClaudeMode').value = tpl['node-claude']?.mode || 'claude-stream';
    document.getElementById('cliCodexCmd').value = tpl['node-codex']?.command || 'codex exec {{prompt}}';
    document.getElementById('cliCodexMode').value = tpl['node-codex']?.mode || 'arg';
    document.getElementById('cliOpencodeCmd').value = tpl['node-opencode']?.command || 'opencode run --format json {{prompt}}';
    document.getElementById('cliOpencodeMode').value = tpl['node-opencode']?.mode || 'opencode-json';
  }
  if (id === 'ruleModal' && state.config) {
    editingRules = JSON.parse(JSON.stringify(state.config.rules || []));
    renderRulesForm();
  }
  document.getElementById(id).classList.add('open');
}

function closeModal(id) { document.getElementById(id).classList.remove('open'); }

async function saveConfig() {
  const cliTemplates = { ...(state.config?.cliTemplates || {}) };
  cliTemplates['node-claude'] = { command: document.getElementById('cliClaudeCmd').value.trim(), mode: document.getElementById('cliClaudeMode').value };
  cliTemplates['node-codex'] = { command: document.getElementById('cliCodexCmd').value.trim(), mode: document.getElementById('cliCodexMode').value };
  cliTemplates['node-opencode'] = { command: document.getElementById('cliOpencodeCmd').value.trim(), mode: document.getElementById('cliOpencodeMode').value };
  await fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      apiKeys: {
        gemini: document.getElementById('keyGemini').value,
        siliconflow: document.getElementById('keySiliconflow').value,
        openrouter: document.getElementById('keyOpenrouter').value,
        deepseek: document.getElementById('keyDeepseek').value
      },
      cliTemplates
    })
  });
  closeModal('configModal');
}

function escapeHtml(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

initCanvasInteraction();
connectWebSocket();