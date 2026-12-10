// Display names only; provider IDs remain stable for configuration and execution.
export function agentDisplayName(agent: string): string {
  return agent === 'claude' ? 'Claude Code' : agent;
}
