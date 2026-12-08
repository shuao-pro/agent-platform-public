/**
 * 节点台账（SQLite）。
 *
 * 三张表就是节点的全部持久状态：tasks（活干了什么）、events（过程可回放）、
 * artifacts（留了什么文件）。重启恢复靠 tasks.status，不靠内存。
 *
 * 用 node:sqlite（Node ≥ 24 内置且免 flag），不引原生依赖 —— 节点要在陌生机器上
 * 一条命令装好，better-sqlite3 那种要么编译要么下载预编译包，都是故障点。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { STATE_DIR } from '../../core/paths.mjs';

export const QUEUED = 'queued';
export const RUNNING = 'running';
// 跑完 != 跑对：声明了验收谓词的任务先停在 verifying，等控制面判完才落终态。
// 它不是终态，所以不能进 TERMINAL —— 否则控制面会把「未验收」当成「已完成」。
export const VERIFYING = 'verifying';
export const COMPLETED = 'completed';
export const FAILED = 'failed';
export const CANCELLED = 'cancelled';
export const TERMINAL = [COMPLETED, FAILED, CANCELLED];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  execution_id TEXT,
  status TEXT NOT NULL,
  runtime TEXT NOT NULL,
  prompt TEXT NOT NULL,
  cwd TEXT,
  timeout_s INTEGER,
  attempt INTEGER DEFAULT 1,
  session_id TEXT,
  created_at REAL NOT NULL,
  started_at REAL,
  finished_at REAL,
  duration_ms INTEGER,
  result_text TEXT,
  error TEXT,
  error_class TEXT,
  retryable INTEGER,
  require_verification INTEGER DEFAULT 0,
  -- 1 = 这个任务要在独立 git worktree 里跑（协议字段 isolate 的落库形态）
  isolate INTEGER DEFAULT 0,
  lease_token TEXT,
  lease_until REAL,
  heartbeat_at REAL,
  idempotency_key TEXT,
  -- worktree 隔离三件套：任务在哪个独立工作树里跑的、用的是哪个分支、属于哪个仓库。
  -- 存下来是为了事后能答「这次任务的改动在哪」——worktree 不自动合并，改动
  -- 只在分支上，没有这三列就找不回来了。
  worktree_path TEXT,
  worktree_branch TEXT,
  worktree_repo TEXT,
  -- 用了哪个助手：agent 是计划里的逻辑名（coder / reviewer），
  -- agent_profile / agent_patch 是真正起进程的参数。只记 session_id 的话，
  -- 事后答不了「这次失败是不是换了只读 agent 才失败的」。
  agent TEXT,
  agent_profile TEXT,
  agent_patch TEXT
);
-- Worker 注册表：以前 /register_worker 只回一个 uuid 就扔了，问「这台机器现在
-- 有几个 worker、最后心跳什么时候」只能靠 ps。落库之后 /list_workers 能直接答。
CREATE TABLE IF NOT EXISTS workers (
  worker_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  runtime TEXT,
  capabilities TEXT,
  registered_at REAL NOT NULL,
  last_beat REAL,
  pid INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  ts REAL NOT NULL,
  type TEXT NOT NULL,
  payload TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, seq);
-- 事件流按 seq 增量回放（GET /events?since=），全局单调递增的 seq 是天然游标。
CREATE INDEX IF NOT EXISTS idx_events_seq ON events(seq);
CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  path TEXT NOT NULL,
  abs_path TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  mtime REAL NOT NULL,
  captured_at REAL NOT NULL,
  UNIQUE(task_id, path)
);
CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id);
`;

export function now() {
  return Date.now() / 1000;
}

/** 老库补列：SQLite 没有 ADD COLUMN IF NOT EXISTS，只能先查再改。 */
function migrate(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((r) => r.name));
  for (const [name, ddl] of [
    ['error_class', 'TEXT'],
    ['retryable', 'INTEGER'],
    ['require_verification', 'INTEGER DEFAULT 0'],
    ['isolate', 'INTEGER DEFAULT 0'],
    // 租约三件套：token 标识「哪一次执行」，until 是过期时刻，heartbeat_at 是
    // 最后一次活着的证据。三者分开而不是只存一个过期时间，是因为排障时要能答
    // 「它是从没心跳过，还是心跳停了」——这两个结论的处理方式不同。
    ['lease_token', 'TEXT'],
    ['lease_until', 'REAL'],
    ['heartbeat_at', 'REAL'],
    ['idempotency_key', 'TEXT'],
    ['worktree_path', 'TEXT'],
    ['worktree_branch', 'TEXT'],
    ['worktree_repo', 'TEXT'],
    ['agent', 'TEXT'],
    ['agent_profile', 'TEXT'],
    ['agent_patch', 'TEXT'],
  ]) {
    if (!cols.has(name)) db.exec('ALTER TABLE tasks ADD COLUMN ' + name + ' ' + ddl);
  }
}

export class Store {
  constructor({ nodeId, dbPath = path.join(STATE_DIR, 'agent.db'), log } = {}) {
    this.nodeId = nodeId;
    this.dbPath = dbPath;
    this.log = log;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec(SCHEMA);
    migrate(this.db);
    // 事件订阅者（SSE）。放在进程内存里而不是库里：它描述的是「谁在听」，
    // 与持久状态无关，重启后本来就该由客户端重连。
    this.subscribers = new Set();
  }

  close() {
    try {
      this.db.close();
    } catch {
      /* 已经关了 */
    }
  }

  /**
   * 写一条事件，返回协议事件 id（node_id#seq，单节点单调）。
   *
   * 写库与推送在同一个方法里，顺序也是定死的：**先落库再推送**。
   * 反过来的话，订阅者先收到事件、控制面立刻来查却查不到，就会出现
   * 「事件说 completed，get_task 还是 running」这种自相矛盾的时刻。
   * 推送失败（某个订阅者炸了）不影响事件本身已经写入这个事实。
   */
  emit(taskId, type, payload = null) {
    const ts = now();
    const cur = this.db
      .prepare('INSERT INTO events (task_id, ts, type, payload) VALUES (?,?,?,?)')
      .run(taskId, ts, type, JSON.stringify(payload));
    const seq = Number(cur.lastInsertRowid);
    // 推给订阅者的事件与库里那行逐字段一致（同一个 ts、同一个 seq），
    // 否则「实时收到的」和「回放出来的」会对不上。
    this.broadcast({ seq, task_id: taskId, ts, type, payload, event_id: this.nodeId + '#' + seq });
    return this.nodeId + '#' + seq;
  }

  /** 订阅实时事件，返回退订函数。订阅者在同一进程内，所以直接持有回调集合。 */
  subscribe(fn) {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  broadcast(event) {
    if (!this.subscribers.size) return;
    for (const fn of this.subscribers) {
      try {
        fn(event);
      } catch (err) {
        // 一个订阅者抛错不能让 emit() 失败 —— 事件已经落库了，
        // 让台账写入因为推送失败而报错会把「事实」和「通知」搅在一起。
        if (this.log) this.log.warn('subscriber failed', { detail: String((err && err.message) || err) });
      }
    }
  }

  /** 当前最大 seq。客户端说「只要新的」时用它当起点，避免灌一屏历史。 */
  maxSeq() {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM events').get();
    return Number(row.m) || 0;
  }

  /** 自 since 之后（不含）的事件，按 seq 升序。事件流的回放来源。 */
  eventsSince(since, limit = 1000) {
    const rows = this.db
      .prepare('SELECT seq, task_id, ts, type, payload FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?')
      .all(Number(since) || 0, limit);
    return rows.map((r) => {
      let payload = null;
      try {
        payload = r.payload ? JSON.parse(r.payload) : null;
      } catch {
        payload = r.payload;
      }
      return { seq: r.seq, task_id: r.task_id, ts: r.ts, type: r.type, payload, event_id: this.nodeId + '#' + r.seq };
    });
  }

  updateTask(taskId, fields) {
    const keys = Object.keys(fields).filter((k) => fields[k] !== undefined);
    if (!keys.length) return;
    const sql = 'UPDATE tasks SET ' + keys.map((k) => k + ' = ?').join(', ') + ' WHERE task_id = ?';
    const values = keys.map((k) => (typeof fields[k] === 'boolean' ? (fields[k] ? 1 : 0) : fields[k]));
    this.db.prepare(sql).run(...values, taskId);
  }

  insertTask(task) {
    this.db
      .prepare(
        'INSERT INTO tasks (task_id, execution_id, status, runtime, prompt, cwd, timeout_s, attempt, session_id, created_at, started_at, finished_at, duration_ms, result_text, error, error_class, retryable, require_verification, idempotency_key, isolate, agent, agent_profile, agent_patch) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      // worktree 三列不在这里写：任务入队时还没建工作树（建失败的活不该留下半截记录），
      // 由 runTask 建好后 updateTask 补上。
      )
      .run(
        task.task_id, null, QUEUED, task.runtime, task.prompt, task.cwd, task.timeout_s,
        task.attempt || 1, null, now(), null, null, null, null, null, null, null,
        task.require_verification ? 1 : 0, task.idempotency_key || null,
        task.isolate ? 1 : 0,
        task.agent || null, task.agent_profile || null, task.agent_patch || null,
      );
  }

  fetchTask(taskId) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    return row || null;
  }

  fetchEvents(taskId, limit = 200) {
    const rows = this.db
      .prepare('SELECT seq, ts, type, payload FROM events WHERE task_id = ? ORDER BY seq ASC LIMIT ?')
      .all(taskId, limit);
    return rows.map((r) => {
      let payload = null;
      try {
        payload = r.payload ? JSON.parse(r.payload) : null;
      } catch {
        payload = r.payload;
      }
      return { seq: r.seq, ts: r.ts, type: r.type, payload, event_id: this.nodeId + '#' + r.seq };
    });
  }

  listTasks(limit = 50) {
    return this.db
      .prepare('SELECT task_id, status, runtime, agent, agent_profile, created_at, duration_ms, session_id FROM tasks ORDER BY created_at DESC LIMIT ?')
      .all(limit);
  }

  putArtifacts(rows) {
    const stmt = this.db.prepare(
      'INSERT OR REPLACE INTO artifacts (task_id, path, abs_path, size, sha256, mtime, captured_at) VALUES (?,?,?,?,?,?,?)',
    );
    for (const r of rows) stmt.run(r.task_id, r.path, r.abs_path, r.size, r.sha256, r.mtime, r.captured_at);
  }

  fetchArtifacts(taskId) {
    return this.db
      .prepare('SELECT path, size, sha256, mtime, abs_path FROM artifacts WHERE task_id = ? ORDER BY path ASC')
      .all(taskId);
  }

  // ---- 租约 ------------------------------------------------------------
  //
  // 租约回答的是「这次执行现在还活着吗」，不是「它做完了吗」。所以过期
  // **不等于**失败：一个跑了 40 分钟的活不会因为 45 秒没消息就被判死刑，
  // 只是从 running 变成「不知道」，等控制面联系上再决定。
  //
  // token 在每次执行开始时重新铸造（execution_id 变了，租约必须跟着变），
  // 旧的 token 不复用 —— 否则「第 2 次尝试」会顶着「第 1 次」的身份续租，
  // 控制面永远看不出执行换人了。

  /** 铸造一次执行的租约，返回 token。 */
  startLease(taskId, ttlS) {
    const token = crypto.randomUUID();
    const ts = now();
    this.updateTask(taskId, { lease_token: token, lease_until: ts + ttlS, heartbeat_at: ts });
    return token;
  }

  /** 续租：只动过期时刻与心跳时间，token 不变（换了就等于换执行）。 */
  renewLease(taskId, ttlS) {
    const ts = now();
    this.updateTask(taskId, { lease_until: ts + ttlS, heartbeat_at: ts });
  }

  /**
   * 释放租约：清 lease_until，保留 lease_token。
   * 保留 token 是为了事后能答「这条完全相同的任务，上一次是哪次执行跑的」。
   */
  releaseLease(taskId) {
    this.updateTask(taskId, { lease_until: null });
  }

  runningTasks() {
    return this.db.prepare('SELECT task_id, attempt, lease_until, heartbeat_at FROM tasks WHERE status = ?').all(RUNNING);
  }

  /**
   * 心跳已经停了超过 graceMs 的运行中任务。
   * 用 heartbeat_at 而不是 lease_until 判：租约过期可能是 TTL 配短了，
   * 而「过期 + 心跳也停了」才是「这个 worker 真的不动了」。
   */
  staleLeases(graceMs) {
    const ts = now();
    return this.runningTasks().filter((r) => {
      const beat = r.heartbeat_at === null || r.heartbeat_at === undefined ? null : Number(r.heartbeat_at);
      return beat === null || (ts - beat) * 1000 > graceMs;
    });
  }

  // ---- worker 注册表 ----------------------------------------------------

  registerWorker({ workerId, runtime, capabilities, pid }) {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO workers (worker_id, node_id, runtime, capabilities, registered_at, last_beat, pid) VALUES (?,?,?,?,?,?,?)',
      )
      .run(workerId, this.nodeId, runtime || null, JSON.stringify(capabilities || []), now(), now(), pid || null);
  }

  beatWorker(workerId) {
    this.db.prepare('UPDATE workers SET last_beat = ? WHERE worker_id = ?').run(now(), workerId);
  }

  /**
   * 列出 worker。
   *
   * 每次重启都是一个新 worker_id（pid 会复用，不能当身份），所以这张表天然
   * 会攒下历史行 —— 这是有意的：重启过几次、上次是谁在跑，都从这张表读。
   * 但必须能一眼分出哪些还活着，否则「3 个 worker」看起来像开了三份。
   * alive 用与失联判定同一个阈值（suspect_after），两处不能各说各话。
   */
  listWorkers({ staleAfterMs = 45000 } = {}) {
    return this.db
      .prepare('SELECT worker_id, node_id, runtime, capabilities, registered_at, last_beat, pid FROM workers ORDER BY registered_at ASC')
      .all()
      .map((r) => {
        let caps = [];
        try {
          caps = r.capabilities ? JSON.parse(r.capabilities) : [];
        } catch {
          caps = [];
        }
        const beat_age_ms = Math.round((now() - (r.last_beat || now())) * 1000);
        return { ...r, capabilities: caps, beat_age_ms, alive: beat_age_ms >= 0 && beat_age_ms <= staleAfterMs };
      });
  }

  /** 清掉很久没心跳的历史 worker 行（默认 7 天）。注册表不是审计日志。 */
  pruneWorkers({ olderThanS = 7 * 24 * 3600 } = {}) {
    const res = this.db.prepare('DELETE FROM workers WHERE last_beat < ?').run(now() - olderThanS);
    return Number(res.changes || 0);
  }

  /**
   * 重启恢复：把「上次进程死时还在跑」的任务改回 queued 并 attempt+1。
   * 状态机里没有 unknown，所以只能重跑 —— 重跑的副作用由 attempt 记录，
   * 控制面据此判断是否值得重试。
   */
  recoverOnBoot() {
    const running = this.db.prepare('SELECT task_id FROM tasks WHERE status = ?').all(RUNNING);
    for (const row of running) {
      this.db
        .prepare('UPDATE tasks SET status = ?, started_at = NULL, attempt = attempt + 1, lease_until = NULL, heartbeat_at = NULL WHERE task_id = ?')
        .run(QUEUED, row.task_id);
    }
    const queued = this.db.prepare('SELECT task_id FROM tasks WHERE status = ? ORDER BY created_at ASC').all(QUEUED);
    // verifying 不重跑：工作已经做完了，只是判定还没回来。重跑会重复副作用；
    // 控制面重启后会重新 adopt 这个 task_id，看到 verifying 再补一次判定。
    const verifying = this.db.prepare('SELECT task_id FROM tasks WHERE status = ?').all(VERIFYING);
    return {
      recovered: running.length,
      requeued: queued.map((r) => r.task_id),
      awaiting_verdict: verifying.map((r) => r.task_id),
    };
  }
}
