import type { Runtime } from '../runtime/runtime.js';
import type { TuiUi } from '../ui/tui/index.js';
import type { HostEventBus } from './events.js';

type ModelPickerDeps = {
 runtime: Runtime; tui: TuiUi; bus: HostEventBus; localChat: string; wsName: string;
 shutdown: AbortSignal; loading: () => boolean; hasAttachments: () => boolean;
 sanitize: (text: string) => string; print: (text: string) => void; reportInputError: (error: unknown) => void;
};

// Pending UI choices never mutate runtime state until the confirmation action.
export function showModelPicker({runtime,tui,bus,localChat,wsName,shutdown,loading,hasAttachments,sanitize,print,reportInputError}: ModelPickerDeps) {
  let revision = 0;
  const cancel = () => { revision++; };
  const openingSession = runtime.currentLocalSession();
  const active = () => !shutdown.aborted && runtime.currentWorkspace().name === wsName && runtime.currentLocalSession() === openingSession;
  const fail = (e: unknown) => reportInputError(e);
  const commit = (provider: 'codex' | 'claude', model: string | null) => {
    if (!active()) return;
    try {
      if (loading() || tui.hasDraft() || hasAttachments()) throw new Error('请等待历史加载完成，并发送或清除草稿和附件后再切换');
      const changed = runtime.selectMainAgentModel(provider, model, true);
      bus.emit({ kind: 'main.model', workspace: wsName, chat: localChat, provider, model: model ?? undefined, source: 'requested' });
      tui.setModel(`${model ?? 'CLI 默认'}（下轮请求）`);
      print(changed ? '已切换 Agent，将使用独立原生会话；原会话保留，可通过 /resume 恢复。上下文未迁移，下轮请求生效。' : '已记住本地选择，下轮生效。');
    } catch (e) { fail(e); }
  };
  const confirm = (provider: 'codex' | 'claude', model: string | null) => {
    const label = provider === 'claude' ? 'Claude Code' : 'codex';
    if (!active()) return;
    tui.showSessionPicker([
      {label: `确认：${label} ${model ?? 'CLI 默认'}`, run: () => commit(provider, model)},
      {label: '返回模型选择', run: () => { void models(provider).catch(fail); }},
      {label: '取消，不做更改', run: cancel},
    ], '3/3 确认 Agent / 模型', () => { void models(provider).catch(fail); }, { hint: provider !== runtime.mainProvider() ? '新建独立会话，不迁移上下文；原会话可通过 /resume 恢复' : '沿用当前会话，下轮请求生效' });
  };
  const models = async (provider: 'codex' | 'claude') => {
    const token = ++revision;
    if (provider === 'codex') tui.showSessionPicker([{label: '取消加载，不做更改', run: cancel}], '正在读取 codex 模型…', agents, {});
    const choices = provider === 'codex' ? await runtime.codexModels(true) : [];
    if (!active() || token !== revision) return;
    const label = provider === 'claude' ? 'Claude Code' : 'codex';
    tui.showSessionPicker([
      {label: `${label} CLI 默认`, run: () => confirm(provider, null)},
      ...choices.map(m => ({label: `${label} ${sanitize(m.model)} · ${sanitize(m.label)}`, run: () => confirm(provider, m.model)})),
      ...(provider === 'claude' ? [{label: '输入模型别名 / 完整名称…', run: () => tui.showModelInput('Claude Code 模型名称', value => confirm(provider, value), () => { void models(provider).catch(fail); })}] : []),
      {label: '返回 Agent 选择', run: agents},
      {label: '取消，不做更改', run: cancel},
    ], `2/3 选择 ${label} 模型`, agents, {});
  };
  const agents = () => {
    revision++;
    if (!active()) return;
    tui.showSessionPicker([
      ...(['claude', 'codex'] as const).map(provider => ({
        label: `${provider === 'claude' ? 'Claude Code' : 'codex'}${provider === runtime.mainProvider() ? ' · 当前' : ''}${runtime.mainAgentChoices().includes(provider) ? '' : ' · 未验证，需 rig init'}`,
        run: () => { if (!runtime.mainAgentChoices().includes(provider)) { fail('请先运行 rig init --agents ' + provider + ' 验证该 Agent'); agents(); return; } void models(provider).catch(fail); },
      })),
      {label: '取消，不做更改', run: cancel},
      {label: '恢复 Rig 默认', run: () => tui.showSessionPicker([
        {label: '确认清除本地偏好', run: () => { if (!active()) return; try { runtime.resetMainPreference(); bus.emit({kind:'main.model', workspace:wsName, chat:localChat, provider:runtime.mainProvider(), source:'requested'}); print('已恢复 Rig 默认。'); } catch (e) { fail(e); } }},
        {label: '取消，不做更改', run: cancel},
      ], '恢复 Rig 默认', agents, {})},
    ], '1/3 选择 Agent / 模型', cancel, {});
  };
  agents();
}
