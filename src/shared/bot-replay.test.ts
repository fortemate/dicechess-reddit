import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { botReplayDeadlineMs, botReplayDurationMs } from './bot-replay.ts';

describe('opponent replay deadline', () => {
  const replayMs = botReplayDurationMs(3);
  const clockDelayMs = replayMs + 3_000;

  it('leaves time for the full replay when the request was mostly server work', () => {
    const sentAt = 100;
    const receivedAt = 4_200;
    const deadline = botReplayDeadlineMs(
      clockDelayMs,
      sentAt,
      receivedAt,
      4_000,
    );

    assert.equal(deadline - receivedAt, clockDelayMs - 100);
    assert.ok(deadline - receivedAt >= replayMs);
  });

  it('does not allow a full replay to consume player time after late delivery', () => {
    const sentAt = 100;
    const receivedAt = 4_200;
    const deadline = botReplayDeadlineMs(clockDelayMs, sentAt, receivedAt, 100);

    assert.equal(deadline - receivedAt, clockDelayMs - 4_000);
    assert.ok(deadline - receivedAt < replayMs);
    assert.equal(
      botReplayDeadlineMs(clockDelayMs, sentAt, receivedAt),
      sentAt + clockDelayMs,
    );
  });
});
