import { widthOf } from './model.js';

export function toolbar(terminal: boolean, unread: boolean) {
  const chat = ` ${terminal ? '○' : '●'} 对话${unread ? ' •' : ''} `;
  const shell = ` ${terminal ? '●' : '○'} 沙盒终端 `;
  const shellX = 1 + widthOf(chat) + 1;
  return {
    tabs: [
      { page: 'chat' as const, x: 1, text: chat, width: widthOf(chat), active: !terminal },
      { page: 'terminal' as const, x: shellX, text: shell, width: widthOf(shell), active: terminal },
    ],
    brandX: shellX + widthOf(shell) + 2,
  };
}
