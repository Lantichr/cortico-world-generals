export interface GeneralsRoomGuide {
  playerSiteUrl: string;
  roomUrlTemplate: string;
  suggestedRoomName: string;
  suggestedRoomUrl: string;
}

export type GeneralsBackendCheck = 'not-required' | 'unchecked' | 'checking' | 'ready' | 'failed';

/** Current connection, admission and task facts exposed by the room panel. */
export interface GeneralsOnboardingState {
  phase: string;
  phaseLabel: string;
  connection: string;
  account: string;
  execution: string;
  nextStep: string;
  error: string | null;
  room: string | null;
  roomUrl: string | null;
  viewerUrl: string | null;
  roomPlaceholder: string;
  roomGuide: GeneralsRoomGuide | null;
  canSetUsername: boolean;
  canSaveAccount?: boolean;
  canUseLegacy?: boolean;
  modelName?: string | null;
  backendCheck: GeneralsBackendCheck;
  canJoin: boolean;
  canVote: boolean;
}
