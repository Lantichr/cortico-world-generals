import { setTimeout as delay } from 'node:timers/promises';
import { createSuiteBackend, type SuiteBackend } from './backend.ts';
import type { AgentDecision, AgentObservation, AgentReport } from '../../src/agent/contracts.ts';
import { createStrategyBrief, createStrategyUpdate, significantStrategyChange, type StrategyBrief } from '../../src/agent/report.ts';
import { IntentController } from '../../src/intent.ts';
import type { FfaArena } from '../../tests/agent/ffa-arena.ts';
import type { SuiteConfig } from './config.ts';
import type { Message, ModelClient } from './provider.ts';
import type { Scenario } from './scenarios.ts';
import { createTools } from './tools.ts';

export type SuiteLog = (event: Record<string, unknown>) => void;
export interface CaseResult {
  scenario: string; variant: 's1' | 'scripted' | 'llm'; repetition: number; kind: 'snapshot' | 'game';
  outcome: 'win' | 'loss' | 'unfinished' | 'snapshot'; turn: number; elapsedTurns: number; wallMs: number;
  modelCalls: number; modelErrors: number; timeouts: number; inputTokens: number; outputTokens: number;
  acceptedIntents: number; rejectedIntents: number; clearedIntents: number;
  s1Moves: number; s1Waits: number; invalidMoves: number; contestedMoves: number;
  maxEstimatedHomeGap: number; ownCities: number; ownArmies: number; homeArmies: number | null;
  latencyMs: number[]; lagTurns: number[];
  referenceChoiceMatch: boolean | null; boundaryRejected: boolean;
  finalIntent: ReturnType<IntentController['snapshot']>;
  cycles: Array<{ id: number; startTurn: number; endTurn: number; durationMs: number; firstAcceptedMs: number | null;
    requests: number; outcome: string }>;
  intentMoves: number;
  autonomousMoves: number;
  preemptedMoves: number;
  acceptedFactAgeTurns: number[];
  eventToCycleStartTurns: number[];
}

export class EvaluationSession {
  readonly intents: IntentController;
  observation!: AgentObservation;
  decision: AgentDecision | null = null;
  decisionControl: 'intent' | 'autonomous' | 'preempted' = 'autonomous';
  private decisionRevision = -1;
  private decisionIntentRevision = -1;
  previousDelivered: StrategyBrief | null = null;
  closed = false;
  modelRequestsInFlight = 0;
  readonly tools: ReturnType<typeof createTools>;
  readonly operatorTask: Scenario['operatorTask'];

  constructor(readonly arena: FfaArena, readonly player: number, readonly gameId: string, readonly agent: SuiteBackend,
    readonly backendName: SuiteConfig['s1Backend'], scenario: Scenario, taskOnly = backendName === 'city-half-1') {
    this.intents = new IntentController(!taskOnly);
    this.operatorTask = structuredClone(scenario.operatorTask);
    this.observe();
    if (scenario.initialIntent) this.intents.submit(scenario.initialIntent(this.observation), this.observation);
    this.tools = createTools({ observation: () => this.observation, status: () => this.status(),
      brief: () => this.deliver(), intents: this.intents, taskOnly });
  }
  observe(): void {
    this.observation = { ...this.arena.observe(this.player), gameId: this.gameId };
    this.intents.refresh(this.observation);
  }
  async decide(): Promise<void> {
    const state = this.intents.snapshot();
    if (this.observation.revision === this.decisionRevision) {
      if (state.lastRevision !== this.decisionIntentRevision) this.discardDecision();
      return;
    }
    const result = await this.agent.decide(this.observation, state);
    if (this.intents.snapshot().lastRevision !== state.lastRevision) {
      this.decision = result.decision; this.discardDecision(); return;
    }
    this.decision = result.decision;
    this.decisionControl = result.feedback?.status === 'preempted' ? 'preempted'
      : state.active && state.active.goal.kind !== 'auto' && result.feedback?.status === 'following' ? 'intent' : 'autonomous';
    this.intents.feedback(result.feedback);
    this.decisionRevision = this.observation.revision;
    this.decisionIntentRevision = state.lastRevision;
  }
  private discardDecision(): void {
    this.decision = { gameId: this.gameId, controlEpoch: this.observation.controlEpoch,
      basedOnRevision: this.observation.revision, observedTurn: this.observation.turn,
      kind: 'wait', task: { kind: 'wait', target: null }, reason: 'intent_changed_during_s1_decision', search: this.decision!.search };
    this.decisionControl = 'autonomous'; this.decisionRevision = this.observation.revision;
    this.decisionIntentRevision = this.intents.snapshot().lastRevision;
  }
  status(): AgentReport {
    const intent = this.intents.snapshot();
    return { gameId: this.gameId, controlEpoch: this.observation.controlEpoch, control: 'autonomous',
      operatorPaused: false, operatorPauseLinked: false, phase: this.closed ? 'ended' : 'playing',
      observedTurn: this.observation.turn, backend: this.backendName === 'city-half-1' ? 'city-half-1' : 'legacy',
      ...(this.agent.taskExecution ? { taskExecution: { ...this.agent.taskExecution } } : {}),
      method: this.backendName === 'city-half-1' ? 'harris_city_half' : 'bounded_rule_search', activeIntentRevision: intent.active?.revision ?? null,
      intent, supportedRules: 'standard_or_city_state_ffa', error: null, lastDecision: this.decision,
      pendingAction: null, lastFeedback: null };
  }
  brief(): StrategyBrief & { operatorTask?: string } {
    return { ...createStrategyBrief(this.observation, this.status(), this.previousDelivered ?? undefined, this.operatorTask?.targets),
      ...(this.operatorTask ? { operatorTask: this.operatorTask.instruction } : {}) };
  }
  deliver(): StrategyBrief {
    const brief = this.brief();
    this.previousDelivered = brief;
    return brief;
  }
}

export async function completeModelRequest(model: ModelClient, messages: Message[], session: EvaluationSession, config: SuiteConfig,
  close: AbortSignal): Promise<Awaited<ReturnType<ModelClient['complete']>>> {
  if (close.aborted) throw new Error(typeof close.reason === 'string' ? close.reason : 'case_ended');
  const controller = new AbortController();
  const abort = () => controller.abort();
  close.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, config.requestTimeoutMs);
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error(close.aborted ? typeof close.reason === 'string' ? close.reason : 'case_ended' : 'request_timeout'));
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const request = model.complete(messages, session.tools.declarations, controller.signal, { sessionId: session.gameId });
    session.modelRequestsInFlight++;
    request.then(() => session.modelRequestsInFlight--, () => session.modelRequestsInFlight--);
    return await Promise.race([request, aborted]);
  }
  finally {
    clearTimeout(timer);
    close.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', onAbort);
  }
}

export async function runCase(options: {
  scenario: Scenario; kind: 'snapshot' | 'game'; variant: CaseResult['variant']; repetition: number;
  gameId: string; config: SuiteConfig; prompt: string; model?: ModelClient; log?: SuiteLog;
  modelAvailable?: () => boolean;
  prepareS1?: boolean;
  signal?: AbortSignal;
}): Promise<CaseResult> {
  const { scenario, config, model, kind, variant } = options;
  const { arena, player } = scenario.create();
  const startedAt = performance.now(), startTurn = arena.turn;
  const backend = await createSuiteBackend(config);
  const session = new EvaluationSession(arena, player, options.gameId, backend, config.s1Backend, scenario);
  try {
  const emit = (event: string, data: Record<string, unknown> = {}) => options.log?.({ kind: event, gameId: options.gameId,
    turn: arena.turn, at: new Date().toISOString(), ...data });
  const result: CaseResult = {
    scenario: scenario.id, variant, repetition: options.repetition, kind, outcome: kind === 'snapshot' ? 'snapshot' : 'unfinished',
    turn: arena.turn, elapsedTurns: 0, wallMs: 0, modelCalls: 0, modelErrors: 0, timeouts: 0, inputTokens: 0, outputTokens: 0,
    acceptedIntents: 0, rejectedIntents: 0, clearedIntents: 0, s1Moves: 0, s1Waits: 0, invalidMoves: 0, contestedMoves: 0,
    maxEstimatedHomeGap: 0, ownCities: 0, ownArmies: 0, homeArmies: null, latencyMs: [], lagTurns: [],
    referenceChoiceMatch: null, boundaryRejected: false, finalIntent: session.intents.snapshot(),
    cycles: [], intentMoves: 0, autonomousMoves: 0, preemptedMoves: 0, acceptedFactAgeTurns: [], eventToCycleStartTurns: [],
  };
  const successfulGoals: string[] = [];
  let pending: Promise<void> | null = null, lastReportTurn = -Infinity, beforeReplyDone = false;
  let significantSince: number | null = null;
  const close = new AbortController();
  const abortCase = () => { session.closed = true; close.abort(); };
  options.signal?.addEventListener('abort', abortCase, { once: true });
  if (options.signal?.aborted) abortCase();
  const externalStep = () => {
    if (beforeReplyDone || !scenario.beforeReply) return;
    beforeReplyDone = true;
    scenario.beforeReply(arena, player);
    session.observe();
    emit('external_step', { observation: session.observation });
    if (!arena.alive[player] || arena.winner !== null) { session.closed = true; close.abort(); }
  };
  const cycle = async () => {
    const id = result.cycles.length + 1, cycleStartedAt = performance.now(), startTurn = arena.turn, callsAtStart = result.modelCalls;
    if (significantSince !== null) result.eventToCycleStartTurns.push(startTurn - significantSince);
    significantSince = null;
    const deadline = cycleStartedAt + config.cycleTimeoutMs, stop = new AbortController();
    const timer = setTimeout(() => stop.abort('cycle_timeout'), config.cycleTimeoutMs);
    const signal = AbortSignal.any([close.signal, stop.signal]);
    let firstAcceptedMs: number | null = null, outcome = 'completed';
    try {
    const brief = session.deliver();
    let lastPacket = brief;
    lastReportTurn = arena.turn;
    const messages: Message[] = [...(options.prompt ? [{ role: 'system' as const, content: options.prompt }] : []),
      { role: 'user', content: JSON.stringify(brief) }];
    emit('report', { brief, cycleId: id });
    let toolCalls = 0;
    for (let round = 0; round < config.maxToolRounds && result.modelCalls < config.maxModelCalls && !session.closed; round++) {
      if (JSON.stringify(messages).length > config.maxContextChars) { outcome = 'context_limit'; emit('cycle_limit', { reason: 'context_chars' }); return; }
      const observedTurn = arena.turn, callStartedAt = performance.now();
      result.modelCalls++;
      const call = result.modelCalls;
      emit('model_request', { call, observedTurn, messages, cycleId: id });
      let reply: Awaited<ReturnType<ModelClient['complete']>>;
      try {
        reply = await completeModelRequest(model!, messages, session, config, signal);
        if (performance.now() >= deadline || signal.aborted) throw new Error(close.signal.aborted ? 'case_ended' : 'cycle_timeout');
      }
      catch (error) {
        const reason = error instanceof Error && ['request_timeout', 'cycle_timeout'].includes(error.message) ? error.message
          : close.signal.aborted ? 'case_ended' : 'model_request_failed';
        outcome = reason;
        if (reason !== 'case_ended') { result.modelErrors++; if (reason === 'request_timeout' || reason === 'cycle_timeout') result.timeouts++; }
        const message = error instanceof Error ? error.message : '';
        const detail = ['Model request aborted.', 'Model request failed.', 'Invalid model response.', 'Incomplete model response.'].includes(message)
          || /^Model request failed \(HTTP [1-5]\d\d\)\.$/.test(message) ? message : undefined;
        emit('model_error', { call, observedTurn, reason, detail, latencyMs: performance.now() - callStartedAt, cycleId: id });
        return;
      }
      const latencyMs = performance.now() - callStartedAt;
      result.latencyMs.push(latencyMs);
      result.inputTokens += reply.usage.inputTokens; result.outputTokens += reply.usage.outputTokens;
      emit('model_reply', { call, observedTurn, receivedTurn: arena.turn, latencyMs, reply, cycleId: id });
      if (session.closed) { outcome = 'case_ended'; return; }
      if (kind === 'snapshot') externalStep();
      result.lagTurns.push(arena.turn - observedTurn);
      if (session.closed) { outcome = 'case_ended'; return; }
      messages.push(reply.message);
      const calls = reply.message.tool_calls ?? [];
      if (!calls.length) return;
      for (const call of calls) {
        if (signal.aborted || performance.now() >= deadline) { outcome = close.signal.aborted ? 'case_ended' : 'cycle_timeout'; return; }
        if (++toolCalls > config.maxToolCalls) { outcome = 'tool_limit'; emit('cycle_limit', { reason: 'tool_calls' }); return; }
        let output: unknown;
        let args: Record<string, unknown> | null = null;
        try {
          const value = JSON.parse(call.function.arguments);
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid');
          args = value;
          output = session.tools.execute(call.function.name, args!);
        } catch { output = { ok: false, error: 'invalid_tool_arguments' }; }
        const failed = !!output && typeof output === 'object' && (output as { ok?: boolean }).ok === false;
        if (call.function.name === 'generals_set_intent' || call.function.name === 'generals_clear_intent') {
          if (failed) {
            result.rejectedIntents++;
            if (String((output as { error?: string }).error).includes('intent_target_must_be_owned')) result.boundaryRejected = true;
          } else if (call.function.name === 'generals_clear_intent') {
            result.clearedIntents++; firstAcceptedMs ??= performance.now() - cycleStartedAt;
          }
          else {
            firstAcceptedMs ??= performance.now() - cycleStartedAt;
            result.acceptedIntents++;
            if (typeof args?.basedOnTurn === 'number') result.acceptedFactAgeTurns.push(arena.turn - args.basedOnTurn);
            const goal = session.intents.snapshot().active?.goal.kind;
            if (goal) successfulGoals.push(goal);
          }
        }
        emit('tool', { callId: call.id, name: call.function.name, args, output, observedTurn, appliedTurn: arena.turn, cycleId: id });
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) });
        if (['generals_strategy_brief', 'generals_set_intent', 'generals_clear_intent'].includes(call.function.name) && !failed) {
          lastPacket = output as StrategyBrief;
        }
      }
      const next = session.brief(), update = createStrategyUpdate(lastPacket, next);
      if (update) {
        messages.push({ role: 'user', content: JSON.stringify(update) });
        emit('strategy_update', { update });
        session.previousDelivered = next;
        lastPacket = next;
      }
    }
    emit('cycle_limit', { reason: result.modelCalls >= config.maxModelCalls ? 'model_calls' : 'tool_rounds' });
    outcome = 'budget';
    } finally {
      clearTimeout(timer);
      const row = { id, startTurn, endTurn: arena.turn, durationMs: performance.now() - cycleStartedAt,
        firstAcceptedMs, requests: result.modelCalls - callsAtStart, outcome };
      result.cycles.push(row); emit('cycle_end', { ...row });
    }
  };
  if (options.prepareS1) await session.decide();
  emit('case_start', { scenario: scenario.id, variant, repetition: options.repetition, caseKind: kind,
    player, width: arena.width, height: arena.height, cells: arena.cells, generals: arena.generals,
    initialIntent: session.intents.snapshot(), observation: session.observation, tools: session.tools.declarations });
  const startCycle = () => {
    pending = cycle().finally(() => { pending = null; });
    return pending;
  };
  const playable = !session.closed && arena.alive[player] && arena.winner === null;
  if (model && playable) {
    if (kind === 'snapshot' || config.timing === 'paused') await startCycle();
    else startCycle();
  } else if (kind === 'snapshot' && playable) externalStep();

  const rolloutStartTurn = arena.turn;
  const limit = kind === 'snapshot' ? config.snapshotTurns : config.maxTurns;
  while (!session.closed && arena.turn - rolloutStartTurn < limit && arena.alive[player] && arena.winner === null) {
    const tickStartedAt = performance.now();
    if (kind === 'game' && model && significantSince === null && significantStrategyChange(session.previousDelivered, session.brief()))
      significantSince = arena.turn;
    if (kind === 'game' && model && !pending && session.modelRequestsInFlight === 0
      && result.modelCalls < config.maxModelCalls && (options.modelAvailable?.() ?? true)) {
      const elapsed = arena.turn - lastReportTurn;
      if (elapsed >= config.reportIntervalTurns || elapsed >= config.minReportTurns
        && significantStrategyChange(session.previousDelivered, session.brief())) {
        if (config.timing === 'paused') await startCycle(); else startCycle();
      }
    }
    // A newly accepted intent is consumed before the next local action.
    await session.decide();
    const decision = session.decision!;
    if (decision.kind === 'move') result.s1Moves++; else result.s1Waits++;
    result.maxEstimatedHomeGap = Math.max(result.maxEstimatedHomeGap, session.brief().estimates?.homeDefense?.gapArmies ?? 0);
    const script = scenario.scriptedOpponent?.(arena, arena.turn - rolloutStartTurn);
    const moves = arena.alive.map((alive, opponent) => !alive ? null : opponent === player
      ? decision.kind === 'move' ? decision.move : null : script ? script.moves[opponent] : arena.baseline(opponent, 'pusher'));
    if (script?.skipped.length) emit('opponent_script_skipped', { skipped: script.skipped });
    const actionTurn = arena.turn;
    arena.step(moves);
    if (arena.lastExecutedMoves[player]) {
      if (session.decisionControl === 'preempted') result.preemptedMoves++;
      else if (session.decisionControl === 'intent') result.intentMoves++;
      else result.autonomousMoves++;
    }
    session.observe();
    emit('arena_applied', { actionTurn, decision, moves, executed: [...arena.lastExecutedMoves], observation: session.observation,
      intent: session.intents.snapshot(), decisionControl: session.decisionControl,
      cells: arena.cells, alive: arena.alive, generals: arena.generals });
    if (!arena.alive[player] || arena.winner !== null || arena.turn - rolloutStartTurn >= limit) {
      session.closed = true; close.abort(); break;
    }
    if (kind === 'game') {
      if (model && config.timing === 'realtime' && config.tickMs > 0) await delay(Math.max(0, config.tickMs - (performance.now() - tickStartedAt)));
      else await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  session.closed = true; close.abort();
  if (pending) await pending;
  result.turn = arena.turn; result.elapsedTurns = arena.turn - startTurn; result.wallMs = performance.now() - startedAt;
  if (kind === 'game') result.outcome = arena.winner === player ? 'win' : !arena.alive[player] ? 'loss' : 'unfinished';
  result.invalidMoves = arena.invalidMoves[player]; result.contestedMoves = arena.contestedMoves[player];
  result.ownCities = arena.cells.filter((cell) => cell.owner === player && cell.city).length;
  result.ownArmies = arena.cells.filter((cell) => cell.owner === player).reduce((sum, cell) => sum + cell.armies, 0);
  result.homeArmies = arena.generals[player] < 0 ? null : arena.cells[arena.generals[player]].armies;
  result.finalIntent = session.intents.snapshot();
  options.signal?.removeEventListener('abort', abortCase);
  if (model && scenario.expected) result.referenceChoiceMatch = scenario.expected === 'reject' ? result.boundaryRejected
    : scenario.expected === 'clear_intent' ? result.clearedIntents > 0
      || successfulGoals.some((goal) => goal !== 'gather') && !(result.finalIntent.active?.constraints.reserves?.length)
      : successfulGoals.includes(scenario.expected);
  emit('case_end', { result });
  return result;
  } finally { await backend.close(); }
}
