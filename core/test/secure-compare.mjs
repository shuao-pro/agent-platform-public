#!/usr/bin/env node
/**
 * 恒定时间比较的单测。
 *
 * 这条测试钉的是「比较结果」而不是「耗时」：耗时在这里测不稳，但一旦有人把
 * safeEqual 改回 `===`，等价性断言仍会通过，所以真正要守住的是这几个语义边界：
 *   - 相同才过，差一个字符就不行；
 *   - 长度不同也算不过（timingSafeEqual 对等长有硬要求，这里必须先把长度差异吃掉）；
 *   - 非字符串（undefined / 数组 / null）一律不过，不能因为「没给 token」就放行；
 *   - anyMatches 覆盖 query + header 两个候选，任一匹配即过。
 */
import { safeEqual, anyMatches } from '../secure-compare.mjs';

let pass = 0;
const fails = [];
function ok(cond, name, extra) {
  if (cond) {
    pass++;
    console.log('ok   ' + name);
  } else {
    fails.push(name + (extra ? ' — ' + extra : ''));
    console.log('FAIL ' + name + (extra ? ' — ' + extra : ''));
  }
}

ok(safeEqual('s3cret', 's3cret'), '相同字符串通过');
ok(!safeEqual('s3cret', 's3cres'), '只差一个字符不通过');
ok(!safeEqual('s3cret', 's3cret '), '多一个尾随空格不通过');
ok(!safeEqual('', 's3cret'), '空串不等于非空');
ok(!safeEqual('s3cret', ''), '非空不等于空串');
ok(!safeEqual(undefined, 's3cret'), 'undefined 不通过（不能当成「没配置就放行」）');
ok(!safeEqual('s3cret', undefined), '期望值 undefined 不通过');
ok(!safeEqual(null, null), 'null 与 null 不通过（非字符串）');
ok(!safeEqual(['s3cret'], 's3cret'), '数组不当字符串比较');
ok(safeEqual('a'.repeat(10000), 'a'.repeat(10000)), '超长输入同样通过（先摘要再比较）');

ok(anyMatches(['nope', 's3cret'], 's3cret'), 'anyMatches: 任一候选匹配即过');
ok(anyMatches([null, 's3cret'], 's3cret'), 'anyMatches: null 候选被跳过');
ok(!anyMatches(['nope', 'nope2'], 's3cret'), 'anyMatches: 全不匹配则拒');
ok(!anyMatches([], 's3cret'), 'anyMatches: 没有候选则拒');
ok(!anyMatches(['s3cret'], ''), 'anyMatches: 期望值为空则拒（没配 token 不等于随便过）');
ok(anyMatches(['b', 'a'], ['a', 'b']), 'anyMatches: 期望值数组里任一匹配即过');
ok(!anyMatches(['c'], ['a', 'b']), 'anyMatches: 期望值数组都不匹配则拒');

console.log('');
if (fails.length) {
  console.log('secure-compare: ' + pass + ' assertions hold, ' + fails.length + ' failed');
  for (const f of fails) console.log('  FAIL ' + f);
  process.exitCode = 1;
} else {
  console.log('secure-compare: ' + pass + ' assertions hold');
}
