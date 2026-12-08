#!/usr/bin/env node
/**
 * agent 选择的回归：谁是「谁来做这件事」的唯一答案。
 *
 *   node core/test/agents.mjs
 *
 * 全在纯函数上钉：不连节点、不起子进程、不跑 dsh。要验的是判定本身——
 * 优先级、能力边界、声明表写坏时是否立刻报错（而不是等到派发那一刻）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileRegistry, loadRegistry, registryPath, checkAgents, selectAgent, taskNeeds, usesAgent, resolvePatch } from '../agents.mjs';
import { profileActivationProblem } from '../acp.mjs';
import { REPO } from '../paths.mjs';

let pass = 0;
let total = 0;
function ok(name, fn) {
  total += 1;
  try {
    fn();
    pass++;
    console.log('ok    ' + name);
  } catch (err) {
    console.log('FAIL  ' + name + ' — ' + (err && err.message));
    throw err;
  }
}

function throws(fn, re, what) {
  assert.throws(fn, (err) => {
    assert.ok(re.test(String(err && err.message)), what + '（实际：' + (err && err.message) + '）');
    return true;
  });
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agents-'));
function write(name, obj) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, JSON.stringify(obj, null, 2));
  return p;
}

const base = {
  version: 1,
  default_agent: 'coder',
  agents: {
    coder: { profile: 'acp', capabilities: ['read', 'write', 'shell'] },
    viewer: { profile: 'acp', patch: 'deploy/profiles/review.yml', capabilities: ['read', 'shell'] },
  },
  rules: [{ name: 'review', agent: 'viewer', prompt: '^(?:review|审查)' }],
};
const file = write('agents.json', base);
const reg = loadRegistry(file);

try {
  ok('未声明 agent 且不命中规则：落到 default_agent', () => {
    const r = selectAgent({ task_id: 't1', prompt: 'build the thing' }, reg);
    assert.equal(r.name, 'coder');
    assert.equal(r.reason, 'default_agent');
    assert.equal(r.profile, 'acp');
  });

  ok('命中 prompt 规则：换到规则指定的 agent', () => {
    const r = selectAgent({ task_id: 't2', prompt: 'Review this patch' }, reg);
    assert.equal(r.name, 'viewer');
    assert.equal(r.reason, 'rule review');
  });

  ok('规则正则不分大小写，且是前缀锚定（^ 不匹配中间出现）', () => {
    assert.equal(selectAgent({ task_id: 't3', prompt: '审查一下这段代码' }, reg).name, 'viewer');
    assert.equal(selectAgent({ task_id: 't4', prompt: 'please review' }, reg).name, 'coder', '规则没有前缀锚定就不该在句中命中');
  });

  ok('计划显式声明 agent 永远压过规则', () => {
    const r = selectAgent({ task_id: 't5', prompt: 'review it', agent: 'coder' }, reg);
    assert.equal(r.name, 'coder');
    assert.equal(r.reason, 'explicit agent in plan');
  });

  ok('显式写了不存在的 agent：直接报错并列出有哪些', () => {
    throws(
      () => selectAgent({ task_id: 't6', prompt: 'x', agent: 'nope' }, reg),
      /task t6: unknown agent "nope" \(agents: coder, viewer\)/,
      '未知 agent 必须立刻失败',
    );
  });

  ok('能力边界：要写盘的任务派给只读 agent 会被拒，而不是跑三次再失败', () => {
    throws(
      () => selectAgent({ task_id: 't7', prompt: 'do it', agent: 'viewer', isolate: true }, reg),
      /task t7: agent "viewer" cannot do it \(needs read,write, has read,shell\)/,
      '只读 agent 不该被派去写',
    );
  });

  ok('能力需求只从协议字段推导：isolate / require_artifacts 才需要 write', () => {
    assert.deepEqual(taskNeeds({ task_id: 'a' }), ['read']);
    assert.deepEqual(taskNeeds({ task_id: 'a', require_artifacts: true }), ['read', 'write']);
    assert.deepEqual(taskNeeds({ task_id: 'a', isolate: true }), ['read', 'write']);
  });

  ok('patch 相对路径按仓库根解析（跟着代码走，不跟着 cwd 走）', () => {
    assert.equal(reg.agents.viewer.patch_abs, path.join(REPO, 'deploy', 'profiles', 'review.yml'));
    assert.equal(reg.agents.coder.patch_abs, null);
  });

  ok('跨机器只传相对路径：选择结果同时给出声明值与本机绝对路径', () => {
    const r = selectAgent({ task_id: 'p1', prompt: 'x', agent: 'viewer' }, reg);
    // 传绝对路径过去，Mac 上必然找不到文件；能跨机器的只有声明表里那一行。
    assert.equal(r.patch, 'deploy/profiles/review.yml');
    assert.equal(r.patch_abs, path.join(REPO, 'deploy', 'profiles', 'review.yml'));
  });

  ok('叠层没挂上必须能被识别（dsh 只打一行 warning 就继续跑）', () => {
    const real = 'dsh: warning: 1 entry did not activate\npermission (@deepseek-ai/dsh-permission-presets): Error: permission: unknown preset "read-only" (known: workspace-write, danger-full-access)';
    assert.match(profileActivationProblem(real), /unknown preset/);
    assert.equal(profileActivationProblem('all good'), null);
    assert.equal(profileActivationProblem(''), null);
  });

  ok('deploy/profiles 下的叠层自洽：声明的 defaultPreset 必须真的被定义过', () => {
    // 这条钉住踩过的坑：defaultPreset: read-only 而 dsh 只有
    // workspace-write / danger-full-access，启动只 warning、权限是默认的，
    // 「只读评审」其实能写文件。
    const dir = path.join(REPO, 'deploy', 'profiles');
    const builtin = new Set(['workspace-write', 'danger-full-access', 'auto']);
    for (const f of fs.readdirSync(dir).filter((x) => /\.ya?ml$/.test(x))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      const m = src.match(/defaultPreset:\s*([A-Za-z0-9_-]+)/);
      if (!m) continue;
      const name = m[1];
      if (builtin.has(name)) continue;
      assert.ok(new RegExp('^\\s{2,}' + name + ':', 'm').test(src), f + ' 用了 ' + name + ' 但没定义同名 preset');
      assert.match(src, /sandbox:\s*read-only/, f + ' 自称只读但 sandbox 不是 read-only');
    }
  });

  ok('resolvePatch：相对仓库根解析，绝对路径原样', () => {
    assert.equal(resolvePatch('deploy/profiles/review.yml', '/srv/agent'), path.join('/srv/agent', 'deploy', 'profiles', 'review.yml'));
    assert.equal(resolvePatch('/etc/x.yml', '/srv/agent'), '/etc/x.yml');
    assert.equal(resolvePatch(null, '/srv/agent'), null);
  });

  ok('规则可以按 runtime 收窄：只在某个运行时命中', () => {
    const f2 = write('rules-runtime.json', {
      ...base,
      rules: [{ name: 'maconly', agent: 'viewer', runtime: ['dsh_next'] }],
    });
    const r2 = loadRegistry(f2);
    assert.equal(selectAgent({ task_id: 'r1', prompt: 'x', _runtime: 'dsh_next' }, r2).name, 'viewer');
    assert.equal(selectAgent({ task_id: 'r2', prompt: 'x', _runtime: 'local_dsh' }, r2).name, 'coder', 'runtime 不匹配就不该命中');
  });

  ok('规则可以按 isolate 收窄', () => {
    const f3 = write('rules-isolate.json', {
      ...base,
      rules: [{ name: 'isolated', agent: 'coder', isolate: true }],
    });
    const r3 = loadRegistry(f3);
    assert.equal(selectAgent({ task_id: 'i1', prompt: 'x', isolate: true }, r3).name, 'coder');
    assert.equal(selectAgent({ task_id: 'i2', prompt: 'x' }, r3).name, 'coder');
    // isolate:false 的规则不该命中带 isolate 的任务
    const f4 = write('rules-nonisolate.json', {
      ...base,
      rules: [{ name: 'shared', agent: 'viewer', isolate: false }],
    });
    const r4 = loadRegistry(f4);
    assert.equal(selectAgent({ task_id: 'i3', prompt: 'x', isolate: true }, r4).name, 'coder');
  });

  ok('声明表写坏：正则不合法在编译期就抛，不留到派发时', () => {
    throws(
      () => compileRegistry({ ...base, rules: [{ name: 'bad', agent: 'coder', prompt: '([' }] }, 'agents.json'),
      /prompt is not a valid regex/,
      '坏正则应编译期失败',
    );
  });

  ok('声明表写坏：规则指向不存在的 agent', () => {
    throws(
      () => compileRegistry({ ...base, rules: [{ name: 'x', agent: 'ghost' }] }, 'agents.json'),
      /points at unknown agent "ghost"/,
      '规则悬空应失败',
    );
  });

  ok('声明表写坏：default_agent 不存在', () => {
    throws(
      () => compileRegistry({ ...base, default_agent: 'ghost' }, 'agents.json'),
      /default_agent "ghost" is not a declared agent/,
      '默认 agent 悬空应失败',
    );
  });

  ok('声明表写坏：agent 缺 profile / 缺 capabilities', () => {
    throws(
      () => compileRegistry({ agents: { solo: { capabilities: ['read'] } } }, 'a.json'),
      /needs a "profile"/,
      '缺 profile 应失败',
    );
    throws(
      () => compileRegistry({ agents: { solo: { profile: 'acp' } } }, 'a.json'),
      /needs a non-empty "capabilities"/,
      '缺 capabilities 应失败',
    );
  });

  ok('声明表不存在时报的是路径，不是 TypeError', () => {
    throws(() => loadRegistry(path.join(dir, 'nope.json')), /agents registry not found: .*nope\.json/, '缺文件应说明路径');
  });

  ok('按 mtime 缓存：改了文件不用重启就生效', () => {
    const p = write('reload.json', base);
    assert.equal(loadRegistry(p).agents.coder.profile, 'acp');
    const next = { ...base, agents: { ...base.agents, coder: { profile: 'desktop', capabilities: ['read'] } } };
    // 同一毫秒内改写时 size 也可能一样，这里显式把 mtime 往后推，避免测试偶发。
    fs.writeFileSync(p, JSON.stringify(next, null, 2));
    const t = new Date(Date.now() + 2000);
    fs.utimesSync(p, t, t);
    assert.equal(loadRegistry(p).agents.coder.profile, 'desktop', '改了声明表还拿到旧缓存');
  });

  ok('checkAgents 收集错误而不抛：一次列出全部不可派发的任务', () => {
    const errs = checkAgents(
      [
        { task_id: 'a', prompt: 'x', agent: 'nope' },
        { task_id: 'b', prompt: 'x', agent: 'viewer', isolate: true },
        { task_id: 'c', prompt: 'x' },
      ],
      reg,
    );
    assert.equal(errs.length, 2, JSON.stringify(errs));
    assert.equal(errs[0].path, '/tasks/a/agent');
  });

  ok('usesAgent：shell 运行时没有助手可言', () => {
    assert.equal(usesAgent('dsh_next'), true);
    assert.equal(usesAgent('local_dsh'), true);
    assert.equal(usesAgent('local_shell'), false);
    assert.equal(usesAgent('shell'), false);
    assert.equal(usesAgent(undefined), false);
  });

  ok('registryPath 认 AP_AGENTS_FILE（多环境/测试可覆盖）', () => {
    const old = process.env.AP_AGENTS_FILE;
    process.env.AP_AGENTS_FILE = file;
    try {
      assert.equal(registryPath(), path.resolve(file));
    } finally {
      if (old === undefined) delete process.env.AP_AGENTS_FILE;
      else process.env.AP_AGENTS_FILE = old;
    }
  });

  ok('仓库自带的 agents.json 是合法的，且默认 agent 真的存在', () => {
    const real = loadRegistry();
    assert.ok(real.agents[real.default_agent], '默认 agent 不在表里');
    for (const a of Object.values(real.agents)) {
      if (a.patch_abs) assert.ok(fs.existsSync(a.patch_abs), 'patch 文件不存在: ' + a.patch_abs);
    }
  });
} finally {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* 临时目录清不掉不算失败 */
  }
}

console.log('');
console.log('agents: ' + pass + '/' + total + ' assertions passed');
