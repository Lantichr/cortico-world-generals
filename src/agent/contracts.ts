/** Observations, autonomous decisions and strategic preferences have separate authority. */
export interface AgentTile {
  index: number;
  x: number;
  y: number;
  terrain: number;
  visible: boolean;
  owner: number | null;
  armies: number | null;
  general: boolean | null;
  city: boolean | null;
  tunnelLimit: number | null;
}

export interface AgentHistory extends AgentTile { lastSeenTurn: number }

/** Inactive players cannot issue moves; their remaining garrisons can still be captured. */
export interface AgentPlayerLifecycle {
  player: number;
  status: 'active' | 'inactive' | 'eliminated';
  basis: 'score' | 'captured' | 'neutralized' | 'unknown';
  observedTurn: number;
  generalIndex: number | null;
}

export interface AgentObservation {
  teams?: number[];
  gameId: string;
  revision: number;
  controlEpoch: number;
  playerIndex: number;
  turn: number;
  width: number;
  height: number;
  tiles: AgentTile[];
  history: Array<AgentHistory | null>;
  generals: number[];
  cities?: number[];
  /** Static room metadata used by the city-half bridge. Current tile facts remain in `tiles`. */
  swamps?: number[];
  deserts?: number[];
  modifiers?: number[];
  scores: unknown[];
  playerLifecycle?: AgentPlayerLifecycle[];
}

export interface AgentOptions {
  decisionBudgetMs: number;
  maxSearchNodes: number;
}

export type AgentTaskKind = 'auto' | 'defend' | 'intercept' | 'capture_general' | 'capture_city' | 'gather' | 'expand' | 'scout' | 'wait';

/** Backend-reported execution state, dated by the enclosing decision's observedTurn. */
export interface BlockedAutonomyCounts {
  opportunities: number;
  attempts: number;
}

export interface AgentExecution {
  mode: string;
  phase: string;
  mainTile: number | null;
  allocatedTiles: number;
}

interface DecisionBase {
  execution?: AgentExecution;
  focus?: { player: number | null; reason: string };
  gameId: string;
  controlEpoch: number;
  basedOnRevision: number;
  observedTurn: number;
  task: { kind: AgentTaskKind; target: number | null };
  reason: string;
  search: { nodes: number; elapsedMs: number; fallback: boolean };
  prediction?: { sentArmies: number; remainingArmies: number };
}

export type AgentDecision = DecisionBase & (
  | { kind: 'move'; move: { from: number; to: number; half: boolean };
    /** Selected routes at observedTurn; only move is submitted, and later steps are reconsidered. */
    plan?: { routes: Array<{ path: number[]; half: boolean }>; nextStepOnly: boolean } }
  | { kind: 'wait'; move?: never }
);

export type StrategyGoal =
  | { kind: 'auto' | 'expand' }
  | { kind: 'capture_city' | 'gather' | 'defend' | 'scout'; target: { x: number; y: number } }
  | { kind: 'attack_general'; player: number };

/** Revisions increase within one game and control epoch; expiresTurn is an exclusive upper bound. */
export interface StrategyIntent {
  gameId: string;
  controlEpoch: number;
  revision: number;
  basedOnTurn: number;
  expiresTurn: number;
  goal: StrategyGoal;
  constraints: {
    reserves?: Array<{ tile: { x: number; y: number }; armies: number }>;
    avoidTiles?: Array<{ x: number; y: number }>;
  };
  preferences?: { emphasis: 'balanced' | 'economy' | 'pressure' | 'information'; risk: 'low' | 'normal' | 'high' };
  rationale?: string;
}

export type StrategyIntentStatus = 'autonomous' | 'following' | 'preempted' | 'blocked' | 'completed'
  | 'expired' | 'cancelled' | 'invalidated' | 'stopped';

export interface StrategyIntentState {
  active: StrategyIntent | null;
  status: StrategyIntentStatus;
  reason: string | null;
  lastRevision: number;
  lastRejection: { revision: number | null; reason: string; atTurn: number | null } | null;
}

export interface AgentAction {
  actionId: string;
  gameId: string;
  controlEpoch: number;
  observedTurn: number;
  attackIndex: number;
  from: number;
  to: number;
  half: boolean;
}

export interface AgentFeedback {
  action: AgentAction;
  observedTurn: number;
  outcome: 'server_processed' | 'map_changed' | 'unconfirmed_timeout' | 'cancel_requested';
}

/** Rule scope reported to the operator; city-half labels describe the confirmed narrow gate. */
export type AgentSupportedRules = 'standard_or_city_state_1v1' | 'standard_or_city_state_ffa' | 'standard_or_city_state_team'
  | 'city_half_standard' | 'city_half_city_state' | 'city_half_leapfrog'
  | 'city_half_defection' | 'city_half_special_terrain';

/** A status report separates policy predictions from observed processing and map changes. */
export interface AgentReport {
  gameId: string | null;
  controlEpoch: number;
  control: 'manual' | 'autonomous';
  operatorPaused: boolean;
  /** Whether the host has supplied an operator-pause notification in this mount. */
  operatorPauseLinked: boolean;
  phase: string;
  observedTurn: number | null;
  backend?: 'legacy' | 'city-half-1';
  autonomousWithoutTask?: boolean;
  autonomousWhenBlocked?: boolean;
  blockedAutonomyPercent?: number;
  blockedAutonomy?: BlockedAutonomyCounts & { sent: number; controlEpoch: number };
  taskExecution?: { allowTaskReinforcement: boolean; persistTaskTransport: boolean };
  method: 'bounded_rule_search' | 'harris_city_half';
  activeIntentRevision: number | null;
  intent: StrategyIntentState;
  supportedRules: AgentSupportedRules;
  error: string | null;
  lastDecision: AgentDecision | null;
  pendingAction: AgentAction | null;
  lastFeedback: AgentFeedback | null;
}
