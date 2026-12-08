#!/usr/bin/env node
/**
 * 本机 LLM 桥入口（Windows 控制面）。实现在 core/llm-bridge.mjs。
 *
 * 监听 127.0.0.1:8899 -> https://api.deepseek.com/anthropic
 */

import { startLlmBridge } from '../../core/llm-bridge.mjs';
import { createLogger } from '../../core/log.mjs';

const log = createLogger('llmbridge');
try {
  startLlmBridge({ log });
} catch (err) {
  log.error('cannot start bridge', { detail: String((err && err.message) || err) });
  process.exit(1);
}
