import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { generateFactors, totp } from '../src/auth/second-factor.js';

if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在可信的交互终端运行，禁止重定向。');
const terminal = createInterface({ input: process.stdin, output: process.stdout });
try {
  const { secret, codes, hashes } = generateFactors();
  console.log('在验证器中手动添加管理员密钥（基于时间、SHA1、6 位、30 秒）：', secret);
  const value = await terminal.question('输入验证器中的 6 位验证码：');
  if (value.trim() !== totp(secret, Math.floor(Date.now() / 30_000))) throw new Error('验证失败，未保存。请校准时间后重新生成。');
  console.log('一次性恢复码，请与密码分开离线保存：\n' + codes.join('\n'));
  if (await terminal.question('已安全保存恢复码？输入 YES 写入新文件：') !== 'YES') throw new Error('已取消，未保存。');
  await writeFile('.env.admin', `ADMIN_TOTP_SECRET=${secret}\nADMIN_RECOVERY_HASHES=${hashes.join(',')}\n`, { mode: 0o600, flag: 'wx' });
  console.log('已创建 .env.admin。仅供 API 使用，请保护该文件并清除终端滚动记录。');
} finally {
  terminal.close();
}
