import { GeneralsAgent } from '../../src/agent/agent.ts';
import { CityHalfAgent } from '../../src/agent/city-half.ts';
import type { AgentDecision, AgentObservation, AgentReport, StrategyIntentState } from '../../src/agent/contracts.ts';
import type { SuiteConfig } from './config.ts';
import type { StrategyFeedback } from '../../src/agent/strategy.ts';

export interface SuiteBackend {
  taskExecution?: AgentReport['taskExecution'];
  decide(observation: AgentObservation, state: StrategyIntentState): Promise<{ decision: AgentDecision; feedback: StrategyFeedback | null }>;
  close(): Promise<void>;
}

export async function createSuiteBackend(config: SuiteConfig): Promise<SuiteBackend> {
  if (config.s1Backend === 'city-half-1') {
    const agent = new CityHalfAgent({ ...config, backend: 'city-half-1', reportIntervalMs: config.reportIntervalTurns * config.tickMs });
    return { taskExecution: { allowTaskReinforcement: config.allowTaskReinforcement,
      persistTaskTransport: config.persistTaskTransport },
      decide: (observation, state) => agent.decide(observation, state), close: () => agent.close() };
  }
  let agent: GeneralsAgent;
  if (config.s1Backend === 'legacy') agent = new GeneralsAgent(config);
  else {
    const profiles = await import(new URL('../../tools/local-server/practice/profiles.mjs', import.meta.url).href);
    const frozen = profiles.verifiedPolicy(config.s1Backend);
    const module = await import(frozen.entry.href);
    agent = new module.GeneralsAgent(config);
  }
  return { async decide(observation, state) {
    const decision = agent.decide(observation, state.active, state.status === 'completed');
    return { decision, feedback: agent.getStrategyFeedback() };
  }, async close() {} };
}
