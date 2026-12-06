import { execFile } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

export const run = promisify(execFile);

export type Platform = 'android' | 'harmony';

export function assertDeviceId(device: unknown): string | undefined {
  if (device === undefined || device === '') return undefined;
  if (typeof device !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(device)) {
    throw new Error('device 参数格式无效');
  }
  return device;
}

export function assertPort(port: unknown, label: string): number {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${label} 必须为 1-65535 的整数`);
  }
  return n;
}

export function assertInt(value: unknown, label: string, min = 0, max = 100_000): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label} 必须为 ${min}-${max} 的整数`);
  }
  return n;
}

export function assertPlatform(value: unknown): Platform {
  if (value === 'android' || value === 'harmony') return value;
  throw new Error('platform 必须为 android 或 harmony');
}

async function existsExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findInPath(names: string[]): Promise<string | undefined> {
  const dirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const full = join(dir, name);
      if (await existsExecutable(full)) return full;
    }
  }
}

async function wslToUnix(winPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await run('wslpath', ['-u', winPath], { timeout: 3000 });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function wslToWin(unixPath: string): Promise<string> {
  const { stdout } = await run('wslpath', ['-w', unixPath], { timeout: 3000 });
  return stdout.trim();
}

let cachedAdb: string | undefined;
let cachedHdc: string | undefined;

export async function resolveAdbBin(): Promise<string> {
  if (process.env.RIG_ADB_BIN) return process.env.RIG_ADB_BIN;
  if (cachedAdb) return cachedAdb;
  const fromPath = await findInPath(['adb', 'adb.exe']);
  if (fromPath) { cachedAdb = fromPath; return fromPath; }
  const cfgPath = process.env.ANDROID_WINDOWS_CONFIG || join(homedir(), '.config', 'mobile-offline-platform', 'android-windows.json');
  try {
    const cfg = JSON.parse(await readFile(cfgPath, 'utf8')) as { windows_sdk?: string };
    if (cfg.windows_sdk) {
      const sdkUnix = await wslToUnix(cfg.windows_sdk);
      if (sdkUnix) {
        const candidate = join(sdkUnix, 'platform-tools', 'adb.exe');
        if (await existsExecutable(candidate)) { cachedAdb = candidate; return candidate; }
      }
    }
  } catch { /* ignore */ }
  for (const candidate of [
    '/mnt/e/dev/sdk/platform-tools/adb.exe',
    '/mnt/d/dev/sdk/platform-tools/adb.exe',
    '/mnt/c/Android/Sdk/platform-tools/adb.exe',
  ]) {
    if (await existsExecutable(candidate)) { cachedAdb = candidate; return candidate; }
  }
  return 'adb';
}

export async function resolveHdcBin(): Promise<string> {
  if (process.env.RIG_HDC_BIN) return process.env.RIG_HDC_BIN;
  if (cachedHdc) return cachedHdc;
  const fromPath = await findInPath(['hdc', 'hdc.exe']);
  if (fromPath) { cachedHdc = fromPath; return fromPath; }
  for (const candidate of [
    '/mnt/c/Program Files/Huawei/DevEco Studio/sdk/default/openharmony/toolchains/hdc.exe',
    '/mnt/c/Program Files/Huawei/DevEco Studio/sdk/default/hms/toolchains/hdc.exe',
  ]) {
    if (await existsExecutable(candidate)) { cachedHdc = candidate; return candidate; }
  }
  return 'hdc';
}

export async function resolveToolArgPath(unixPath: string, bin: string): Promise<string> {
  if (bin.toLowerCase().endsWith('.exe')) return await wslToWin(unixPath);
  return unixPath;
}

export function resolveHostArtifactPath(rawPath: string): string {
  const codeRoot = process.env.RIG_WORKSPACE_CODE_ROOT;
  if (codeRoot && (rawPath === '/workspace' || rawPath.startsWith('/workspace/'))) {
    let rel = rawPath.slice('/workspace'.length).replace(/^\/+/, '');
    // codeRoot 本身就叫 code 时，容器内的 /workspace/code/... 会多出一层 code 前缀。
    if (
      (rel === 'code' || rel.startsWith('code/')) &&
      basename(codeRoot) === 'code' &&
      !existsSync(join(codeRoot, 'code'))
    ) {
      rel = rel.slice('code'.length).replace(/^\/+/, '');
    }
    return join(codeRoot, rel);
  }
  return rawPath;
}

export async function execTool(
  bin: string,
  args: string[],
  timeout = 30_000,
  maxBuffer = 16 * 1024 * 1024,
  options: { cwd?: string; toolKind?: 'device' | 'command' } = {},
) {
  try {
    return await run(bin, args, {
      timeout,
      maxBuffer,
      encoding: 'buffer',
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: Buffer | string; stdout?: Buffer | string };
    if (err.code === 'ENOENT') {
      if (options.toolKind === 'command') {
        throw new Error(`未找到命令 ${bin}；请确认文件存在或已加入宿主机 PATH`);
      }
      throw new Error(`未找到设备命令行工具 ${bin}；请确认已加入 PATH 或设置 RIG_ADB_BIN / RIG_HDC_BIN`);
    }
    const detail = [err.stderr?.toString('utf8').trim(), err.stdout?.toString('utf8').trim()]
      .filter(Boolean)
      .join(' | ');
    throw new Error(detail || err.message);
  }
}
