import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import {
  assertDeviceId,
  assertInt,
  assertPlatform,
  assertPort,
  execTool,
  resolveAdbBin,
  resolveHdcBin,
  resolveHostArtifactPath,
  resolveToolArgPath,
} from './drivers.js';

export async function listDevices(platformRaw: unknown) {
  const scope = platformRaw === undefined ? 'all' : String(platformRaw);
  if (!['all', 'android', 'harmony'].includes(scope)) {
    throw new Error('platform 仅支持 all、android 或 harmony');
  }
  const out: { android?: string; harmony?: string; errors?: Record<string, string> } = {};
  const errors: Record<string, string> = {};
  if (scope === 'all' || scope === 'android') {
    try {
      const { stdout } = await execTool(await resolveAdbBin(), ['devices', '-l'], 10_000);
      out.android = stdout.toString('utf8').trim();
    } catch (error) {
      errors.android = error instanceof Error ? error.message : String(error);
    }
  }
  if (scope === 'all' || scope === 'harmony') {
    try {
      const { stdout } = await execTool(await resolveHdcBin(), ['list', 'targets', '-v'], 10_000);
      out.harmony = stdout.toString('utf8').trim();
    } catch (error) {
      errors.harmony = error instanceof Error ? error.message : String(error);
    }
  }
  if (Object.keys(errors).length) out.errors = errors;
  return out;
}

export async function reversePort(args: Record<string, unknown>) {
  const platform = assertPlatform(args.platform);
  const device = assertDeviceId(args.device);
  const action = args.action === undefined ? 'set' : String(args.action);
  if (!['set', 'list', 'remove'].includes(action)) {
    throw new Error('action 必须为 set、list 或 remove');
  }
  if (action === 'list') {
    if (platform === 'android') {
      const bin = await resolveAdbBin();
      const { stdout } = await execTool(bin, [...(device ? ['-s', device] : []), 'reverse', '--list'], 10_000);
      return { status: 'listed', platform, output: stdout.toString('utf8').trim() };
    }
    const bin = await resolveHdcBin();
    const { stdout } = await execTool(bin, [...(device ? ['-t', device] : []), 'rport', 'ls'], 10_000);
    return { status: 'listed', platform, output: stdout.toString('utf8').trim() };
  }
  const remotePort = assertPort(args.remotePort, 'remotePort');
  if (action === 'remove') {
    const localPort = args.localPort === undefined ? undefined : assertPort(args.localPort, 'localPort');
    if (platform === 'android') {
      const bin = await resolveAdbBin();
      const { stdout } = await execTool(bin, [...(device ? ['-s', device] : []), 'reverse', '--remove', `tcp:${remotePort}`], 10_000);
      return { status: 'removed', platform, remotePort, output: stdout.toString('utf8').trim() };
    }
    const bin = await resolveHdcBin();
    const cmdArgs = [
      ...(device ? ['-t', device] : []),
      'rport',
      'remove',
      `tcp:${remotePort}`,
      ...(localPort ? [`tcp:${localPort}`] : []),
    ];
    const { stdout } = await execTool(bin, cmdArgs, 10_000);
    return { status: 'removed', platform, remotePort, output: stdout.toString('utf8').trim() };
  }
  const localPort = assertPort(args.localPort, 'localPort');
  if (platform === 'android') {
    const bin = await resolveAdbBin();
    const cmdArgs = [...(device ? ['-s', device] : []), 'reverse', `tcp:${remotePort}`, `tcp:${localPort}`];
    const { stdout } = await execTool(bin, cmdArgs, 10_000);
    return { status: 'reversed', platform, remotePort, localPort, output: stdout.toString('utf8').trim() };
  }
  const bin = await resolveHdcBin();
  const cmdArgs = [...(device ? ['-t', device] : []), 'rport', `tcp:${remotePort}`, `tcp:${localPort}`];
  const { stdout } = await execTool(bin, cmdArgs, 10_000);
  return { status: 'reversed', platform, remotePort, localPort, output: stdout.toString('utf8').trim() };
}

const BUILD_SHELL_META = /[;&|`$<>\r\n\0]/;
const BARE_COMMAND = /^[A-Za-z0-9._-]+$/;
const BLOCKED_BUILD_COMMANDS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'rm',
  'sudo',
  'su',
  'chmod',
  'chown',
  'kill',
  'pkill',
  'mkfs',
  'dd',
]);

function mapBuildPath(raw: string, codeRoot: string): string {
  const mapped = raw === '/workspace' || raw.startsWith('/workspace/') ? resolveHostArtifactPath(raw) : raw;
  return isAbsolute(mapped) ? resolve(mapped) : resolve(codeRoot, mapped);
}

function resolveBuildCwd(raw: unknown, codeRoot: string): string {
  if (raw === undefined) return codeRoot;
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('cwd 必须为非空字符串');
  const cwd = mapBuildPath(raw, codeRoot);
  if (cwd !== codeRoot && !cwd.startsWith(codeRoot + sep)) {
    throw new Error('cwd 必须位于工作区代码目录内');
  }
  return cwd;
}

function resolveBuildCommand(raw: unknown, codeRoot: string, cwd: string): string {
  if (typeof raw !== 'string' || !raw) throw new Error('command 必须为非空字符串');
  if (BUILD_SHELL_META.test(raw)) {
    throw new Error('command 不能包含换行、NUL 或 shell 元字符');
  }
  if (raw.includes('/') || raw.includes('\\') || raw.startsWith('/workspace/')) {
    // 绝对路径（含 /workspace/... 映射）仍以代码目录为基准；相对路径以实际 cwd 为基准。
    const command = isAbsolute(raw) ? mapBuildPath(raw, codeRoot) : resolve(cwd, raw);
    // 允许直接使用当前 Rig 运行时（如测试/脚本以 process.execPath 调用 node）。
    if (command === resolve(process.execPath)) return command;
    if (command !== codeRoot && !command.startsWith(codeRoot + sep)) {
      throw new Error('command 必须位于工作区代码目录内');
    }
    return command;
  }
  if (!BARE_COMMAND.test(raw)) {
    throw new Error('command 仅支持裸命令名或代码目录内的可执行文件路径');
  }
  if (BLOCKED_BUILD_COMMANDS.has(raw.toLowerCase())) {
    throw new Error(`command 不允许执行系统 shell 或破坏性命令：${raw}`);
  }
  return raw;
}

export async function buildArtifact(args: Record<string, unknown>) {
  const codeRootEnv = process.env.RIG_WORKSPACE_CODE_ROOT;
  if (!codeRootEnv) throw new Error('未设置 RIG_WORKSPACE_CODE_ROOT，无法执行构建命令');
  const codeRoot = resolve(codeRootEnv);
  const cwd = resolveBuildCwd(args.cwd, codeRoot);
  const command = resolveBuildCommand(args.command, codeRoot, cwd);

  const cmdArgs = args.args === undefined ? [] : args.args;
  if (!Array.isArray(cmdArgs) || cmdArgs.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new Error('args 必须为不含 NUL 的字符串数组');
  }

  let timeoutMs = 600_000;
  if (args.timeoutMs !== undefined) {
    const parsed = Number(args.timeoutMs);
    if (!Number.isInteger(parsed) || parsed < 1000 || parsed > 900_000) {
      throw new Error('timeoutMs 必须为 1000-900000 的整数');
    }
    timeoutMs = parsed;
  }

  const { stdout, stderr } = await execTool(command, cmdArgs as string[], timeoutMs, undefined, { cwd, toolKind: 'command' });
  const output = [stdout.toString('utf8').trim(), stderr.toString('utf8').trim()].filter(Boolean).join('\n');
  return { status: 'ok', command, cwd, output };
}

export async function runDeviceShell(args: Record<string, unknown>) {
  const platform = assertPlatform(args.platform);
  const device = assertDeviceId(args.device);
  const command = args.command;
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('command 必须为非空字符串');
  }
  if (/[\r\n\0]/.test(command)) {
    throw new Error('command 不能包含回车、换行或 NUL 字符');
  }
  const extraArgs = args.args === undefined ? [] : args.args;
  if (!Array.isArray(extraArgs) || extraArgs.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new Error('args 必须为不含 NUL 的字符串数组');
  }
  let timeoutMs = 30_000;
  if (args.timeoutMs !== undefined) {
    const parsed = Number(args.timeoutMs);
    if (!Number.isInteger(parsed) || parsed < 1000 || parsed > 120_000) {
      throw new Error('timeoutMs 必须为 1000-120000 的整数');
    }
    timeoutMs = parsed;
  }
  const bin = platform === 'android' ? await resolveAdbBin() : await resolveHdcBin();
  const prefix = device ? (platform === 'android' ? ['-s', device] : ['-t', device]) : [];
  const { stdout, stderr } = await execTool(bin, [...prefix, 'shell', command, ...(extraArgs as string[])], timeoutMs);
  const output = [stdout.toString('utf8').trim(), stderr.toString('utf8').trim()].filter(Boolean).join('\n');
  return { status: 'ok', platform, output };
}

export async function installArtifact(args: Record<string, unknown>) {
  const platform = assertPlatform(args.platform);
  const device = assertDeviceId(args.device);
  const rawPath = typeof args.artifactPath === 'string' ? args.artifactPath.trim() : '';
  if (!rawPath) throw new Error('请提供 artifactPath');
  const artifactPath = resolveHostArtifactPath(rawPath);
  const info = await stat(artifactPath).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`安装包文件不存在：${artifactPath}`);
  if (platform === 'android') {
    if (!/\.apk$/i.test(artifactPath)) throw new Error('Android 安装包必须为 .apk 文件');
    const bin = await resolveAdbBin();
    const targetPath = await resolveToolArgPath(artifactPath, bin);
    const cmdArgs = [...(device ? ['-s', device] : []), 'install', '-r', targetPath];
    const { stdout } = await execTool(bin, cmdArgs, 120_000);
    let launchOutput = '';
    if (typeof args.launchTarget === 'string' && args.launchTarget.trim()) {
      const target = args.launchTarget.trim();
      if (!/^[A-Za-z0-9._/$]+$/.test(target)) throw new Error('launchTarget 格式无效');
      const res = await execTool(bin, [...(device ? ['-s', device] : []), 'shell', 'am', 'start', '-n', target], 15_000);
      launchOutput = res.stdout.toString('utf8').trim();
    }
    return { status: 'installed', platform, output: stdout.toString('utf8').trim(), ...(launchOutput ? { launchOutput } : {}) };
  }
  if (!/\.hap$/i.test(artifactPath)) throw new Error('鸿蒙安装包必须为 .hap 文件');
  const bin = await resolveHdcBin();
  const targetPath = await resolveToolArgPath(artifactPath, bin);
  const cmdArgs = [...(device ? ['-t', device] : []), 'install', '-r', targetPath];
  const { stdout } = await execTool(bin, cmdArgs, 120_000);
  let launchOutput = '';
  if (typeof args.launchTarget === 'string' && args.launchTarget.trim()) {
    const parts = args.launchTarget.trim().split('/');
    if (parts.length !== 2 || parts.some(p => !/^[A-Za-z0-9._-]+$/.test(p))) {
      throw new Error('鸿蒙 launchTarget 须为 bundleName/abilityName 格式');
    }
    const res = await execTool(
      bin,
      [...(device ? ['-t', device] : []), 'shell', 'aa', 'start', '-a', parts[1], '-b', parts[0]],
      15_000,
    );
    launchOutput = res.stdout.toString('utf8').trim();
  }
  return { status: 'installed', platform, output: stdout.toString('utf8').trim(), ...(launchOutput ? { launchOutput } : {}) };
}

export async function fetchLogs(args: Record<string, unknown>) {
  const platform = assertPlatform(args.platform);
  const device = assertDeviceId(args.device);
  const lines = Math.min(500, Math.max(1, Number(args.lines ?? 100) || 100));
  const filter = typeof args.filter === 'string' ? args.filter : '';
  const raw = platform === 'android'
    ? (await execTool(await resolveAdbBin(), [...(device ? ['-s', device] : []), 'logcat', '-d', '-t', String(lines)], 15_000)).stdout.toString('utf8')
    : (await execTool(await resolveHdcBin(), [...(device ? ['-t', device] : []), 'shell', 'hilog', '-x'], 15_000)).stdout.toString('utf8');
  let outputLines = raw.split(/\r?\n/);
  if (filter) outputLines = outputLines.filter(line => line.includes(filter));
  return { platform, lines: outputLines.slice(-lines).join('\n') };
}

export async function takeScreenshot(args: Record<string, unknown>) {
  const platform = assertPlatform(args.platform);
  const device = assertDeviceId(args.device);
  const dir = process.env.RIG_DEVICE_SCREENSHOT_DIR || process.env.RIG_SCREENSHOT_DIR || join(tmpdir(), 'rig-device-screenshots');
  await mkdir(dir, { recursive: true });
  const rawName = typeof args.filename === 'string' && args.filename.trim()
    ? basename(args.filename.trim())
    : `shot-${platform}-${Date.now()}.png`;
  const safeName = /^[A-Za-z0-9._-]+$/.test(rawName) ? rawName : `shot-${platform}-${Date.now()}.png`;
  const outPath = join(dir, safeName.endsWith('.png') ? safeName : `${safeName}.png`);
  let pngBuffer: Buffer;
  if (platform === 'android') {
    const bin = await resolveAdbBin();
    const { stdout } = await execTool(bin, [...(device ? ['-s', device] : []), 'exec-out', 'screencap', '-p'], 20_000, 32 * 1024 * 1024);
    pngBuffer = stdout;
    await writeFile(outPath, pngBuffer);
  } else {
    const bin = await resolveHdcBin();
    const remotePath = '/data/local/tmp/rig_device_shot.png';
    await execTool(bin, [...(device ? ['-t', device] : []), 'shell', 'snapshot_display', '-f', remotePath], 20_000);
    const localArg = await resolveToolArgPath(outPath, bin);
    await execTool(bin, [...(device ? ['-t', device] : []), 'file', 'recv', remotePath, localArg], 20_000);
    pngBuffer = await readFile(outPath);
  }
  return { platform, path: outPath, bytes: pngBuffer.length, base64: pngBuffer.toString('base64') };
}

const ANDROID_KEYCODES: Record<string, string> = {
  BACK: 'KEYCODE_BACK',
  HOME: 'KEYCODE_HOME',
  ENTER: 'KEYCODE_ENTER',
  DEL: 'KEYCODE_DEL',
  TAB: 'KEYCODE_TAB',
  ESCAPE: 'KEYCODE_ESCAPE',
};

const HARMONY_KEYCODES: Record<string, string> = {
  BACK: 'Back',
  HOME: 'Home',
  ENTER: '2054',
  DEL: '2055',
};

function sanitizeInputText(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.length || raw.length > 500 || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error('text 须为 1-500 字符的非控制字符文本');
  }
  return raw;
}

export async function uiAction(args: Record<string, unknown>) {
  const platform = assertPlatform(args.platform);
  const device = assertDeviceId(args.device);
  const action = String(args.action ?? '');
  if (!['tap', 'swipe', 'text', 'key', 'dump'].includes(action)) {
    throw new Error('action 必须为 tap、swipe、text、key 或 dump');
  }
  if (platform === 'android') {
    const bin = await resolveAdbBin();
    const prefix = device ? ['-s', device] : [];
    if (action === 'tap') {
      const x = assertInt(args.x, 'x');
      const y = assertInt(args.y, 'y');
      await execTool(bin, [...prefix, 'shell', 'input', 'tap', String(x), String(y)], 10_000);
      return { status: 'ok', platform, action, x, y };
    }
    if (action === 'swipe') {
      const x = assertInt(args.x, 'x');
      const y = assertInt(args.y, 'y');
      const x2 = assertInt(args.x2, 'x2');
      const y2 = assertInt(args.y2, 'y2');
      const durationMs = args.durationMs === undefined ? 300 : assertInt(args.durationMs, 'durationMs', 50, 5000);
      await execTool(bin, [...prefix, 'shell', 'input', 'swipe', String(x), String(y), String(x2), String(y2), String(durationMs)], 15_000);
      return { status: 'ok', platform, action, x, y, x2, y2, durationMs };
    }
    if (action === 'text') {
      const text = sanitizeInputText(args.text);
      const escaped = `'${text.replace(/'/g, "'\\''").replace(/ /g, '%s')}'`;
      await execTool(bin, [...prefix, 'shell', 'input', 'text', escaped], 10_000);
      return { status: 'ok', platform, action, length: text.length };
    }
    if (action === 'key') {
      const key = String(args.key ?? '').toUpperCase();
      const keycode = ANDROID_KEYCODES[key] ?? (/^KEYCODE_[A-Z0-9_]+$/.test(key) ? key : undefined);
      if (!keycode) throw new Error(`不支持的按键：${key}`);
      await execTool(bin, [...prefix, 'shell', 'input', 'keyevent', keycode], 10_000);
      return { status: 'ok', platform, action, key: keycode };
    }
    const remoteXml = '/data/local/tmp/rig_uidump.xml';
    await execTool(bin, [...prefix, 'shell', 'uiautomator', 'dump', remoteXml], 20_000);
    const { stdout } = await execTool(bin, [...prefix, 'shell', 'cat', remoteXml], 15_000);
    const xml = stdout.toString('utf8').slice(0, 64_000);
    return { platform, action, layout: xml };
  }

  const bin = await resolveHdcBin();
  const prefix = device ? ['-t', device] : [];
  if (action === 'tap') {
    const x = assertInt(args.x, 'x');
    const y = assertInt(args.y, 'y');
    await execTool(bin, [...prefix, 'shell', 'uitest', 'uiInput', 'click', String(x), String(y)], 10_000);
    return { status: 'ok', platform, action, x, y };
  }
  if (action === 'swipe') {
    const x = assertInt(args.x, 'x');
    const y = assertInt(args.y, 'y');
    const x2 = assertInt(args.x2, 'x2');
    const y2 = assertInt(args.y2, 'y2');
    await execTool(bin, [...prefix, 'shell', 'uitest', 'uiInput', 'swipe', String(x), String(y), String(x2), String(y2)], 15_000);
    return { status: 'ok', platform, action, x, y, x2, y2 };
  }
  if (action === 'text') {
    const text = sanitizeInputText(args.text);
    const x = args.x === undefined ? 1 : assertInt(args.x, 'x');
    const y = args.y === undefined ? 1 : assertInt(args.y, 'y');
    const escaped = `'${text.replace(/'/g, "'\\''")}'`;
    await execTool(bin, [...prefix, 'shell', 'uitest', 'uiInput', 'inputText', String(x), String(y), escaped], 10_000);
    return { status: 'ok', platform, action, length: text.length };
  }
  if (action === 'key') {
    const key = String(args.key ?? '').toUpperCase();
    const mapped = HARMONY_KEYCODES[key];
    if (!mapped) throw new Error(`鸿蒙暂不支持的按键：${key}`);
    await execTool(bin, [...prefix, 'shell', 'uitest', 'uiInput', 'keyEvent', mapped], 10_000);
    return { status: 'ok', platform, action, key: mapped };
  }
  const remoteJson = '/data/local/tmp/rig_uidump.json';
  await execTool(bin, [...prefix, 'shell', 'uitest', 'dumpLayout', '-p', remoteJson], 20_000);
  const { stdout } = await execTool(bin, [...prefix, 'shell', 'cat', remoteJson], 15_000);
  return { platform, action, layout: stdout.toString('utf8').slice(0, 64_000) };
}
