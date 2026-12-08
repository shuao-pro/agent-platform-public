/**
 * 恒定时间比较：token / 指纹这类「猜对才算过」的字符串不能用来回耗时做旁路。
 *
 * 直接 `a === b` 在长度不同或首个不同字节处就会提前返回，攻击者可以按响应
 * 时间逐字节把 token 试出来。这里先把两边各自 SHA-256 成定长摘要，再用
 * timingSafeEqual 比较——长度信息也随之被抹掉，同时避免了它要求等长输入的限制。
 *
 * 只用于「秘密比较」。普通值（计划 id、状态名）不需要它，别拿它替换等值判断。
 */
import crypto from 'node:crypto';

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * 一个请求里可能给了多个候选头值（query 与 header 各一份，header 还可能是数组），
 * 任意一个候选与期望值恒定时间相等即通过。期望值可以是单个字符串或数组。
 */
export function anyMatches(candidates, expected) {
  const wants = (Array.isArray(expected) ? expected : [expected]).filter((x) => typeof x === 'string' && x);
  if (!wants.length) return false;
  for (const cand of Array.isArray(candidates) ? candidates : [candidates]) {
    if (typeof cand !== 'string' || !cand) continue;
    for (const want of wants) if (safeEqual(cand, want)) return true;
  }
  return false;
}
