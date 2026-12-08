/**
 * 计划台账：一个计划一个 JSON 文件，原子写。
 *
 * 为什么是文件而不是数据库：编排器要能在任何机器上被 kill 掉再拉起来，
 * 台账必须用肉眼能看、能 diff、能手工修的形态。真正的执行台账在节点侧
 * 的 SQLite 里，这里只记控制面自己的判断。
 */

import fs from 'node:fs';
import path from 'node:path';

export class Ledger {
  constructor({ planId, dir, tasks }) {
    this.planId = planId;
    this.dir = dir;
    this.tasks = tasks;
    this.path = path.join(dir, planId + '.json');
    this.data = null;
  }

  static fresh(planId, tasks) {
    const data = { plan_id: planId, created_at: Date.now(), tasks: {} };
    for (const t of tasks) {
      data.tasks[t.id] = {
        id: t.id,
        status: 'pending',
        depends_on: t.depends_on || [],
        attempts: 0,
        gateway_task_id: null,
        result: null,
        error: null,
        started_at: null,
        finished_at: null,
        next_attempt_at: 0,
        // 租约相关：控制面自己不铸造租约，只记「节点说这次执行是谁」和
        // 「我最后一次联系上它是何时」。suspect 是控制面的判断，不是节点的状态。
        lease_token: null,
        suspect_since: null,
        suspect_reason: null,
        // 失联之后每一步升级都记在这里：谁在什么时候、因为什么，把「不知道」
        // 变成了重排 / 取消 / orphaned。没有这本账，事后只能说「它变红了」。
        suspect_policy: [],
        // 用了哪个助手跑这个任务。agent 是计划里的逻辑名，agent_profile 是真正
        // 起进程的参数（--profile），agent_reason 说明为什么选它（显式 / 规则 / 默认）。
        // 只记 session_id 的话，「这次失败是不是因为换了个只读 agent」就没有答案。
        agent: t._agent || t.agent || null,
        agent_profile: t._agent_profile || null,
        agent_reason: t._agent_reason || null,
      };
    }
    return data;
  }

  exists() {
    return fs.existsSync(this.path);
  }

  load() {
    fs.mkdirSync(this.dir, { recursive: true });
    if (this.exists()) {
      this.data = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      // 计划改过（新增任务）时补登记，旧任务保留原有进度。
      for (const t of this.tasks) {
        const row = this.data.tasks[t.id];
        if (!row) {
          this.data.tasks[t.id] = Ledger.fresh(this.planId, [t]).tasks[t.id];
          continue;
        }
        // 旧台账没有 agent 三列。补上「现在会选谁」比留空诚实：选择是确定性的
        // （同一份计划 + 同一张声明表 → 同一个答案），而留空只能说明当初没记。
        // 只补缺的键，已有值一律不动 —— 那是历史事实。
        if (!Array.isArray(row.suspect_policy)) row.suspect_policy = [];
        if (row.agent === undefined) {
          row.agent = t._agent || null;
          row.agent_profile = t._agent_profile || null;
          row.agent_reason = t._agent_reason || null;
        }
      }
    } else {
      this.data = Ledger.fresh(this.planId, this.tasks);
    }
    return this.data;
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.path + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.path);
  }

  get(id) {
    return this.data.tasks[id];
  }
}

/**
 * 读一个计划的台账（只读）。不存在不是错误 —— 「没跑过」是正常状态，
 * 三个入口（ap / 控制台 / observe）都必须对它给出同一个答案。
 * 文件坏了也按「读不到」处理并保留路径：调用方要能打印出来给人修。
 */
export function readLedgerFile(stateDir, planId) {
  const file = path.join(stateDir, planId + '.json');
  try {
    const st = fs.statSync(file);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { exists: true, file, mtimeMs: Math.round(st.mtimeMs), doc };
  } catch {
    return { exists: false, file, mtimeMs: 0, doc: null };
  }
}
