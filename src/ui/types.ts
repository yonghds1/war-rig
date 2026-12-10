import type { HostEvent } from '../host/events.js';

export type UiAdapter = {
  // 最终回复已完整显示时返回 true；其他事件不需要确认。
  render(event: HostEvent): boolean | void;
  // 设置输入提示符的回调（交互终端使用）。
  setPrompt(prompt: () => void): void;
  // 结束流式输出、恢复行首，便于打印普通文本。
  finishStream(): void;
};
