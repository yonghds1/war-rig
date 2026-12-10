import { importLegacySession, localSessions, sessionLabel, type LocalSession } from '../core/sessions.js';
import { stateDir, type Workspace } from '../sandbox/index.js';

export type ResumeChoice = { label: string; run: () => void };
export type ResumeDeps = {
  currentWorkspace: () => Workspace;
  currentSession: { workspace: string; uid: string };
  currentSessionId?: () => string;
  loading: () => boolean;
  busy: () => boolean;
  hasDraft: () => boolean;
  aborted: () => boolean;
  print: (text: string) => void;
  picker?: (choices: ResumeChoice[]) => void;
  preview?: (session: LocalSession, workspace: Workspace) => Promise<string>;
  switchTo: (session: LocalSession, workspace: string) => void;
};

// Presentation-independent: Console lists IDs; TUI renders choices. Both use
// identical matching, import and safety rules and never submit to an Agent.
export function createSessionResume(deps: ResumeDeps) {
  return async (id?: string) => {
    if (deps.loading()) { deps.print('会话历史正在加载，请加载完成后再恢复'); return; }
    const ws = deps.currentWorkspace();
    const sessions = await localSessions(stateDir(ws));
    if (deps.aborted() || deps.currentWorkspace().name !== ws.name) return;
    if (!sessions.length) { deps.print('当前工作区没有可恢复的本地会话；使用 rig new 创建独立会话'); return; }
    const select = async (session: LocalSession) => {
      if (deps.aborted()) return;
      if (deps.currentWorkspace().name !== ws.name) { deps.print('工作区已变化，请重新打开恢复列表'); return; }
      if (!session.legacy && session.binding.provider === 'claude' &&
          session.uid === (deps.currentSessionId?.() ?? deps.currentSession.uid) && ws.name === deps.currentSession.workspace) {
        deps.print('当前已是此会话。Claude 暂不支持历史回显，直接发送消息即可继续。');
        return;
      }
      if (deps.busy()) { deps.print('请等待当前操作完成后再切换会话'); return; }
      if (deps.hasDraft()) { deps.print('请先发送或清除草稿和附件，再切换会话'); return; }
      const imported = await importLegacySession(stateDir(ws), session);
      if (deps.aborted() || deps.currentWorkspace().name !== ws.name || deps.busy() || deps.hasDraft()) {
        deps.print('状态已变化，未切换会话；请重新选择'); return;
      }
      deps.switchTo(imported, ws.name);
    };
    const preview = async (session: LocalSession) => {
      if (session.legacy || session.binding.provider !== 'codex' || !deps.preview) {
        deps.print('该会话不可预览历史；这不代表无法续接原上下文。');
        return;
      }
      try {
        const text = await deps.preview(session, ws);
        if (!deps.aborted() && deps.currentWorkspace().name === ws.name) deps.print(text || '没有可展示的历史消息');
      } catch {
        if (!deps.aborted() && deps.currentWorkspace().name === ws.name) deps.print('无法读取历史；未切换会话。');
      }
    };
    if (id === '--last') {
      const latest = sessions.find(s => !s.legacy && !(ws.name === deps.currentSession.workspace && s.uid === (deps.currentSessionId?.() ?? deps.currentSession.uid)));
      if (!latest) { deps.print('当前工作区没有其他可恢复会话'); return; }
      await select(latest); return;
    }
    if (id) {
      const selected = sessions.find(s => s.uid === id.replace(/^--preview /, ''));
      if (!selected) { deps.print('当前工作区没有匹配的会话编号；输入 /resume 查看可用编号'); return; }
      if (id.startsWith('--preview ')) await preview(selected);
      else await select(selected);
      return;
    }
    if (deps.picker) {
      deps.picker(sessions.map(session => ({
        label: sessionLabel(session, session.uid === (deps.currentSessionId?.() ?? deps.currentSession.uid) && ws.name === deps.currentSession.workspace),
        run: () => { void select(session).catch(error => deps.print(`恢复失败：${error instanceof Error ? error.message : String(error)}`)); },
      })));
    } else {
      deps.print('可恢复会话（使用 /resume <会话编号> 选择）：\n' + sessions.map(s => `${s.uid}  ${sessionLabel(s, s.uid === (deps.currentSessionId?.() ?? deps.currentSession.uid) && ws.name === deps.currentSession.workspace)}`).join('\n'));
    }
  };
}
