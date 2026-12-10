#!/usr/bin/env node
import { handleNew, handleResume } from './cli/resume.js';
import { createRequire } from 'node:module';
import { bridge } from './agents/mcp.js';
import { handleChannel, handleCodex, handleConfig, handleGit, handleMcp, handleModel, handlePlugin, handleRole, handleWeCom } from './cli/config.js';
import { handleInitOrDoctor } from './cli/init.js';
import { handleStart } from './cli/start.js';
import { handleWorkspace } from './cli/workspace.js';
import { parseAskArgs } from './core/attachments.js';
import { config, workspace } from './core/config.js';
import { showLogs } from './core/logs.js';
import { taskHistory } from './core/tasks.js';
import { Runtime } from './runtime/index.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

const help = `Rig manages personal workspaces and coding agents.

Usage:
  rig --version
  rig init [--agents codex,claude] [--skip-channel]
  rig model list
  rig model add <codex|claude> <alias> <model>
  rig model remove <codex|claude> <alias>
  rig model default <codex|claude> <model|alias|clear>
  rig role list [workspace]
  rig role bind <role> <codex|claude> <alias>
  rig role unbind <role>
  rig doctor
  rig config progress <minutes>
  rig config task-timeout <minutes|0|clear>
  rig config main <codex|claude>
  rig config preview <port|clear>
  rig git identity <name> <email> [workspace]
  rig git identity clear [workspace]
  rig git identity promote <workspace> [--force]
  rig channel list
  rig channel setup [id] [args...]
  rig channel bind <id> [args...]
  rig channel use <id>
  rig channel remove <id>
  rig channel doctor [id]
  rig wecom setup [args...]  (compatibility alias)
  rig wecom bind [args...]   (compatibility alias)
  rig workspace add <name> <path>
  rig workspace use <name>
  rig workspace <init|activate|start|stop|restart|app-activate|app-start|app-stop|app-restart|app-clean|status|doctor|rebuild|recreate|session-reset> [name]
  rig workspace shell [name] [--start] [--shell executable]
  rig workspace preview <port|clear> [name]
  rig workspace doctor [name] [--tools]
  rig workspace refresh <service> [name]
  rig workspace codex set <name> <url> <model> <key-env>
  rig workspace codex clear [name]
  rig workspace codex sandbox <name> <docker|native|native-userns>
  rig codex reuse-host <on|off>
  rig mcp list
  rig mcp add <name> <url> | -- <command> [args...]
  rig mcp remove <name>
  rig plugin <list|enable|disable|doctor|install|uninstall> [id|pkg|dir] [workspace]
  rig ask [-i <image>]... <message>
  rig task <id>
  rig logs [--follow] [--task <id>]
  rig start [--tui]
  rig resume [session-id] [--tui]
  rig new [--tui]`;

async function main(args: string[]) {
  const [command, action, name, path] = args;
  if (args.length === 1 && (command === '--version' || command === '-v')) { console.log(version); return; }
  if (!command || args.includes('--help') || args.includes('-h')) { console.log(help); return; }
  if (command === 'task' && action && args.length === 2) { console.log(JSON.stringify(await taskHistory(action), null, 2)); return; }
  if (command === 'mcp-bridge' && action) return bridge(action);

  const { loadExternalPlugins } = await import('./plugins/loader.js');
  await loadExternalPlugins();
  const settings = await config();
  if (command === 'doctor' || command === 'init') return handleInitOrDoctor(command, args, settings);
  if (command === 'model' && await handleModel(action, args, settings)) return;
  if (command === 'role' && await handleRole(action, args, settings, name)) return;
  if (command === 'git' && await handleGit(action, args, settings)) return;
  if (command === 'config' && await handleConfig(action, name, settings)) return;
  if (command === 'channel' && await handleChannel(action, args, settings)) return;
  if (command === 'wecom' && await handleWeCom(action, args, settings, name, path)) return;
  if (command === 'codex' && await handleCodex(action, name, args, settings)) return;
  if (command === 'mcp' && await handleMcp(action, args, settings)) return;
  if (command === 'plugin' && await handlePlugin(action, args, settings)) return;
  if (command === 'workspace' && await handleWorkspace(args, settings)) return;
  if (command === 'ask' && action) {
    const { text, images } = parseAskArgs(args.slice(1));
    if (!text && !images.length) throw new Error('用法：rig ask [-i <图片路径>]... <消息>');
    const runtime = new Runtime(settings, async (_chat, reply) => { console.log(reply); });
    try {
      await runtime.receive({ id: 'local', chat: 'local', text, ...(images.length ? { attachments: images } : {}) });
      await runtime.idle();
    } finally { await runtime.close(); }
    return;
  }
  if (command === 'logs') {
    const index = args.indexOf('--task');
    if (index >= 0 && (!args[index + 1] || args[index + 1].startsWith('--'))) throw new Error('请指定任务编号');
    await showLogs(workspace(settings), args.includes('--follow'), index < 0 ? undefined : args[index + 1]);
    return;
  }
  if (command === 'resume') return handleResume(args, settings, version);
  if (command === 'new') return handleNew(args, settings, version);
  if (command === 'start') return handleStart(args, settings, version);
  throw new Error('未知命令，运行 rig --help 查看用法');
}

try { await main(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
