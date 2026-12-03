import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const MAX_BUFFER = 16 * 1024 * 1024;
const TIMEOUT_MS = 5000;

export function isWsl(): boolean {
  if (process.platform !== 'linux') return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    return /microsoft|wsl/i.test(readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

async function readWindowsClipboard(): Promise<Buffer> {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$img = [System.Windows.Forms.Clipboard]::GetImage()',
    'if ($null -eq $img) { exit 2 }',
    '$ms = New-Object System.IO.MemoryStream',
    '$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
    '[Convert]::ToBase64String($ms.ToArray())',
  ].join('; ');
  try {
    const { stdout } = await execute(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'utf8' },
    );
    const b64 = stdout.trim();
    if (!b64) throw new Error('剪贴板中没有图片');
    return Buffer.from(b64, 'base64');
  } catch (error) {
    const err = error as { code?: number | string };
    if (err.code === 2) throw new Error('剪贴板中没有图片');
    if (err.code === 'ENOENT') throw new Error('未找到 powershell.exe，无法读取 Windows 剪贴板');
    throw error;
  }
}

async function readLinuxClipboard(): Promise<Buffer> {
  if (process.env.WAYLAND_DISPLAY) {
    try {
      const { stdout } = await execute(
        'wl-paste',
        ['--no-newline', '--type', 'image/png'],
        { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'buffer' },
      );
      if (stdout.length) return stdout;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('剪贴板中没有 PNG 图片');
    }
  }
  try {
    const { stdout } = await execute(
      'xclip',
      ['-selection', 'clipboard', '-t', 'image/png', '-o'],
      { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'buffer' },
    );
    if (!stdout.length) throw new Error('剪贴板中没有图片');
    return stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('请安装 xclip 或 wl-paste 以读取剪贴板图片');
    }
    throw new Error('剪贴板中没有 PNG 图片');
  }
}

async function readMacClipboard(): Promise<Buffer> {
  try {
    const { stdout } = await execute(
      'pngpaste',
      ['-'],
      { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'buffer' },
    );
    if (!stdout.length) throw new Error('剪贴板中没有图片');
    return stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('请安装 pngpaste（brew install pngpaste）以读取剪贴板图片');
    }
    throw new Error('剪贴板中没有图片');
  }
}

export function isPasteKey(key?: { name?: string; ctrl?: boolean; meta?: boolean }): boolean {
  return !!key && key.name === 'v' && !!key.ctrl && !key.meta;
}

export async function readClipboardImage(): Promise<Buffer> {
  if (process.platform === 'win32' || isWsl()) return readWindowsClipboard();
  if (process.platform === 'darwin') return readMacClipboard();
  if (process.platform === 'linux') return readLinuxClipboard();
  throw new Error(`当前系统暂不支持读取剪贴板图片：${process.platform}`);
}
