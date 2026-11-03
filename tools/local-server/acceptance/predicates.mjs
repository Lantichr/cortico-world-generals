/** Enumerated success predicates; no scenario text is evaluated. */
import { conditionKey } from './definitions.mjs';

function node(state, index) {
  return { index, owner: state.terrain[index], armies: state.armies[index] };
}
function detail(state, condition) {
  switch (condition.kind) {
    case 'tile-owner':
      return node(state, condition.index);
    case 'tile-armies-at-least':
      return node(state, condition.index);
    case 'general-alive':
    case 'general-eliminated':
      return { seat: condition.seat, general: state.generals[condition.seat] ?? -1, alive: !!state.alive[condition.seat] };
    case 'illegal-actions-zero':
      return { seat: condition.seat, illegal: state.illegalActions, firstIllegalTurn: state.firstIllegalTurn };
    case 'reversal-with-progress':
      return { reversals: state.reversals, wastedReversals: state.wastedReversals, maxReversals: condition.maxReversals,
        progress: state.progress, lastReversalProgress: state.lastReversalProgress };
  }
}
function passes(state, condition) {
  switch (condition.kind) {
    case 'tile-owner':
      return state.terrain[condition.index] === condition.owner;
    case 'tile-armies-at-least':
      return state.armies[condition.index] >= condition.min;
    case 'general-alive':
      return (state.generals[condition.seat] ?? -1) >= 0 && !!state.alive[condition.seat];
    case 'general-eliminated':
      return (state.generals[condition.seat] ?? -1) < 0 || state.alive[condition.seat] === false;
    case 'illegal-actions-zero':
      return state.illegalActions === 0;
    case 'reversal-with-progress':
      return state.wastedReversals <= condition.maxReversals;
  }
  return false;
}

/** Returns one record per condition for the current settled state. */
export function evaluateConditions(conditions, state) {
  return conditions.map((condition) => ({
    key: conditionKey(condition), kind: condition.kind, pass: passes(state, condition), detail: detail(state, condition),
  }));
}
