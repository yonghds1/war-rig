import type { Runtime } from '../runtime/runtime.js';
import type { PickerGroup, TuiUi } from '../ui/tui/index.js';
import type { HostEventBus } from './events.js';

type ModelPickerDeps = {
 runtime: Runtime; tui: TuiUi; bus: HostEventBus; localChat: string; wsName: string;
 shutdown: AbortSignal; loading: () => boolean; hasAttachments: () => boolean;
 sanitize: (text: string) => string; print: (text: string) => void; reportInputError: (error: unknown) => void;
};

// Pending UI choices never mutate runtime state until the confirmation action.
export function showModelPicker({runtime,tui,bus,localChat,wsName,shutdown,loading,hasAttachments,sanitize,print,reportInputError}: ModelPickerDeps) {
  let revision = 0;
  let target: 'session' | 'main' | 'child' = 'session';
  const titles = {session: '当前主会话', main: '主 Agent 默认', child: '子 Agent 默认'};
  const cancel = () => { revision++; };
  const openingSession = runtime.currentLocalSession();
  const active = () => !shutdown.aborted && runtime.currentWorkspace().name === wsName && runtime.currentLocalSession() === openingSession;
  const fail = (e: unknown) => reportInputError(e);
  const commit = async (provider: 'codex' | 'claude', model: string | null) => {
    if (!active()) return;
    try {
      if (target !== 'session') {
        const lane = target;
        await runtime.saveModelLane(lane, provider, model);
        print(`已保存${titles[lane]}：${provider} · ${model ?? 'CLI 默认'}`);
        return;
      }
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
    ], '3/3 确认 Agent / 模型', () => { void models(provider).catch(fail); }, { hint: target === 'child' ? '仅影响新派发；沙盒与网关限制仍生效' : target === 'main' ? '保存全局默认；已有本地会话覆盖优先' : provider !== runtime.mainProvider() ? '新建独立会话，不迁移上下文；原会话可通过 /resume 恢复' : '沿用当前会话，下轮请求生效' });
  };
  const family = (model: string) => {
    const clean = model.toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/u, '');
    const match = /^(gpt-\d+(?:\.\d+)?|o\d+(?:\.\d+)?|claude(?:-\d+(?:-\d+)?)?|gemini(?:-\d+(?:\.\d+)?)?)/u.exec(clean);
    return match?.[1] ?? '其他';
  };
  const showModels = (groups: PickerGroup[], title: string, back: () => void) => {
    const picker = (tui as TuiUi & { showGroupedPicker?: TuiUi['showGroupedPicker'] }).showGroupedPicker;
    if (picker) picker.call(tui, groups, title, back, { hint: '直接输入筛选 · ↑↓ 选择 · Esc 返回' });
    else tui.showSessionPicker(groups.flatMap(group => group.commands), title, back, { hint: '↑↓ 选择   Enter 确认   直接输入筛选' });
  };
  const models = async (provider: 'codex' | 'claude') => {
    const token = ++revision;
    if (provider === 'codex') tui.showSessionPicker([{label: '取消加载，不做更改', run: cancel}], '正在读取 codex 模型…', agents, {});
    let choices: Awaited<ReturnType<Runtime['codexModels']>> = [];
    try { if (provider === 'codex') choices = await runtime.codexModels(true); }
    catch (error) { if (active() && token === revision) fail(error); }
    if (!active() || token !== revision) return;
    const label = provider === 'claude' ? 'Claude Code' : 'codex';
    const aliases = typeof (runtime as Runtime & { configuredModels?: (p: 'codex' | 'claude') => { alias: string; model: string }[] }).configuredModels === 'function'
      ? runtime.configuredModels(provider) : [];
    const groups: PickerGroup[] = [];
    groups.push({
      label: '默认与操作',
      commands: [{label: `${label} CLI 默认`, run: () => confirm(provider, null)}],
    });
    if (aliases.length) {
      groups.push({
        label: 'Rig 已配置别名',
        commands: aliases.map(item => ({
          label: `${sanitize(item.alias)}  →  ${sanitize(item.model)}  ${sanitize(item.alias)}`,
          run: () => confirm(provider, item.model),
        })),
      });
    }
    if (choices.length) {
      const grouped = new Map<string, { model: string; label: string }[]>();
      for (const choice of choices) {
        const key = family(choice.model);
        const list = grouped.get(key) ?? [];
        if (!list.some(item => item.model === choice.model)) list.push(choice);
        grouped.set(key, list);
      }
      for (const [name, items] of grouped) {
        groups.push({
        label: `${name} 系列`,
          commands: items.map(item => ({
        label: `${sanitize(item.model)}  ·  ${sanitize(item.label)}`,
            run: () => confirm(provider, item.model),
          })),
        });
      }
    }
    groups.push({
      label: '导航',
      commands: [
        {label: '输入模型别名 / 完整名称…', run: () => tui.showModelInput(`${label} 模型名称`, value => confirm(provider, value), () => { void models(provider).catch(fail); })},
        {label: '返回 Agent 选择', run: agents},
        {label: '取消，不做更改', run: cancel},
      ],
    });
    showModels(groups, `2/3 选择 ${label} 模型`, agents);
  };
  const agents = () => {
    revision++;
    if (!active()) return;
    const available = target === 'child' ? runtime.childAgentChoices() : runtime.mainAgentChoices();
    const current = target === 'child' || target === 'main' ? runtime.modelLane(target) : undefined;
    const configuredLane = target === 'child' || target === 'main' ? target : undefined;
    tui.showSessionPicker([
      ...(['claude', 'codex'] as const).filter(provider => available.includes(provider)).map(provider => ({
        label: `${provider === 'claude' ? 'Claude Code' : 'Codex'}${(target === 'child' ? current?.provider : runtime.mainProvider()) === provider ? ' · 当前' : ''}`,
        run: () => { void models(provider).catch(fail); },
      })),
      {label: '取消，不做更改', run: cancel},
      ...(configuredLane ? [
        ...(current ? [{label: '使用 Provider 默认', run: () => { if (active()) void runtime.saveModelLane(configuredLane, current.provider, null).then(() => print(`已设置${titles[configuredLane]}为 Provider 默认`), fail); }}] : []),
        {label: '恢复继承/兼容默认', run: () => { if (active()) void runtime.saveModelLane(configuredLane, undefined, null).then(() => print(`已恢复${titles[configuredLane]}继承默认`), fail); }},
      ] : [{label: '恢复 Rig 默认', run: () => tui.showSessionPicker([
        {label: '确认清除本地偏好', run: () => { if (!active()) return; try { runtime.resetMainPreference(); bus.emit({kind:'main.model', workspace:wsName, chat:localChat, provider:runtime.mainProvider(), source:'requested'}); print('已恢复 Rig 默认。'); } catch (e) { fail(e); } }},
        {label: '取消，不做更改', run: cancel},
      ], '恢复 Rig 默认', agents, {})}]),
    ], `${titles[target]} · 选择 Agent`, root, target === 'child' ? {hint: 'Agent 来自 Rig 登记；派发仍按当前沙盒就绪状态校验'} : {});
  };
  const root = () => {
    revision++;
    if (!active()) return;
    tui.showSessionPicker((['session', 'main', 'child'] as const).map(key => {
      const value = key === 'session' ? undefined : runtime.modelLane(key);
      const childExplicitlyCleared = key === 'child' && value === null;
      const summary = key === 'session' ? '' : value
        ? ` · ${value.provider} / ${sanitize(value.model ?? 'Provider 默认')}`
        : childExplicitlyCleared ? ' · 无专属覆盖'
          : key === 'child' ? ' · 跟随已有规则' : ' · Rig 默认';
      return { label: `${titles[key]}${summary}`,
        run: () => { target = key; agents(); } };
    }), '模型配置', cancel, {});
  };
  root();
}
