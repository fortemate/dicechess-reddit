export const BOT_REPLAY_ROLL_MS = 420;
export const BOT_REPLAY_SLIDE_MS = 300;
export const BOT_REPLAY_GAP_MS = 100;

export function botReplayDurationMs(stepCount: number): number {
  return (
    BOT_REPLAY_ROLL_MS +
    stepCount * BOT_REPLAY_SLIDE_MS +
    Math.max(0, stepCount - 1) * BOT_REPLAY_GAP_MS
  );
}
