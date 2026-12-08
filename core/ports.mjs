/**
 * 端口占用者是谁 —— 排障用，不是执行通道。
 *
 * 只回答一个问题：这个端口上坐着什么进程。argv 全是写死的，唯一的外部输入
 * 是一个整数端口号，所以它不是「替用户跑命令」的入口 —— 控制台自己的 R20
 * 禁止 exec，正是为了不让控制台变成第四个执行体，这里必须守得住：
 * 所以这段代码放在 core/，由控制台与 ap doctor 共用，argv 不接受任何拼接。
 */

/** 返回一段人读的占用者描述；查不到就返回空串（排障信息，不抛错）。 */
export async function describePort(port) {
  const { execFile } = await import('node:child_process');
  const n = Number(port);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) return '';

  const sh = (cmd, argv) =>
    new Promise((resolve) => {
      execFile(cmd, argv, { timeout: 8000, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
    });

  try {
    if (process.platform === 'win32') {
      const net = await sh('netstat.exe', ['-ano', '-p', 'TCP']);
      const line = net
        .split(/\r?\n/)
        .find((l) => l.includes(':' + n + ' ') && /LISTENING/i.test(l));
      const pid = line && line.trim().split(/\s+/).pop();
      if (!pid || pid === '0') return '';
      const ps = await sh('powershell.exe', [
        '-NoProfile',
        '-Command',
        '(Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '").CommandLine',
      ]);
      const cmdline = ps.trim();
      return pid + (cmdline ? ' ' + cmdline : '');
    }
    const lsof = await sh('lsof', ['-nP', '-iTCP:' + n, '-sTCP:LISTEN']);
    const line = lsof.split(/\r?\n/)[1];
    return line ? line.trim().split(/\s+/).slice(0, 2).join(' ') : '';
  } catch {
    return '';
  }
}
