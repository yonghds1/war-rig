import { createServer } from 'node:http';
import type { Tool } from './types.js';

export async function startMcpServer(tools: Record<string, Tool>, token: string) {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403).end();
      return;
    }
    let id: unknown;
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) throw new Error('请求过长');
      }
      const message = JSON.parse(body);
      id = message.id;
      let result: unknown;
      switch (message.method) {
        case 'initialize':
          result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'rig', version: '1' } };
          break;
        case 'tools/list':
          result = {
            tools: Object.entries(tools).map(([name, tool]) => ({
              name,
              description: tool.description,
              inputSchema: {
                type: 'object',
                properties: Object.fromEntries([...tool.fields, ...(tool.optional ?? [])].map(field => [field, { type: 'string' }])),
                required: tool.fields,
              },
            })),
          };
          break;
        case 'tools/call': {
          const { name, arguments: args = {} } = message.params;
          if (!Object.hasOwn(tools, name)) throw new Error('未知工具');
          const tool = tools[name];
          if (tool.fields.some(field => typeof args[field] !== 'string' || !args[field].trim()) ||
              tool.optional?.some(field => args[field] !== undefined && typeof args[field] !== 'string')) {
            throw new Error('参数无效');
          }
          result = { content: [{ type: 'text', text: JSON.stringify(await tool.call(args)) }] };
          break;
        }
        default:
          res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }));
          return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    } catch (error) {
      res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: String(error) } }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('无法绑定 MCP');
  }
  return { port: address.port, close: () => server.close() };
}
