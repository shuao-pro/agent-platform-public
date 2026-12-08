/**
 * shell 运行时：/bin/zsh -lc <prompt>。
 *
 * -lc 而不是 -c：登录 shell 才读 ~/.zprofile，节点拿到的 PATH 与用户在终端里
 * 看到的一致（这是踩过的坑：-c 下找不到用户自己装的 node/dsh）。
 *
 * 已知无害噪音（/opt/homebrew/bin/brew 不存在）在结果里剥掉，但 stderr 原文
 * 仍截尾放进错误信息，避免掩盖真正的失败原因。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';

const NOISE = ['/opt/homebrew/bin/brew: no such file or directory', 'no such file or directory: /opt/homebrew/bin/brew'];

export function stripNoise(text) {
  if (!text) return text;
  return text
    .split('\n')
    .filter((line) => !NOISE.some((p) => line.includes(p)))
    .join('\n');
}

/**
 * 返回 { status, text, error, code }。
 * 超时按 124 退（与 GNU timeout 一致），控制面的错误分类靠它区分 timeout。
 */
export function runShellTask({ prompt, cwd, timeoutS = 1800 }) {
  return new Promise((resolve) => {
    try {
      fs.mkdirSync(cwd, { recursive: true });
    } catch {
      /* 建不成就让 shell 自己报错 */
    }
    const started = Date.now();
    const child = spawn('/bin/zsh', ['-lc', prompt], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退 */
      }
    }, Math.max(1, timeoutS) * 1000);
    child.stdout.on('data', (d) => {
      out += d.toString();
      if (out.length > 400000) out = out.slice(-300000);
    });
    child.stderr.on('data', (d) => {
      err += d.toString();
      if (err.length > 60000) err = err.slice(-30000);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ status: 'failed', text: out, error: 'spawn failed: ' + e.message, code: -1, duration_ms: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const cleanErr = stripNoise(err);
      if (timedOut) {
        resolve({ status: 'failed', text: out.slice(-300000), error: 'timeout after ' + timeoutS + 's', code: 124, duration_ms: Date.now() - started });
        return;
      }
      if (code === 0) {
        resolve({ status: 'completed', text: out.slice(-300000), error: null, code: 0, duration_ms: Date.now() - started });
        return;
      }
      let detail = 'exit=' + code;
      if (cleanErr.trim()) detail += '; stderr: ' + cleanErr.trim().slice(-2000);
      resolve({ status: 'failed', text: out.slice(-300000), error: detail, code, duration_ms: Date.now() - started });
    });
  });
}
/** 原始执行通道用：stdout/stderr 分开返回，不剥噪音、不加 exit= 前缀。 */
export function runRaw(cmd, timeoutS = 120) {
  return new Promise((resolve) => {
    const child = spawn('/bin/zsh', ['-lc', cmd], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退 */
      }
    }, Math.max(1, timeoutS) * 1000);
    child.stdout.on('data', (d) => {
      out += d.toString();
      if (out.length > 400000) out = out.slice(-300000);
    });
    child.stderr.on('data', (d) => {
      err += d.toString();
      if (err.length > 60000) err = err.slice(-30000);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ exit: -1, stdout: out, stderr: 'spawn failed: ' + e.message, timed_out: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ exit: 124, stdout: out, stderr: err + '\n[timeout after ' + timeoutS + 's]', timed_out: true });
        return;
      }
      resolve({ exit: code, stdout: out, stderr: err, timed_out: false });
    });
  });
}
