/** Shared descriptions for the World and standalone S2 tools. */
export const STRATEGY_TOOL_DESCRIPTIONS = {
  strategyBrief: 'Read current strategic facts, complete active goal, constraints and preferences, revision anchors, dated execution and target tiles with four-neighbor facts. The initial strategy report contains the same fields; query only for missing or newer facts. Fog history and S1 estimates are dated separately. S1 continues acting during replies.',
  agentStatus: 'Read detailed S1 control, the complete intent ledger, decision, pending action and feedback. Query when the strategic report lacks required execution detail or newer state is needed; reading status is not a prerequisite for replacing an intent.',
  setIntent: 'Give autonomous S1 a complete replacement goal and hard constraints. Use observed gameId/controlEpoch, increase revision beyond intent.lastRevision, and set basedOnTurn to the facts actually used. expiresTurn is exclusive. constraints is required, including {} when empty. Rejections preserve the active intent. Acceptance registers the intent for subsequent decisions, not completed movement. Read the receipt; continue only to correct an error or check necessary new facts.',
} as const;

export function strategyToolDescriptions(taskOnly: boolean): Record<keyof typeof STRATEGY_TOOL_DESCRIPTIONS, string> {
  if (!taskOnly) return STRATEGY_TOOL_DESCRIPTIONS;
  return {
    ...STRATEGY_TOOL_DESCRIPTIONS,
    strategyBrief: STRATEGY_TOOL_DESCRIPTIONS.strategyBrief.replace('S1 continues acting during replies.',
      'S1 executes valid tasks during replies; without an unfinished task it waits.'),
    setIntent: STRATEGY_TOOL_DESCRIPTIONS.setIntent + ' This backend rejects auto. Blocked or completed tasks do not fall back to autonomous play. Emergency general defense and one-step general capture may preempt an unfinished task within its hard constraints.',
  };
}
