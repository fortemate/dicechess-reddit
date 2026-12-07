export const BOT_REPLAY_SLIDE_MS = 300;
export const BOT_REPLAY_GAP_MS = 100;

export function botReplayDurationMs(stepCount: number): number {
  if (stepCount <= 0) return 0;
  return stepCount * BOT_REPLAY_SLIDE_MS + (stepCount - 1) * BOT_REPLAY_GAP_MS;
}
