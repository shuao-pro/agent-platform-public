/**
 * 控制台前端：零依赖、零构建。
 *
 * 职责边界：只做「显示 + 发请求」。所有判断（谁完成了、谁失联了）
 * 都来自后端 JSON——前端不推断状态，否则同一个台账会有两套解释。
 *
 * 双语：沿用 core/i18n.mjs 的约定，文案就地写成 t(中文, English)。
 * 静态骨架（index.html）走 data-i18n + I18N 表；动态渲染全部经过 t()。
 */

const $ = (sel, root) => (root || document).querySelector(sel);
// 绑事件前先确认锚点存在：id 打错时报的是「null 没有 addEventListener」，
// 从栈里看不出是哪个选择器错了（白屏排查就是在这上面绕了一圈）。
const bind = (sel, type, fn) => {
  const el = $(sel);
  if (!el) throw new Error('console: missing element ' + sel);
  el.addEventListener(type, fn);
};

// ── 语言 ───────────────────────────────────────────────
const LANG_KEY = 'ap-console-lang';

function normalizeLang(v) {
  const s = String(v === null || v === undefined ? '' : v).trim().toLowerCase();
  return s.indexOf('en') === 0 ? 'en' : 'zh';
}

let LANG = (() => {
  let saved = null;
  try {
    saved = localStorage.getItem(LANG_KEY);
  } catch (err) {
    saved = null;
  }
  if (saved === 'zh' || saved === 'en') return saved;
  const nav = typeof navigator === 'object' && navigator ? String(navigator.language || '') : '';
  return nav.toLowerCase().indexOf('en') === 0 ? 'en' : 'zh';
})();

const t = (zh, en) => (LANG === 'en' ? en : zh);

function setLang(v) {
  LANG = normalizeLang(v);
  try {
    localStorage.setItem(LANG_KEY, LANG);
  } catch (err) {
    /* 隐私模式禁写 localStorage 时只影响下次记忆，不影响本次切换 */
  }
  document.documentElement.lang = LANG === 'en' ? 'en' : 'zh-CN';
}

document.documentElement.lang = LANG === 'en' ? 'en' : 'zh-CN';

// 静态骨架的文案表。条目写成闭包而不是 [zh, en] 数组：
// 切换语言时重新求值即得当前语言，而每条文案仍然就地双写、紧跟在 t( 之后。
const I18N = {
  'app.title': () => t('Agent Platform · 控制台', 'Agent Platform · Console'),
  'brand.sub': () => t('控制台 · console', 'Console'),
  'rail.node': () => t('执行节点', 'Execution node'),
  'rail.connecting': () => t('连接中…', 'Connecting…'),
  'rail.plans': () => t('计划', 'Plans'),
  'rail.loading': () => t('载入中…', 'Loading…'),
  'head.select': () => t('选择计划', 'Select a plan'),
  'head.sub': () => t('左侧挑一个计划开始', 'Pick a plan on the left'),
  'live.label': () => t('实时', 'Live'),
  'live.title.idle': () => t('事件流未连接', 'Event stream not connected'),
  'btn.refresh': () => t('刷新', 'Refresh'),
  'btn.pull': () => t('拉取产物', 'Pull artifacts'),
  'btn.run': () => t('运行', 'Run'),
  'btn.stop': () => t('停止', 'Stop'),
  'card.dag': () => t('依赖图', 'Dependency graph'),
  'dag.empty': () => t('没有可绘制的任务', 'No tasks to draw'),
  'card.readout': () => t('运行读数', 'Readout'),
  'card.tasks': () => t('任务', 'Tasks'),
  'th.status': () => t('状态', 'Status'),
  'th.task': () => t('任务', 'Task'),
  'th.deps': () => t('依赖', 'Depends on'),
  'th.node': () => t('节点', 'Node'),
  'th.duration': () => t('耗时', 'Duration'),
  'th.attempts': () => t('尝试', 'Attempts'),
  'th.note': () => t('备注', 'Note'),
  'tab.log': () => t('日志', 'Log'),
  'tab.timeline': () => t('时间线', 'Timeline'),
  'tab.artifacts': () => t('产物', 'Artifacts'),
  'drawer.task': () => t('任务', 'Task'),
  'drawer.close': () => t('关闭', 'Close'),
  'lang.title': () => t('切换语言', 'Switch language'),
};

function applyStatic() {
  for (const el of document.querySelectorAll('[data-i18n]')) {
    const fn = I18N[el.dataset.i18n];
    if (fn) el.textContent = fn();
  }
  for (const el of document.querySelectorAll('[data-i18n-title]')) {
    const fn = I18N[el.dataset.i18nTitle];
    if (fn) el.title = fn();
  }
  for (const el of document.querySelectorAll('[data-i18n-aria-label]')) {
    const fn = I18N[el.dataset.i18nAriaLabel];
    if (fn) el.setAttribute('aria-label', fn());
  }
  document.title = I18N['app.title']();
  const toggle = $('#lang-toggle');
  // 按钮显示的是「另一种语言」的自称，本身不是可翻译文案：
  // 中文界面显示 EN，英文界面显示「中」。\u4e2d 即「中」，不参与 t() 双语。
  if (toggle) toggle.textContent = LANG === 'en' ? '\u4e2d' : 'EN';
}

// 语言切换后按当前 state 重画整套界面：静态骨架 + 所有动态区块。
// 文案是绘制结果的一部分，所以这里清空签名与布局缓存，强制全量重绘。
function rerender() {
  paint.sig.clear();
  dagLayout.key = '';
  applyStatic();
  renderNode(state.nodeInfo);
  renderMeta();
  renderRail(true);
  renderHead();
  renderStats(true);
  renderDag(true);
  renderReadout(true);
  renderTasks(true);
  renderDock(true);
  renderLive();
  renderDrawer(true);
}

const TOKEN = new URLSearchParams(location.search).get('token') || '';

const STATUS = {
  pending: { get label() { return t('待命', 'Idle'); }, cls: 's-pending', color: '#8595a9' },
  submitted: { get label() { return t('已提交', 'Submitted'); }, cls: 's-run', color: '#6cb6ff' },
  running: { get label() { return t('运行中', 'Running'); }, cls: 's-run', color: '#6cb6ff' },
  verifying: { get label() { return t('待验收', 'Verify'); }, cls: 's-verify', color: '#c79bf7' },
  suspect: { get label() { return t('失联', 'Suspect'); }, cls: 's-suspect', color: '#f3c463' },
  completed: { get label() { return t('完成', 'Done'); }, cls: 's-done', color: '#55d191' },
  failed: { get label() { return t('失败', 'Failed'); }, cls: 's-fail', color: '#ff8b88' },
  cancelled: { get label() { return t('取消', 'Cancelled'); }, cls: 's-cancel', color: '#e8a35c' },
  // 失联超预算、连取消都要不回来：不知道它到底跑没跑完。既不写成失败，也不写成取消。
  orphaned: { get label() { return t('未知', 'Unknown'); }, cls: 's-cancel', color: '#e8a35c' },
};

const state = {
  plans: [],
  invalid: [],
  meta: null,
  planId: null,
  detail: null,
  tab: 'log',
  logLines: [],
  logSeq: 0,
  logAuto: true,
  timeline: null,
  timelineLoading: false,
  artifacts: null,
  artifactsLoading: false,
  preview: null,
  selected: null,
  since: 0,
  es: null,
  nodeOk: false,
  nodeInfo: null,
  refreshing: false,
  live: 'idle',
  // 详情/日志请求的序号：切计划时旧请求可能晚到，晚到的一律丢弃，
  // 否则会把上一个计划的表格画进当前计划的标题下。
  detailSeq: 0,
  logSeqReq: 0,
  plansAt: 0,
  nodeAt: 0,
};

// ── 工具 ───────────────────────────────────────────────
function esc(s) {
  return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) => {
    if (c === '&') return '&amp;';
    if (c === '<') return '&lt;';
    if (c === '>') return '&gt;';
    if (c === '"') return '&quot;';
    return '&#39;';
  });
}

function fmtMs(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—';
  ms = Math.round(ms);
  if (ms < 1000) return ms + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + 's';
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return m + 'm' + String(s).padStart(2, '0') + 's';
}

function fmtBytes(n) {
  if (!n && n !== 0) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

function fmtClock(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
}

function fmtDateTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + fmtClock(ts);
}

function toast(msg, kind) {
  const old = $('.toast');
  if (old) old.remove();
  const n = document.createElement('div');
  n.className = 'toast' + (kind ? ' ' + kind : '');
  n.textContent = msg;
  document.body.appendChild(n);
  setTimeout(() => n.remove(), 4200);
}

async function api(path, opts) {
  const url = path + (TOKEN ? (path.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(TOKEN) : '');
  const res = await fetch(url, Object.assign({ headers: { Accept: 'application/json' } }, opts || {}));
  let body = null;
  try {
    body = await res.json();
  } catch (err) {
    body = null;
  }
  if (!res.ok) {
    const detail = body && (body.detail || body.error) ? String(body.detail || body.error) : 'HTTP ' + res.status;
    throw new Error(detail);
  }
  return body;
}

function chip(st) {
  const s = STATUS[st] || { label: st || '?', cls: 's-pending' };
  return '<span class="chip ' + s.cls + '">' + esc(s.label) + '</span>';
}

// ── 重绘节流 ───────────────────────────────────────────
// SSE 每秒可能推多条事件，而一次事件往往只改一个字段。这里给每个区块记一份
// 「上次绘制时的输入签名」，输入没变就跳过整段 innerHTML 重建。
// force=true（切语言、切计划）时无条件重绘：文案与布局缓存由调用方清空。
const paint = { sig: new Map() };
function unchanged(key, value) {
  const s = JSON.stringify(value);
  if (paint.sig.get(key) === s) return true;
  paint.sig.set(key, s);
  return false;
}

// ── 启动 ───────────────────────────────────────────────
async function boot() {
  applyStatic();
  wireEvents();
  try {
    state.meta = await api('/api/meta');
    renderMeta();
  } catch (err) {
    toast(t('读取 /api/meta 失败：', 'Failed to read /api/meta: ') + err.message, 'bad');
  }
  await loadPlans();
  const wanted = new URLSearchParams(location.search).get('plan');
  const pick = state.plans.find((p) => p.id === wanted) || state.plans.find((p) => p.has_state) || state.plans[0];
  if (pick) await selectPlan(pick.id);
  else renderHead();
  connect();
  refreshNode();
}

async function loadPlans(force) {
  // 同一批 SSE 事件可能连推多条 plans：250ms 内合并成一次请求。
  // 用户点「刷新」或首次加载时用 force 绕过合并。
  const now = Date.now();
  if (!force && now - state.plansAt < 250) return;
  state.plansAt = now;
  try {
    const data = await api('/api/plans');
    state.plans = data.plans || [];
    state.invalid = data.invalid || [];
    state.nodeOk = !!(data.node && data.node.ok);
    state.nodeInfo = data.node || null;
    renderRail();
    renderNode(data.node);
  } catch (err) {
    toast(t('读取计划列表失败：', 'Failed to read plan list: ') + err.message, 'bad');
  }
}

function renderMeta() {
  const el = $('#meta-line');
  if (!el) return;
  const m = state.meta;
  if (!m) {
    el.textContent = '—';
    return;
  }
  el.innerHTML = 'state ' + esc(m.state_dir) + '<br>plans ' + esc(m.plans_dir) + '<br>node ' + esc(m.node);
}

function renderNode(node) {
  const pill = $('#node-pill');
  const detail = $('#node-detail');
  if (!node) {
    pill.className = 'pill pill-idle';
    pill.textContent = t('未知', 'Unknown');
    detail.textContent = '—';
    return;
  }
  if (node.ok && node.health) {
    const h = node.health;
    pill.className = 'pill pill-ok';
    pill.textContent = t('在线', 'Online') + (h.version ? ' · ' + h.version : '');
    const workers = h.workers !== undefined ? h.workers : null;
    detail.textContent = (workers === null ? '' : workers + ' worker · ') + (node.events && node.events.connected ? t('事件流已连', 'Event stream connected') : t('事件流断', 'Event stream down'));
  } else {
    pill.className = 'pill pill-bad';
    pill.textContent = t('不可达', 'Unreachable');
    detail.textContent = String(node.error || '').slice(0, 120);
  }
}

async function refreshNode() {
  // health 心跳与 node.status 可能同时到：1 秒内只问一次。
  const now = Date.now();
  if (now - state.nodeAt < 1000) return;
  state.nodeAt = now;
  try {
    const node = await api('/api/node');
    state.nodeInfo = node;
    state.nodeOk = !!node.ok;
    renderNode(node);
  } catch (err) {
    /* 节点不通不影响看台账 */
  }
}

// ── 计划切换 ───────────────────────────────────────────
async function selectPlan(id) {
  if (!id) return;
  state.planId = id;
  state.selected = null;
  state.logLines = [];
  state.logSeq = 0;
  state.timeline = null;
  state.artifacts = null;
  state.preview = null;
  state.detail = null;
  // 换了计划，上一份渲染签名与 DAG 布局都不再成立。
  paint.sig.clear();
  dagLayout.key = '';
  closeDrawer();
  renderRail(true);
  const u = new URL(location.href);
  u.searchParams.set('plan', id);
  history.replaceState(null, '', u.toString());
  await loadDetail();
  await loadLog();
  if (state.tab === 'timeline') loadTimeline();
  if (state.tab === 'artifacts') loadArtifacts();
}

async function loadDetail() {
  const planId = state.planId;
  if (!planId) return;
  const seq = ++state.detailSeq;
  try {
    const detail = await api('/api/plan/' + encodeURIComponent(planId));
    // 期间切了计划，或已有更新的请求：这份结果已经过期，丢弃。
    if (seq !== state.detailSeq || planId !== state.planId) return;
    state.detail = detail;
    renderHead();
    renderStats();
    renderDag();
    renderReadout();
    renderTasks();
    renderDrawer();
  } catch (err) {
    if (seq !== state.detailSeq || planId !== state.planId) return;
    toast(t('读取计划详情失败：', 'Failed to read plan detail: ') + err.message, 'bad');
  }
}

async function loadLog() {
  const planId = state.planId;
  if (!planId) return;
  const seq = ++state.logSeqReq;
  try {
    const data = await api('/api/plan/' + encodeURIComponent(planId) + '/log?since=0');
    if (seq !== state.logSeqReq || planId !== state.planId) return;
    state.logLines = data.lines || [];
    state.logSeq = data.last_seq || 0;
    renderLog();
  } catch (err) {
    /* 日志不是关键路径 */
  }
}

async function loadTimeline() {
  if (!state.planId || state.timelineLoading) return;
  state.timelineLoading = true;
  renderDock();
  try {
    state.timeline = await api('/api/plan/' + encodeURIComponent(state.planId) + '/timeline');
  } catch (err) {
    state.timeline = { events: [], node_errors: [{ task_id: '*', error: err.message }] };
  }
  state.timelineLoading = false;
  renderDock();
}

async function loadArtifacts() {
  if (!state.planId || state.artifactsLoading) return;
  state.artifactsLoading = true;
  renderDock();
  try {
    state.artifacts = await api('/api/plan/' + encodeURIComponent(state.planId) + '/artifacts');
  } catch (err) {
    state.artifacts = { files: [], root: '', error: err.message };
  }
  state.artifactsLoading = false;
  renderDock();
}

// ── 渲染：左栏 ─────────────────────────────────────────
function renderRail(force) {
  if (!force && unchanged('rail', [state.planId, state.plans])) return;
  $('#plan-count').textContent = String(state.plans.length);
  const list = $('#plan-list');
  if (!state.plans.length) {
    list.innerHTML = t('<div class="rail-note">plans 目录里没有计划文件</div>', '<div class="rail-note">No plan files in the plans directory</div>');
    return;
  }
  const parts = [];
  for (const p of state.plans) {
    const c = p.counts || {};
    const total = p.tasks || 0;
    const done = c.completed || 0;
    const bad = (c.failed || 0) + (c.cancelled || 0);
    const live = (c.running || 0) + (c.submitted || 0);
    const verify = c.verifying || 0;
    const suspect = c.suspect || 0;
    const seg = [];
    if (done) seg.push('<i style="width:' + (done / total) * 100 + '%;background:#2fbf71"></i>');
    if (verify) seg.push('<i style="width:' + (verify / total) * 100 + '%;background:#b07cf0"></i>');
    if (live) seg.push('<i style="width:' + (live / total) * 100 + '%;background:#4c9aff"></i>');
    if (suspect) seg.push('<i style="width:' + (suspect / total) * 100 + '%;background:#f2b632"></i>');
    if (bad) seg.push('<i style="width:' + (bad / total) * 100 + '%;background:#ef5350"></i>');
    const active = p.id === state.planId ? ' active' : '';
    const invalid = p.invalid ? ' invalid' : '';
    parts.push(
      '<button type="button" class="plan' + active + invalid + '" data-plan="' + esc(p.id) + '">' +
        '<div class="plan-top"><span class="plan-id">' + esc(p.id) + '</span>' +
        '<span class="mono-sm">' + done + '/' + total + '</span></div>' +
        '<div class="mini-bar">' + seg.join('') + '</div>' +
        '<div class="plan-meta"><span>' + (p.invalid ? t('协议校验未过', 'Plan invalid') : (p.running ? t('运行中', 'Running') : (p.has_state ? fmtDateTime(p.updated_at) : t('未运行', 'Not run')))) +
        '</span><span>' + (p.max_concurrency || 4) + t(' 并发', ' concurrent') + '</span></div>' +
      '</button>'
    );
  }
  list.innerHTML = parts.join('');
}

// ── 渲染：头部 / 指标 ──────────────────────────────────
function renderHead() {
  const d = state.detail;
  if (!d) {
    const has = state.plans.length > 0;
    $('#plan-title').textContent = has ? t('选择计划', 'Select a plan') : t('没有可用的计划', 'No plans available');
    $('#plan-sub').textContent = has ? t('左侧挑一个计划开始', 'Pick a plan on the left') : '';
    return;
  }
  $('#plan-title').textContent = d.plan.id;
  // 路径分隔符随平台变化：控制面可能在 Windows（\）也可能在 mac/Linux（/），
  // 只按一种分隔符剥前缀，另一种平台下会把绝对路径整条显示出来。
  const dir = state.meta && state.meta.plans_dir;
  let rel = d.plan.file || '';
  if (dir && rel.startsWith(dir)) rel = rel.slice(dir.length).replace(/^[\\/]+/, '');
  $('#plan-sub').textContent = rel + ' · ' + d.plan.tasks + t(' 任务 · 并发 ', ' tasks · concurrency ') + d.plan.max_concurrency + (d.plan.max_runtime_s ? t(' · 预算 ', ' · budget ') + fmtMs(d.plan.max_runtime_s * 1000) : '');
  const runBtn = $('#btn-run');
  const stopBtn = $('#btn-stop');
  runBtn.disabled = !!(d.run && d.run.running) || !(state.meta && state.meta.allow_run);
  stopBtn.disabled = !(d.run && d.run.running);
  runBtn.title = state.meta && state.meta.allow_run ? t('启动 orchestrator.mjs run', 'Start orchestrator.mjs run') : t('当前监听地址不允许运行计划', 'Running plans is not allowed from this listen address');
}

function renderStats(force) {
  const d = state.detail;
  const box = $('#stats');
  if (!force && unchanged('stats', d ? [d.progress, d.counts] : null)) return;
  if (!d) {
    box.innerHTML = '';
    return;
  }
  const pr = d.progress;
  const pct = pr.percent || 0;
  const bar = [];
  const total = pr.total || 1;
  if (d.counts.completed) bar.push('<i style="width:' + (d.counts.completed / total) * 100 + '%;background:#2fbf71"></i>');
  if (d.counts.verifying) bar.push('<i style="width:' + (d.counts.verifying / total) * 100 + '%;background:#b07cf0"></i>');
  if (d.counts.running || d.counts.submitted) bar.push('<i style="width:' + (((d.counts.running || 0) + (d.counts.submitted || 0)) / total) * 100 + '%;background:#4c9aff"></i>');
  if (d.counts.suspect) bar.push('<i style="width:' + (d.counts.suspect / total) * 100 + '%;background:#f2b632"></i>');
  if (d.counts.failed) bar.push('<i style="width:' + (d.counts.failed / total) * 100 + '%;background:#ef5350"></i>');
  if (d.counts.cancelled) bar.push('<i style="width:' + (d.counts.cancelled / total) * 100 + '%;background:#e8a35c"></i>');
  if (d.counts.orphaned) bar.push('<i style="width:' + (d.counts.orphaned / total) * 100 + '%;background:#8a6a3a"></i>');
  box.innerHTML =
    t('<div class="stat"><div class="stat-label">完成</div><div class="stat-value">', '<div class="stat"><div class="stat-label">Completed</div><div class="stat-value">') + pr.done + '/' + pr.total + '</div>' +
      '<div class="stacked">' + bar.join('') + '</div>' +
      '<div class="stat-foot">' + pct + '% · ' + (pr.final ? t('已收尾', 'Finalized') : t('进行中', 'In progress')) + '</div></div>' +
    t('<div class="stat"><div class="stat-label">运行中</div><div class="stat-value" style="color:#6cb6ff">', '<div class="stat"><div class="stat-label">Running</div><div class="stat-value" style="color:#6cb6ff">') + pr.live + '</div>' +
      t('<div class="stat-foot">提交 + 执行</div></div>', '<div class="stat-foot">Submitted + running</div></div>') +
    t('<div class="stat"><div class="stat-label">待验收</div><div class="stat-value" style="color:#c79bf7">', '<div class="stat"><div class="stat-label">Awaiting verify</div><div class="stat-value" style="color:#c79bf7">') + pr.awaiting + '</div>' +
      t('<div class="stat-foot">谓词已过、等结论</div></div>', '<div class="stat-foot">Predicates passed, awaiting verdict</div></div>') +
    t('<div class="stat"><div class="stat-label">失联</div><div class="stat-value" style="color:#f3c463">', '<div class="stat"><div class="stat-label">Suspect</div><div class="stat-value" style="color:#f3c463">') + pr.suspect + '</div>' +
      t('<div class="stat-foot">不知道 ≠ 失败</div></div>', '<div class="stat-foot">Unknown ≠ failure</div></div>') +
    t('<div class="stat"><div class="stat-label">异常</div><div class="stat-value" style="color:#ff8b88">', '<div class="stat"><div class="stat-label">Errors</div><div class="stat-value" style="color:#ff8b88">') + pr.bad + '</div>' +
      t('<div class="stat-foot">失败 ', '<div class="stat-foot">Failed ') + (d.counts.failed || 0) + t(' · 取消 ', ' · Cancelled ') + (d.counts.cancelled || 0) +
      (d.counts.orphaned ? t(' · 未知 ', ' · Unknown ') + d.counts.orphaned : '') + '</div></div>';
}

// ── 渲染：DAG ──────────────────────────────────────────
// 布局只取决于「任务 id + 依赖」，与状态无关。运行中每秒刷新时状态在变，
// 但布局不变，缓存下来就不必每帧重算 rank 与坐标。
let dagLayout = { key: '', value: null };

function layoutFor(tasks) {
  const key = tasks.map((x) => x.id + ':' + (x.depends_on || []).join(',')).join('|');
  if (dagLayout.key === key && dagLayout.value) return dagLayout.value;
  const value = layoutDag(tasks);
  dagLayout = { key, value };
  return value;
}

function layoutDag(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const rank = new Map();
  const visiting = new Set();
  const rankOf = (id) => {
    if (rank.has(id)) return rank.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const node = byId.get(id);
    const deps = ((node && node.depends_on) || []).filter((x) => byId.has(x));
    let r = 0;
    for (const dep of deps) r = Math.max(r, rankOf(dep) + 1);
    visiting.delete(id);
    rank.set(id, r);
    return r;
  };
  for (const task of tasks) rankOf(task.id);
  const cols = new Map();
  for (const task of tasks) {
    const r = rank.get(task.id) || 0;
    if (!cols.has(r)) cols.set(r, []);
    cols.get(r).push(task.id);
  }
  const maxCol = Math.max(0, ...[...cols.keys()]);
  const rows = Math.max(1, ...[...cols.values()].map((v) => v.length));
  const W = 176;
  const H = 54;
  const GX = 64;
  const GY = 14;
  const PAD = 10;
  const pos = new Map();
  for (const [r, ids] of cols) {
    ids.forEach((id, i) => {
      pos.set(id, { x: PAD + r * (W + GX), y: PAD + i * (H + GY) });
    });
  }
  const width = PAD * 2 + (maxCol + 1) * W + maxCol * GX;
  const height = PAD * 2 + rows * H + (rows - 1) * GY;
  return { pos, width, height, W, H, cols };
}

function renderDag(force) {
  const d = state.detail;
  const box = $('#dag');
  if (!force && unchanged('dag', d ? [d.tasks, (d.critical_path && d.critical_path.chain) || []] : null)) return;
  if (!d || !d.tasks.length) {
    box.innerHTML = t('<div class="empty">没有可绘制的任务</div>', '<div class="empty">No tasks to draw</div>');
    $('#dag-legend').innerHTML = '';
    return;
  }
  const L = layoutFor(d.tasks);
  const byId = new Map(d.tasks.map((task) => [task.id, task]));
  const cpSet = new Set((d.critical_path && d.critical_path.chain) || []);
  const svg = [];
  svg.push('<svg width="' + L.width + '" height="' + L.height + '" viewBox="0 0 ' + L.width + ' ' + L.height + '" xmlns="http://www.w3.org/2000/svg">');
  svg.push('<defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="#35506e"/></marker>' +
    '<marker id="arrow-done" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="#2fbf71"/></marker></defs>');
  for (const task of d.tasks) {
    const from = L.pos.get(task.id);
    for (const dep of task.depends_on || []) {
      const to = L.pos.get(dep);
      if (!from || !to) continue;
      const x1 = to.x + L.W;
      const y1 = to.y + L.H / 2;
      const x2 = from.x;
      const y2 = from.y + L.H / 2;
      const dx = Math.max(26, (x2 - x1) / 2);
      const done = (byId.get(dep) || {}).status === 'completed';
      svg.push('<path d="M' + x1 + ',' + y1 + ' C' + (x1 + dx) + ',' + y1 + ' ' + (x2 - dx) + ',' + y2 + ' ' + x2 + ',' + y2 + '" fill="none" stroke="' + (done ? '#2fbf71' : '#35506e') + '" stroke-width="1.4" stroke-dasharray="' + (done ? '0' : '4 3') + '" marker-end="url(#' + (done ? 'arrow-done' : 'arrow') + ')" opacity="' + (done ? '0.55' : '0.8') + '"/>');
    }
  }
  for (const task of d.tasks) {
    const p = L.pos.get(task.id);
    const s = STATUS[task.status] || STATUS.pending;
    const cp = cpSet.has(task.id);
    const idText = task.id.length > 21 ? task.id.slice(0, 20) + '…' : task.id;
    const who = task.executor === 'mac' ? 'mac' : task.executor === 'windows' ? 'win' : '';
    const sub = s.label + (who ? ' · ' + who : '') + (task.elapsed_ms ? ' · ' + fmtMs(task.elapsed_ms) : '');
    svg.push('<g class="dag-node" data-task="' + esc(task.id) + '" style="cursor:pointer">');
    svg.push('<title>' + esc(task.id + '\n' + (task.prompt || '').slice(0, 240)) + '</title>');
    svg.push('<rect x="' + p.x + '" y="' + p.y + '" width="' + L.W + '" height="' + L.H + '" rx="9" fill="' + (cp ? 'rgba(76,154,255,0.08)' : '#131e2c') + '" stroke="' + (cp ? '#4c9aff' : '#22334a') + '" stroke-width="' + (cp ? 1.6 : 1) + '"/>');
    svg.push('<rect x="' + p.x + '" y="' + p.y + '" width="3" height="' + L.H + '" rx="1.5" fill="' + s.color + '"/>');
    svg.push('<text x="' + (p.x + 13) + '" y="' + (p.y + 21) + '" fill="#d7e5f5" font-size="11.5" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">' + esc(idText) + '</text>');
    svg.push('<text x="' + (p.x + 13) + '" y="' + (p.y + 39) + '" fill="' + s.color + '" font-size="10.5" font-family="system-ui, sans-serif">' + esc(sub) + '</text>');
    svg.push('</g>');
  }
  svg.push('</svg>');
  box.innerHTML = svg.join('');

  const seen = [];
  for (const task of d.tasks) if (seen.indexOf(task.status) < 0) seen.push(task.status);
  $('#dag-legend').innerHTML = seen.map((st) => {
    const s = STATUS[st] || STATUS.pending;
    return '<span><b style="background:' + s.color + '"></b>' + esc(s.label) + '</span>';
  }).join('') + t('<span><b style="background:#4c9aff"></b>关键路径</span>', '<span><b style="background:#4c9aff"></b>Critical path</span>');
}

// ── 渲染：读数 ─────────────────────────────────────────
function renderReadout(force) {
  const d = state.detail;
  const box = $('#readout');
  if (!force && unchanged('readout', d ? [d.stats, d.critical_path, d.diagnosis, d.ledger, d.run, d.plan.tasks, d.progress.final] : null)) return;
  if (!d) {
    box.innerHTML = '';
    return;
  }
  const cp = d.critical_path || { chain: [], len_ms: 0 };
  const st = d.stats || {};
  const rows = [];
  rows.push([t('关键路径', 'Critical path'), cp.chain.length ? cp.chain.join(' → ') + ' <small>(' + fmtMs(cp.len_ms) + ')</small>' : '—']);
  rows.push([t('墙钟', 'Wall clock'), fmtMs(st.wall_ms) + (d.progress.final ? t(' <small>已收尾</small>', ' <small>Finalized</small>') : t(' <small>进行中</small>', ' <small>In progress</small>'))]);
  rows.push([t('任务耗时之和', 'Sum of task time'), fmtMs(st.sum_ms)]);
  const note = st.speedup && st.speedup < 1.15 && d.plan.tasks > 1
    ? (st.retries_any ? t(' <small>被重试退避串起</small>', ' <small>Serialized by retry backoff</small>') : t(' <small>未并行</small>', ' <small>Not parallel</small>'))
    : '';
  rows.push([t('并行度', 'Parallelism'), (st.speedup || 0).toFixed(2) + 'x' + note]);
  if (st.slowest && st.slowest.length) rows.push([t('最慢任务', 'Slowest tasks'), st.slowest.map((x) => x.id + ' ' + fmtMs(x.ms)).join(t('，', ', '))]);
  if (st.retries && st.retries.length) rows.push([t('重试', 'Retries'), st.retries.join(t('，', ', '))]);
  if (d.diagnosis.isolated.length) {
    rows.push([t('隔离分支', 'Isolated branches'), d.diagnosis.isolated.map((x) => x.id + ' → ' + (x.branch || '?')).join('<br>')]);
  }
  rows.push([t('台账', 'Ledger'), d.ledger.exists ? esc(d.ledger.path) + t('<br><small>更新于 ', '<br><small>Updated ') + fmtDateTime(d.ledger.updated_at) + '</small>' : t('<small>还没有台账（未运行过）</small>', '<small>No ledger yet (never run)</small>')]);
  if (d.run && d.run.pid) rows.push([t('编排器', 'Orchestrator'), 'pid ' + d.run.pid + (d.run.running ? t(' <small>运行中</small>', ' <small>running</small>') : t(' <small>已退出 code=', ' <small>exited code=') + (d.run.exit ? d.run.exit.code : '?') + '</small>')]);
  box.innerHTML = rows.map((r) => '<div class="kv"><span class="k">' + r[0] + '</span><span class="v">' + r[1] + '</span></div>').join('');
}

// ── 渲染：任务表 ───────────────────────────────────────
function taskNote(task) {
  if (task.status === 'failed') return { text: String(task.error || t('失败', 'Failed')).slice(0, 300), cls: 'bad' };
  if (task.status === 'orphaned') return { text: String(task.error || t('不知道有没有跑完', "Don't know whether it finished")), cls: 'bad' };
  if (task.status === 'cancelled') return { text: t('上游失败后被取消（不是独立故障）', 'Cancelled after upstream failure (not an independent fault)'), cls: 'warn' };
  if (task.status === 'suspect') {
    const forS = task.suspect_since ? t(' · 已 ', ' · for ') + fmtMs(Date.now() - task.suspect_since) : '';
    return { text: (task.suspect_reason || t('联系不上节点', 'Cannot reach node')) + forS + t('（不是失败）', ' (not a failure)'), cls: 'warn' };
  }
  if (task.status === 'verifying') return { text: String(task.validation || t('等待验收结论', 'Awaiting verdict')), cls: '' };
  if (task.status === 'pending' && task.next_attempt_at && task.next_attempt_at > Date.now()) {
    return { text: t('退避重试，还有 ', 'Retry backoff, ') + fmtMs(task.next_attempt_at - Date.now()), cls: 'warn' };
  }
  if (task.status === 'completed' && task.worktree && task.worktree.branch) return { text: t('改动在分支 ', 'Changes on branch ') + task.worktree.branch + t('，未自动合并', ', not auto-merged'), cls: '' };
  if (task.status === 'completed') return { text: String(task.validation || t('完成', 'Done')), cls: '' };
  return { text: '', cls: '' };
}

function renderTasks(force) {
  const d = state.detail;
  const body = $('#task-rows');
  // 失联/退避的备注里带「已经多久」，每秒都在变；这类计划才把秒级时间放进签名，
  // 其余计划不必为了一个不变的备注每秒重画整张表。
  const timeSensitive = !!d && d.tasks.some((x) => x.status === 'suspect' || (x.status === 'pending' && x.next_attempt_at));
  const sig = d
    ? [state.selected, timeSensitive ? Math.floor(Date.now() / 1000) : 0,
        d.tasks.map((x) => [x.id, x.status, x.attempts, x.elapsed_ms, x.error, x.validation, x.suspect_reason, x.worktree && x.worktree.branch])]
    : null;
  if (!force && unchanged('tasks', sig)) return;
  if (!d) {
    body.innerHTML = '';
    return;
  }
  const rows = [];
  for (const task of d.tasks) {
    const note = taskNote(task);
    const deps = (task.depends_on || []).join(',') || '—';
    const who = task.executor === 'mac' ? 'mac' : task.executor === 'windows' ? 'win' : '—';
    const sel = state.selected === task.id ? ' class="sel"' : '';
    rows.push(
      '<tr data-task="' + esc(task.id) + '"' + sel + '>' +
        '<td>' + chip(task.status) + '</td>' +
        '<td><span class="tid">' + esc(task.id) + '</span>' + (task.isolate ? ' <span class="mono-sm">wt</span>' : '') + '</td>' +
        '<td class="mono-sm">' + esc(deps) + '</td>' +
        '<td class="mono-sm">' + esc(who) + '</td>' +
        '<td class="mono-sm">' + fmtMs(task.elapsed_ms) + '</td>' +
        '<td class="mono-sm">' + (task.attempts || 0) + '</td>' +
        '<td><div class="note ' + note.cls + '">' + esc(note.text) + '</div></td>' +
      '</tr>'
    );
  }
  body.innerHTML = rows.join('');
  const failed = d.tasks.filter((task) => task.status === 'failed').length;
  const suspect = d.tasks.filter((task) => task.status === 'suspect').length;
  $('#task-hint').textContent = failed ? failed + t(' 个失败', ' failed') : suspect ? suspect + t(' 个失联', ' suspect') : '';
}

// ── 渲染：dock ─────────────────────────────────────────
function renderDock() {
  for (const tab of document.querySelectorAll('.tab')) {
    tab.classList.toggle('active', tab.dataset.tab === state.tab);
  }
  const tools = $('#dock-tools');
  const body = $('#dock-body');
  if (state.tab === 'log') {
    tools.innerHTML = '<label class="mono-sm" style="display:flex;align-items:center;gap:6px;cursor:pointer">' +
      '<input type="checkbox" id="log-auto"' + (state.logAuto ? ' checked' : '') + t('> 跟随</label>', '> Follow</label>') +
      t('<button class="btn" id="log-clear">清空</button>', '<button class="btn" id="log-clear">Clear</button>');
    renderLog();
    return;
  }
  if (state.tab === 'timeline') {
    tools.innerHTML = t('<button class="btn" id="tl-refresh">重取</button>', '<button class="btn" id="tl-refresh">Refetch</button>');
    if (state.timelineLoading) {
      body.innerHTML = t('<div class="empty">合并本地与节点事件…</div>', '<div class="empty">Merging local and node events…</div>');
      return;
    }
    const tl = state.timeline;
    if (!tl) {
      body.innerHTML = t('<div class="empty">点「重取」加载时间线</div>', '<div class="empty">Click "Refetch" to load the timeline</div>');
      return;
    }
    if (!tl.events || !tl.events.length) {
      body.innerHTML = t('<div class="empty">这次运行还没有可合并的事件</div>', '<div class="empty">No mergeable events in this run</div>') +
        ((tl.node_errors || []).length ? t('<div class="hint">节点事件不可用：', '<div class="hint">Node events unavailable: ') + esc(tl.node_errors[0].error) + '</div>' : '');
      return;
    }
    const t0 = tl.events[0].ts;
    const rows = tl.events.map((ev) => {
      const rel = '+' + fmtMs(ev.ts - t0);
      const cls = /fail|error|reject/.test(ev.what) ? 'bad' : /completed|done/.test(ev.what) ? 'good' : /suspect|cancel/.test(ev.what) ? 'warn' : '';
      return '<div class="tl-row ' + cls + '"><span class="rel">' + rel + '</span>' +
        '<span class="src">' + esc(ev.src) + '</span>' +
        '<span class="id">' + esc(ev.id) + '</span>' +
        '<span class="what">' + esc(ev.what) + '</span>' +
        '<span class="detail">' + esc(ev.detail || '') + '</span></div>';
    });
    body.innerHTML = '<div class="tl">' + rows.join('') + '</div>';
    return;
  }
  // artifacts
  tools.innerHTML = t('<button class="btn" id="art-pull">拉取</button><button class="btn" id="art-refresh">刷新</button>', '<button class="btn" id="art-pull">Pull</button><button class="btn" id="art-refresh">Refresh</button>');
  if (state.artifactsLoading) {
    body.innerHTML = t('<div class="empty">正在读产物目录…</div>', '<div class="empty">Reading artifact directory…</div>');
    return;
  }
  const a = state.artifacts;
  if (!a) {
    body.innerHTML = t('<div class="empty">点「拉取」或「刷新」查看产物</div>', '<div class="empty">Click "Pull" or "Refresh" to view artifacts</div>');
    return;
  }
  if (!a.files || !a.files.length) {
    body.innerHTML = t('<div class="empty">还没有落盘的产物', '<div class="empty">No artifacts on disk yet') + (a.root ? t('（', ' (') + esc(a.root) + t('）', ')') : '') + '</div>';
    return;
  }
  const rows = a.files.map((f) => {
    const sel = state.preview && state.preview.path === f.path ? ' class="sel"' : '';
    return '<tr data-art="' + esc(f.path) + '"' + sel + '>' +
      '<td class="mono-sm">' + esc(f.task_id) + '</td>' +
      '<td class="p">' + esc(f.path) + '</td>' +
      '<td class="size">' + fmtBytes(f.size) + '</td>' +
      '<td class="time">' + fmtDateTime(f.mtime_ms) + '</td></tr>';
  });
  let html = t('<table class="arts"><thead><tr><th style="width:150px">任务</th><th>路径</th><th style="width:84px">大小</th><th style="width:118px">时间</th></tr></thead><tbody>', '<table class="arts"><thead><tr><th style="width:150px">Task</th><th>Path</th><th style="width:84px">Size</th><th style="width:118px">Time</th></tr></thead><tbody>') + rows.join('') + '</tbody></table>';
  if (state.preview) {
    html += '<div class="preview"><div class="preview-head"><span>' + esc(state.preview.path) + '</span><span>' + (state.preview.binary ? t('二进制（已下载）', 'Binary (downloaded)') : (state.preview.size || 0) + ' B') + '</span></div><pre>' + esc(state.preview.text || '') + '</pre></div>';
  }
  body.innerHTML = html;
}

function renderLog() {
  const body = $('#dock-body');
  if (!body || state.tab !== 'log') return;
  const lines = state.logLines.slice(-800);
  body.innerHTML = '<pre class="log">' + lines.map((l) =>
    '<div class="ln ' + (l.stream === 'err' ? 'err' : '') + '"><span class="t">' + fmtClock(l.ts) + '</span><span class="x">' + esc(l.text) + '</span></div>'
  ).join('') + '</pre>';
  if (state.logAuto) body.scrollTop = body.scrollHeight;
}

// ── 抽屉 ───────────────────────────────────────────────
function openDrawer(id) {
  state.selected = id;
  renderTasks();
  renderDrawer();
}

function closeDrawer() {
  state.selected = null;
  const d = $('#drawer');
  if (d) d.hidden = true;
  renderTasks();
}

function renderDrawer(force) {
  const drawer = $('#drawer');
  const d = state.detail;
  if (!drawer) return;
  if (!state.selected || !d) {
    drawer.hidden = true;
    return;
  }
  const task = d.tasks.find((x) => x.id === state.selected);
  if (!task) {
    drawer.hidden = true;
    return;
  }
  if (!force && unchanged('drawer', [state.selected, task])) return;
  drawer.hidden = false;
  $('#drawer-title').innerHTML = '<span class="tid">' + esc(task.id) + '</span> &nbsp;' + chip(task.status);
  const blocks = [];
  const field = (label, value, pre) => {
    if (value === null || value === undefined || value === '') return '';
    return '<div class="field"><div class="field-label">' + label + '</div>' + (pre ? '<pre>' + esc(value) + '</pre>' : '<div class="plain">' + esc(value) + '</div>') + '</div>';
  };
  blocks.push('<div class="field"><div class="field-label">' + t('状态', 'Status') + '</div><div class="plain">' +
    chip(task.status) + t(' · 尝试 ', ' · Attempts ') + (task.attempts || 0) + '/' + (task.max_attempts || 3) +
    t(' · 执行 ', ' · Executor ') + (task.executor || '—') + t(' · 耗时 ', ' · Duration ') + fmtMs(task.elapsed_ms) + '</div></div>');
  blocks.push(field(t('依赖', 'Depends on'), (task.depends_on || []).join(', ') || t('无', 'none')));
  blocks.push(field(t('通行/声明', 'Gates / declarations'), [task.runtime !== 'auto' ? 'runtime=' + task.runtime : '', task.affinity ? 'affinity=' + task.affinity : '', task.isolate ? 'isolate' : '', task.cwd ? 'cwd=' + task.cwd : '', task.timeout_s ? 'timeout=' + task.timeout_s + 's' : ''].filter(Boolean).join('  ')));
  blocks.push(field(t('验收谓词', 'Acceptance predicate'), task.expect));
  if (task.error) blocks.push(field(t('错误', 'Error'), task.error, true));
  if (task.validation) blocks.push(field(t('验收结论', 'Verdict'), task.validation, true));
  if (task.worktree && task.worktree.branch) {
    blocks.push(field(t('隔离工作树', 'Isolation worktree'), t('分支 ', 'Branch ') + task.worktree.branch + '\n' + (task.worktree.path || '') + t('\n\nworktree 不自动合并：\ngit -C <repo> merge --no-ff ', '\n\nworktree is not auto-merged:\ngit -C <repo> merge --no-ff ') + task.worktree.branch, true));
  }
  if (task.gateway_task_id) blocks.push(field(t('节点任务号', 'Node task id'), task.gateway_task_id));
  blocks.push(field(t('提示词', 'Prompt'), task.prompt, true));
  $('#drawer-body').innerHTML = blocks.join('');
}

// ── 交互 ───────────────────────────────────────────────
function wireEvents() {
  bind('#plan-list', 'click', (ev) => {
    const btn = ev.target.closest('[data-plan]');
    if (btn) selectPlan(btn.dataset.plan);
  });
  bind('#task-rows', 'click', (ev) => {
    const tr = ev.target.closest('tr[data-task]');
    if (tr) openDrawer(tr.dataset.task);
  });
  bind('#dag', 'click', (ev) => {
    const g = ev.target.closest('[data-task]');
    if (g) openDrawer(g.dataset.task);
  });
  bind('#drawer-close', 'click', closeDrawer);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') closeDrawer();
  });

  bind('#lang-toggle', 'click', () => {
    setLang(LANG === 'en' ? 'zh' : 'en');
    rerender();
  });

  bind('#tabs', 'click', (ev) => {
    const tab = ev.target.closest('.tab');
    if (!tab) return;
    state.tab = tab.dataset.tab;
    renderDock();
    if (state.tab === 'timeline' && !state.timeline) loadTimeline();
    if (state.tab === 'artifacts' && !state.artifacts) loadArtifacts();
  });

  bind('#btn-refresh', 'click', async () => {
    await loadPlans(true);
    await loadDetail();
    await loadLog();
    if (state.tab === 'timeline') { state.timeline = null; await loadTimeline(); }
    if (state.tab === 'artifacts') { state.artifacts = null; await loadArtifacts(); }
    toast(t('已刷新', 'Refreshed'));
  });

  bind('#btn-run', 'click', async () => {
    if (!state.planId) return;
    try {
      const res = await api('/api/plan/' + encodeURIComponent(state.planId) + '/run', { method: 'POST' });
      toast(t('已启动编排器 pid=', 'Orchestrator started pid=') + res.pid, 'good');
      state.tab = 'log';
      renderDock();
      setTimeout(loadDetail, 400);
    } catch (err) {
      toast(t('启动失败：', 'Failed to start: ') + err.message, 'bad');
    }
  });

  bind('#btn-stop', 'click', async () => {
    if (!state.planId) return;
    try {
      await api('/api/plan/' + encodeURIComponent(state.planId) + '/stop', { method: 'POST' });
      toast(t('已请求停止', 'Stop requested'));
    } catch (err) {
      toast(t('停止失败：', 'Failed to stop: ') + err.message, 'bad');
    }
  });

  bind('#btn-pull', 'click', pullArtifacts);

  bind('#dock-tools', 'click', async (ev) => {
    if (ev.target.id === 'log-clear') {
      state.logLines = [];
      renderLog();
    } else if (ev.target.id === 'tl-refresh') {
      state.timeline = null;
      loadTimeline();
    } else if (ev.target.id === 'art-refresh') {
      state.artifacts = null;
      loadArtifacts();
    } else if (ev.target.id === 'art-pull') {
      await pullArtifacts();
    }
  });
  bind('#dock-tools', 'change', (ev) => {
    if (ev.target.id === 'log-auto') state.logAuto = !!ev.target.checked;
  });
  bind('#dock-body', 'click', async (ev) => {
    const tr = ev.target.closest('tr[data-art]');
    if (!tr) return;
    await previewArtifact(tr.dataset.art);
  });
}

async function pullArtifacts() {
  if (!state.planId) return;
  toast(t('正在拉取产物…', 'Pulling artifacts…'));
  try {
    const res = await api('/api/plan/' + encodeURIComponent(state.planId) + '/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    toast(t('产物：+', 'Artifacts: +') + res.pulled + t(' 个，', ' files, ') + fmtBytes(res.bytes) + (res.missing && res.missing.length ? t('，', ', ') + res.missing.length + t(' 个缺失', ' missing') : ''), res.missing && res.missing.length ? 'bad' : 'good');
    state.artifacts = null;
    if (state.tab === 'artifacts') await loadArtifacts();
  } catch (err) {
    toast(t('拉取失败：', 'Pull failed: ') + err.message, 'bad');
  }
}

async function previewArtifact(relPath) {
  if (!state.planId) return;
  try {
    const url = '/api/plan/' + encodeURIComponent(state.planId) + '/artifact?path=' + encodeURIComponent(relPath) + (TOKEN ? '&token=' + encodeURIComponent(TOKEN) : '');
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const ct = res.headers.get('Content-Type') || '';
    if (ct.indexOf('application/octet-stream') >= 0) {
      state.preview = { path: relPath, binary: true, text: t('（二进制文件，已通过下载返回）', '(Binary file, returned as a download)') };
    } else {
      const text = await res.text();
      state.preview = { path: relPath, text: text.slice(0, 200000), size: text.length };
    }
    renderDock();
  } catch (err) {
    toast(t('读取产物失败：', 'Failed to read artifact: ') + err.message, 'bad');
  }
}

// ── SSE ────────────────────────────────────────────────
function renderLive() {
  const dot = $('#live-dot');
  if (!dot) return;
  dot.className = 'live' + (state.live === 'on' ? ' on' : state.live === 'err' ? ' err' : '');
  dot.title = state.live === 'on'
    ? t('事件流已连接', 'Event stream connected')
    : state.live === 'err'
      ? t('事件流断开，2 秒后重连', 'Event stream down, reconnecting in 2s')
      : t('事件流未连接', 'Event stream not connected');
}

let refreshTimer = null;
function scheduleRefresh(delay) {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    loadDetail();
    renderRail();
  }, delay || 350);
}

function connect() {
  if (state.es) {
    state.es.close();
    state.es = null;
  }
  const q = '/api/stream?since=' + state.since + (TOKEN ? '&token=' + encodeURIComponent(TOKEN) : '');
  const es = new EventSource(q);
  state.es = es;
  state.live = 'idle';
  renderLive();

  es.onopen = () => {
    state.live = 'on';
    renderLive();
  };
  es.onerror = () => {
    state.live = 'err';
    renderLive();
    es.close();
    state.es = null;
    setTimeout(connect, 2000);
  };

  const on = (name, fn) => {
    es.addEventListener(name, (ev) => {
      const seq = Number(ev.lastEventId);
      if (Number.isFinite(seq) && seq > state.since) state.since = seq;
      try {
        fn(JSON.parse(ev.data));
      } catch (err) {
        /* 单条事件坏了不该掀掉整条流 */
      }
    });
  };

  on('ledger', (ev) => {
    if (ev.plan_id === state.planId) scheduleRefresh(300);
  });
  on('node', (ev) => {
    scheduleRefresh(700);
  });
  on('plans', () => {
    loadPlans();
  });
  on('health', () => {
    refreshNode();
  });
  on('node.status', (ev) => {
    if (!ev.connected) {
      state.live = 'err';
      renderLive();
    }
    refreshNode();
  });
  on('log', (ev) => {
    if (ev.plan_id !== state.planId) return;
    const line = ev.line;
    if (!line || line.seq <= state.logSeq) return;
    state.logSeq = line.seq;
    state.logLines.push(line);
    if (state.logLines.length > 1500) state.logLines.shift();
    if (state.tab === 'log') {
      const body = $('#dock-body');
      if (body) {
        const pre = body.querySelector('pre.log');
        if (pre) {
          const div = document.createElement('div');
          div.className = 'ln ' + (line.stream === 'err' ? 'err' : '');
          const stamp = document.createElement('span');
          stamp.className = 't';
          stamp.textContent = fmtClock(line.ts);
          const x = document.createElement('span');
          x.className = 'x';
          x.textContent = line.text;
          div.appendChild(stamp);
          div.appendChild(x);
          pre.appendChild(div);
          if (pre.childElementCount > 900) pre.removeChild(pre.firstElementChild);
          if (state.logAuto) body.scrollTop = body.scrollHeight;
        } else {
          renderLog();
        }
      }
    }
  });
  on('run.start', (ev) => {
    if (ev.plan_id === state.planId) {
      toast(t('编排器已启动 pid=', 'Orchestrator started pid=') + ev.pid, 'good');
      scheduleRefresh(300);
    }
  });
  on('run.end', (ev) => {
    if (ev.plan_id === state.planId) {
      toast(t('编排器退出 code=', 'Orchestrator exited code=') + ev.code + t('（', ' (') + fmtMs(ev.ran_ms) + t('）', ')'), ev.code === 0 ? 'good' : 'bad');
      scheduleRefresh(300);
    }
  });
  on('artifacts', (ev) => {
    if (ev.plan_id === state.planId && state.tab === 'artifacts') {
      state.artifacts = null;
      loadArtifacts();
    }
  });
}

boot();
