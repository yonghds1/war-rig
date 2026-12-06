#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { inspectPage } from './browser.js';

const TOOLS = [
  {
    name: 'browser_inspect',
    description: '用宿主机无头浏览器访问预览 URL，返回页面标题、可见文本、Console 错误和 HTTP/网络错误（可选同时截图）',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '可选预览地址，默认读取工作区 RIG_PREVIEW_URL' },
        waitMs: { type: 'integer', description: '加载后额外等待渲染毫秒数，默认 1500' },
        selector: { type: 'string', description: '可选 CSS 选择器，只提取该区域文本' },
        captureScreenshot: { type: 'boolean', description: '是否同时返回页面截图，默认 false' },
        fullPage: { type: 'boolean', description: '截图时是否整页截取' },
        width: { type: 'integer', description: '视口宽度，默认 1280' },
        height: { type: 'integer', description: '视口高度，默认 800' },
      },
    },
  },
  {
    name: 'browser_screenshot',
    description: '打开预览 URL 并截取 PNG 画面，返回截图路径、页面标题与图片内容',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '可选预览地址，默认读取工作区 RIG_PREVIEW_URL' },
        waitMs: { type: 'integer', description: '加载后等待毫秒数，默认 1500' },
        fullPage: { type: 'boolean', description: '是否整页截取，默认 false' },
        filename: { type: 'string', description: '可选截图文件名' },
        width: { type: 'integer', description: '视口宽度，默认 1280' },
        height: { type: 'integer', description: '视口高度，默认 800' },
      },
    },
  },
];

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
            serverInfo: { name: 'rig-browser-mcp', version: '0.1.0' },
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
        if (name !== 'browser_inspect' && name !== 'browser_screenshot') {
          throw new Error(`未知工具：${name}`);
        }
        const capture = name === 'browser_screenshot' || Boolean(args.captureScreenshot);
        const result = await inspectPage({
          url: args.url,
          waitMs: args.waitMs,
          selector: args.selector,
          captureScreenshot: capture,
          fullPage: Boolean(args.fullPage),
          filename: args.filename,
          width: args.width,
          height: args.height,
        });
        if (result.screenshot) {
          const { base64, ...shotMeta } = result.screenshot;
          const payload = { ...result, screenshot: shotMeta };
          send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                { type: 'text', text: JSON.stringify(payload) },
                { type: 'image', data: base64, mimeType: 'image/png' },
              ],
            },
          });
          return;
        }
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }] },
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
