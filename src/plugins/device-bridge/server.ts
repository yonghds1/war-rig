#!/usr/bin/env node
import { createInterface } from 'node:readline';
import {
  buildArtifact,
  fetchLogs,
  installArtifact,
  listDevices,
  reversePort,
  runDeviceShell,
  takeScreenshot,
  uiAction,
} from './actions.js';

const TOOLS = [
  {
    name: 'device_list',
    description: '列出宿主机当前在线的 Android AVD（adb）和鸿蒙模拟器（hdc）设备',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['all', 'android', 'harmony'], description: '可选过滤平台，默认 all' },
      },
    },
  },
  {
    name: 'device_reverse',
    description: '管理宿主机到 Android AVD（adb reverse）或鸿蒙模拟器（hdc rport）的端口反向映射：设置、列出或移除',
    inputSchema: {
      type: 'object',
      required: ['platform'],
      properties: {
        platform: { type: 'string', enum: ['android', 'harmony'] },
        device: { type: 'string', description: '可选设备序列号/target' },
        action: { type: 'string', enum: ['set', 'list', 'remove'], description: '操作类型，默认 set' },
        remotePort: { type: 'integer', description: '模拟器内部监听/访问端口（set/remove 必填）' },
        localPort: { type: 'integer', description: '宿主机端口（set 必填；remove 可选，如 18880）' },
      },
    },
  },
  {
    name: 'device_install',
    description: '安装 Android APK 或鸿蒙 HAP 到外部模拟器（支持容器 /workspace 路径自动映射），可选拉起指定页面/Ability',
    inputSchema: {
      type: 'object',
      required: ['platform', 'artifactPath'],
      properties: {
        platform: { type: 'string', enum: ['android', 'harmony'] },
        device: { type: 'string' },
        artifactPath: { type: 'string', description: '.apk 或 .hap 文件路径' },
        launchTarget: { type: 'string', description: '可选启动目标：Android 为 pkg/activity，鸿蒙为 bundleName/abilityName' },
      },
    },
  },
  {
    name: 'device_logs',
    description: '读取外部 Android AVD（logcat）或鸿蒙模拟器（hilog）最近日志',
    inputSchema: {
      type: 'object',
      required: ['platform'],
      properties: {
        platform: { type: 'string', enum: ['android', 'harmony'] },
        device: { type: 'string' },
        lines: { type: 'integer', description: '返回行数，默认 100，最大 500' },
        filter: { type: 'string', description: '可选关键词过滤' },
      },
    },
  },
  {
    name: 'device_screenshot',
    description: '截取外部 Android AVD 或鸿蒙模拟器当前画面并保存为 PNG 文件，返回路径与图片内容',
    inputSchema: {
      type: 'object',
      required: ['platform'],
      properties: {
        platform: { type: 'string', enum: ['android', 'harmony'] },
        device: { type: 'string' },
        filename: { type: 'string', description: '可选输出文件名' },
      },
    },
  },
  {
    name: 'device_ui',
    description: '在外部 Android AVD 或鸿蒙模拟器执行 UI 交互（tap/swipe/text/key）或获取当前页面控件树（dump）',
    inputSchema: {
      type: 'object',
      required: ['platform', 'action'],
      properties: {
        platform: { type: 'string', enum: ['android', 'harmony'] },
        device: { type: 'string' },
        action: { type: 'string', enum: ['tap', 'swipe', 'text', 'key', 'dump'] },
        x: { type: 'integer' },
        y: { type: 'integer' },
        x2: { type: 'integer' },
        y2: { type: 'integer' },
        durationMs: { type: 'integer', description: 'swipe 持续毫秒数，默认 300' },
        text: { type: 'string', description: 'text 动作输入的文本' },
        key: { type: 'string', description: 'key 动作按键（BACK/HOME/ENTER/DEL/TAB/ESCAPE）' },
      },
    },
  },
  {
    name: 'device_build',
    description: '在宿主机代码目录内执行业务无关的受限构建/打包命令（非 shell，cwd 锁定在代码目录内；供容器内缺乏宿主机 SDK 时使用）',
    inputSchema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', description: '要执行的命令或代码目录内的可执行文件路径，禁止 shell 元字符' },
        args: { type: 'array', items: { type: 'string' }, description: '可选命令参数列表（每项为字符串，不含 NUL）' },
        cwd: { type: 'string', description: '可选工作目录，支持相对路径或 /workspace/...（自动映射），必须位于代码目录内；默认代码目录根' },
        timeoutMs: { type: 'integer', description: '可选超时毫秒数，范围 1000-900000，默认 600000' },
      },
    },
  },
  {
    name: 'device_shell',
    description: '在外部 Android AVD（adb shell）或鸿蒙模拟器（hdc shell）执行业务无关的设备侧只读/调试命令（如 getprop、dumpsys、pm list）',
    inputSchema: {
      type: 'object',
      required: ['platform', 'command'],
      properties: {
        platform: { type: 'string', enum: ['android', 'harmony'] },
        device: { type: 'string', description: '可选设备序列号/target' },
        command: { type: 'string', description: '要在设备侧执行的命令，不含换行或 NUL' },
        args: { type: 'array', items: { type: 'string' }, description: '可选命令参数列表（每项为字符串，不含 NUL）' },
        timeoutMs: { type: 'integer', description: '可选超时毫秒数，范围 1000-120000，默认 30000' },
      },
    },
  },
];

async function handleToolCall(name: string, args: Record<string, unknown>) {
  switch (name) {
    case 'device_list': return await listDevices(args.platform);
    case 'device_reverse': return await reversePort(args);
    case 'device_install': return await installArtifact(args);
    case 'device_logs': return await fetchLogs(args);
    case 'device_screenshot': return await takeScreenshot(args);
    case 'device_ui': return await uiAction(args);
    case 'device_build': return await buildArtifact(args);
    case 'device_shell': return await runDeviceShell(args);
    default: throw new Error(`未知工具：${name}`);
  }
}

function send(msg: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  void (async () => {
    let req: { id?: unknown; method?: string; params?: Record<string, unknown> };
    try {
      req = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
    } catch {
      return;
    }
    if (!Object.hasOwn(req, 'id') || req.id === undefined) return;
    const id = req.id;
    try {
      if (req.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'rig-device-mcp', version: '0.2.0' },
          },
        });
        return;
      }
      if (req.method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }
      if (req.method === 'tools/call') {
        const name = typeof req.params?.name === 'string' ? req.params.name : '';
        const args = (req.params?.arguments && typeof req.params.arguments === 'object' ? req.params.arguments : {}) as Record<string, unknown>;
        const data = await handleToolCall(name, args);
        if (name === 'device_screenshot' && data && typeof data === 'object' && 'base64' in data) {
          const { base64, ...meta } = data as { base64: string; platform: string; path: string; bytes: number };
          send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                { type: 'text', text: JSON.stringify(meta) },
                { type: 'image', data: base64, mimeType: 'image/png' },
              ],
            },
          });
          return;
        }
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data) }] },
        });
        return;
      }
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${req.method}` } });
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      });
    }
  })();
});
