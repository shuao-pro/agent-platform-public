/**
 * 终端表格：中文占两格。
 *
 * 两处各写一份宽度计算时，同一张表在 ap 与控制台启动器里会差一列 ——
 * padEnd 按码点数算，'端口' 与 'port' 都是 4 个码点，打出来却是 4 格与 6 格。
 * 只做一件小事：给「按列对齐」提供一个实现。
 */

// East Asian Wide / Fullwidth（含韩文、日文假名、CJK 标点与全角符号）。
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]/;

/** 显示宽度：中日韩字符算 2 格，其余算 1 格。 */
export function dw(s) {
  let n = 0;
  for (const ch of String(s)) n += WIDE.test(ch) ? 2 : 1;
  return n;
}

/** 按显示宽度右补空格（不会把 4 格的中文名拉成 6 格）。 */
export function pad(s, width) {
  const v = String(s);
  return v + ' '.repeat(Math.max(0, width - dw(v)));
}
