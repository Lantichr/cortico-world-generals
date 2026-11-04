/** Player ownership is independent of team membership. Missing/unassigned teams never ally different players. */
export function sameTeam(teams: readonly unknown[] | undefined, a: number, b: number): boolean {
  if (a < 0 || b < 0) return false;
  if (a === b) return true;
  const team = teams?.[a];
  return Number.isSafeInteger(team) && (team as number) >= 0 && team === teams?.[b];
}

export function hasAllies(teams: readonly unknown[] | undefined): boolean {
  return !!teams?.some((team, player) => Number.isSafeInteger(team) && (team as number) >= 0
    && teams.findIndex((value) => value === team) !== player);
}

/** Room input uses one nonnegative numeric team per seat and at least two opposing teams. */
export function normalizeTeams(input: unknown, players: number): number[] {
  if (input === undefined || input === null) return Array.from({ length: players }, (_, i) => i);
  if (!Array.isArray(input) || input.length !== players || input.some((team) => !Number.isSafeInteger(team) || team < 0 || team > 31))
    throw new Error('teams must contain one integer from 0 to 31 per seat');
  if (new Set(input).size < 2) throw new Error('at least two opposing teams are required');
  return [...input];
}

export function matchKind(players: number, teams?: readonly unknown[]): 'duel' | 'ffa' | 'team' {
  return hasAllies(teams) ? 'team' : players === 2 ? 'duel' : 'ffa';
}
