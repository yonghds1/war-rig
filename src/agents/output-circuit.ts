export const unavailableReasoningPlaceholder = '<thinking>[reasoning unavailable]</thinking>';
export const unavailableReasoningLimit = 3;

export class UnavailableReasoningCircuit {
  private remainder = '';
  private count = 0;

  push(text: string) {
    const pending = this.remainder;
    let input = pending + text;
    this.remainder = '';
    if (pending && !unavailableReasoningPlaceholder.startsWith(input)) this.count = 0;
    while (input) {
      if (unavailableReasoningPlaceholder.startsWith(input) && input.length < unavailableReasoningPlaceholder.length) {
        this.remainder = input;
        break;
      }
      if (input.startsWith(unavailableReasoningPlaceholder)) {
        this.count++;
        input = input.slice(unavailableReasoningPlaceholder.length);
        if (this.count >= unavailableReasoningLimit) return true;
        continue;
      }
      const next = input.indexOf(unavailableReasoningPlaceholder[0], 1);
      const consumed = next < 0 ? input.length : next;
      if (input.slice(0, consumed).trim()) this.count = 0;
      input = input.slice(consumed);
    }
    return false;
  }

  reset() {
    this.remainder = '';
    this.count = 0;
  }
}
