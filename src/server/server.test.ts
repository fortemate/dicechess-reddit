import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  type Context,
  redis,
  reddit,
  runWithContext,
  settings,
} from '@devvit/web/server';
import { DiceChess } from '@fortemate/dicechess-engine';
import {
  Endpoint,
  type BeginTurnClockRsp,
  type ErrorRsp,
  type GetDailyStateRsp,
  type LeaderboardsBundle,
  type PauseRunRsp,
  type ResignRunRsp,
  type ShareCommentRsp,
  type StartRunRsp,
  type SubmitTurnRsp,
} from '../shared/api.ts';
import { botReplayDurationMs } from '../shared/bot-replay.ts';
import {
  getStageOpponent,
  STANDARD_START_FEN,
  utcDayKey,
} from '../shared/daily.ts';
import { pickCharacterLine } from '../shared/dialogue.ts';
import { chooseBotTurn } from '../shared/engine.ts';
import { dbSaveRun, type StoredRunState } from './db.ts';
import { selectOpponentBot } from './opponent.ts';
import { installRedisMock, type RedisMockController } from './redis-mock.ts';
import { createAppHandler } from './server.ts';

let server: Server;
let serverURL: string;
let mockNowMs = Date.parse('2026-11-21T12:00:00.000Z');
let mockUser: { userId?: string; username?: string } = {
  userId: 't2_alice',
  username: 'alice_chess',
};
const postedComments: Array<{ id: string; text: string }> = [];
let redisMock: RedisMockController;
const originalSubmitComment = reddit.submitComment.bind(reddit);

async function postJson<T>(
  endpoint: string,
  body: unknown,
): Promise<{
  status: number;
  data: T;
}> {
  const rsp = await fetch(`${serverURL}/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await rsp.json()) as T;
  return { status: rsp.status, data };
}

describe('Devvit Web server endpoints & full gauntlet lifecycle', () => {
  before(async () => {
    redisMock = installRedisMock({ yieldOnGet: true });

    reddit.submitComment = ((opts: { id: string; text: string }) => {
      postedComments.push({ id: opts.id, text: opts.text });
      return Promise.resolve({} as never);
    }) as typeof reddit.submitComment;

    const handler = createAppHandler({
      now: () => mockNowMs,
      random: () => 0.1,
    });

    server = createServer(async (req, rsp) => {
      await runWithContext(
        {
          appName: 'dicechess-daily',
          postId: 't3_daily1',
          userId: mockUser.userId,
          username: mockUser.username,
        } as unknown as Context,
        () => handler(req, rsp),
      );
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const info = server.address() as AddressInfo;
    serverURL = `http://127.0.0.1:${info.port}`;
  });

  after(async () => {
    redisMock.restore();
    reddit.submitComment = originalSubmitComment;
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    redisMock.clear();
    postedComments.length = 0;
    mockNowMs = Date.parse('2026-11-21T12:00:00.000Z');
    mockUser = { userId: 't2_alice', username: 'alice_chess' };
  });

  it('returns daily state with P+2 opening roll, Ashby boss, 3+2 clock, and hunt count without exposing playerKey', async () => {
    const today = utcDayKey(mockNowMs);
    await redis.hSet(`hunt:${today}:members`, {
      u1: '1',
      u2: '1',
      u3: '1',
      u4: '1',
    });

    const rsp = await fetch(`${serverURL}/${Endpoint.GetDailyState}`);
    assert.equal(rsp.status, 200);
    assert.equal(rsp.headers.get('Content-Type'), 'application/json');

    const body = (await rsp.json()) as GetDailyStateRsp;
    assert.equal(body.dayKey, today);
    assert.equal(body.serverNowMs, mockNowMs);
    assert.ok(body.openingRoll.includes('P'));
    assert.equal(body.dailyBoss.id, 'ashby');
    assert.equal(body.initialClockMs, 180_000);
    assert.equal(body.incrementMs, 2_000);
    assert.equal(body.communityHuntCount, 4);
    assert.equal(body.playerUsername, 'alice_chess');
    assert.equal(body.isGuest, false);
  });

  it('awards First Try on attempt 1, prevents duplicate concurrent starts, and drops First Try on attempt 2', async () => {
    const [concurrent1, concurrent2] = await Promise.all([
      postJson<StartRunRsp>(Endpoint.StartRun, {}),
      postJson<StartRunRsp>(Endpoint.StartRun, {}),
    ]);
    assert.equal(concurrent1.status, 200);
    assert.equal(concurrent2.status, 200);
    assert.equal(concurrent1.data.run.runId, concurrent2.data.run.runId);
    assert.equal(concurrent1.data.run.firstTry, true);
    assert.equal(concurrent1.data.run.attemptNumber, 1);
    assert.equal(concurrent1.data.run.status, 'in_game');
    assert.equal(
      'playerKey' in
        (concurrent1.data.run as unknown as Record<string, unknown>),
      false,
    );
    assert.notEqual(concurrent1.data.resumed, concurrent2.data.resumed);

    // Resigning finishes attempt 1 and records a Stage 1 epitaph.
    const resign = await postJson<ResignRunRsp>(Endpoint.ResignRun, {
      runId: concurrent1.data.run.runId,
    });
    assert.equal(resign.status, 200);
    assert.equal(resign.data.run.status, 'finished');
    assert.ok(resign.data.run.shareCardText);

    // Attempt 2 starts cleanly without the First Try badge.
    const start2 = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    assert.equal(start2.status, 200);
    assert.equal(start2.data.resumed, false);
    assert.equal(start2.data.run.attemptNumber, 2);
    assert.equal(start2.data.run.firstTry, false);

    const daily = (await (
      await fetch(`${serverURL}/${Endpoint.GetDailyState}`)
    ).json()) as GetDailyStateRsp;
    assert.equal(daily.stageEpitaphs[0]?.losses, 1);
    assert.equal(daily.stageEpitaphs[0]?.lastFallenUser, 'alice_chess');
  });

  it('validates turns, rejects partial turns & stale gameInstanceId, increments clock by +2s, detects timeout, and blocks pausing mid-game', async () => {
    const start = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    const game = start.data.run.activeGame!;
    assert.equal(game.plyNumber, 1);

    // Pausing during an active game is forbidden.
    const midPause = await postJson<ErrorRsp>(Endpoint.PauseRun, {
      runId: start.data.run.runId,
    });
    assert.equal(midPause.status, 400);

    // Partial turn submission (only 1 micro-move when 3 legal dice exist) must be rejected.
    const partialTurn = await postJson<ErrorRsp>(Endpoint.SubmitTurn, {
      runId: start.data.run.runId,
      gameInstanceId: game.gameInstanceId,
      plyNumber: 1,
      moves: ['e2e3'],
    });
    assert.equal(partialTurn.status, 400);

    // Stale gameInstanceId must be rejected with 409.
    const staleInstance = await postJson<ErrorRsp>(Endpoint.SubmitTurn, {
      runId: start.data.run.runId,
      gameInstanceId: 'wrong-instance-id',
      plyNumber: 1,
      moves: ['e2e3'],
    });
    assert.equal(staleInstance.status, 409);

    // Play a valid turn using the engine's legal moves after 5 seconds of thinking.
    mockNowMs += 5_000;
    const legalTurn = chooseBotTurn(
      STANDARD_START_FEN,
      game.currentRoll,
      'greedy',
    );
    const turnRsp = await postJson<SubmitTurnRsp>(Endpoint.SubmitTurn, {
      runId: start.data.run.runId,
      gameInstanceId: game.gameInstanceId,
      plyNumber: 1,
      moves: legalTurn,
    });
    assert.equal(turnRsp.status, 200);
    assert.equal(turnRsp.data.run.activeGame?.plyNumber, 3);
    assert.equal(
      turnRsp.data.run.activeGame?.playerRemainingMs,
      180_000 - 5_000 + 2_000,
    );

    // Advance clock past remaining time -> server declares timeout loss.
    mockNowMs += 200_000;
    const timeoutRsp = await postJson<SubmitTurnRsp>(Endpoint.SubmitTurn, {
      runId: start.data.run.runId,
      gameInstanceId: turnRsp.data.run.activeGame!.gameInstanceId,
      plyNumber: 3,
      moves: [],
    });
    assert.equal(timeoutRsp.status, 200);
    assert.equal(timeoutRsp.data.stageOutcome, 'loss');
    assert.equal(timeoutRsp.data.outcomeReason, 'timeout');
    assert.equal(timeoutRsp.data.run.status, 'finished');
    assert.equal(
      timeoutRsp.data.botLine,
      pickCharacterLine(game.opponent.boss.id, 'win', undefined, () => 0.1)
        .text,
    );
  });

  it('starts the player clock after the bot replay acknowledgement and keeps that start across duplicates', async () => {
    const start = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    assert.equal(start.status, 200);
    assert.ok((start.data.serverProcessingMs ?? -1) >= 0);
    const { run } = start.data;
    // Let Rolly choose any legal reply without a random king capture ending the clock test.
    const openingRoll = ['P', 'P', 'P'] as const;
    const game = {
      ...run.activeGame!,
      baseFen: '4k3/pp4pp/8/8/8/8/PP4PP/4K3 w - - 0 1',
      currentRoll: openingRoll,
    };
    assert.equal(game.turnStartedAtMs, mockNowMs);
    await dbSaveRun({
      ...run,
      playerKey: 'user:t2_alice',
      openingRoll,
      activeGame: game,
    });

    const turn = await postJson<SubmitTurnRsp>(Endpoint.SubmitTurn, {
      runId: run.runId,
      gameInstanceId: game.gameInstanceId,
      plyNumber: game.plyNumber,
      moves: chooseBotTurn(game.baseFen, game.currentRoll, 'greedy'),
    });
    assert.equal(turn.status, 200);
    assert.ok((turn.data.serverProcessingMs ?? -1) >= 0);
    const next = turn.data.run.activeGame!;
    const replayMs = botReplayDurationMs(turn.data.lastBotMoves.length);
    assert.ok(replayMs > 0);
    assert.ok(next.turnStartedAtMs > mockNowMs + replayMs);

    const ready = {
      runId: run.runId,
      gameInstanceId: next.gameInstanceId,
      plyNumber: next.plyNumber,
    };
    const stale = await postJson<ErrorRsp>(Endpoint.BeginTurnClock, {
      ...ready,
      plyNumber: game.plyNumber,
    });
    assert.equal(stale.status, 409);

    mockNowMs += replayMs + 50;
    const clockStart = mockNowMs;
    const starts = await Promise.all(
      [ready, ready].map((request) =>
        postJson<BeginTurnClockRsp>(Endpoint.BeginTurnClock, request),
      ),
    );
    for (const ack of starts) {
      assert.equal(ack.status, 200);
      assert.equal(ack.data.turnStartedAtMs, clockStart);
      assert.equal(ack.data.revision, turn.data.run.revision + 1);
    }

    mockNowMs += 500;
    const repeated = await postJson<BeginTurnClockRsp>(
      Endpoint.BeginTurnClock,
      ready,
    );
    assert.equal(repeated.status, 200);
    assert.equal(repeated.data.turnStartedAtMs, clockStart);

    const response = await postJson<SubmitTurnRsp>(Endpoint.SubmitTurn, {
      ...ready,
      moves: chooseBotTurn(next.baseFen, next.currentRoll, 'greedy'),
    });
    assert.equal(response.status, 200);
    assert.equal(
      response.data.run.activeGame?.playerRemainingMs,
      next.playerRemainingMs - 500 + 2_000,
    );
  });

  it('bounds the opening replay allowance when the player leaves or the acknowledgement is late', async () => {
    const initial = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    const { run } = initial.data;
    await dbSaveRun({
      ...run,
      playerKey: 'user:t2_alice',
      currentStage: 2,
      status: 'paused_between_games',
      activeGame: null,
    });
    const start = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    assert.equal(start.status, 200);
    const game = start.data.run.activeGame!;
    assert.equal(game.plyNumber, 2);
    assert.ok(game.lastBotMoves.length > 0);
    assert.equal(
      game.turnStartedAtMs,
      mockNowMs + botReplayDurationMs(game.lastBotMoves.length) + 3_000,
    );

    mockNowMs = game.turnStartedAtMs + game.playerRemainingMs - 1;
    const ready = await postJson<BeginTurnClockRsp>(Endpoint.BeginTurnClock, {
      runId: run.runId,
      gameInstanceId: game.gameInstanceId,
      plyNumber: game.plyNumber,
    });
    assert.equal(ready.status, 200);
    assert.equal(ready.data.turnStartedAtMs, game.turnStartedAtMs);
    assert.equal(ready.data.revision, start.data.run.revision);
    const resumed = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    assert.equal(resumed.data.run.status, 'in_game');

    mockNowMs += 1;
    const expired = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    assert.equal(expired.data.run.status, 'finished');
    assert.equal(expired.data.run.activeGame, null);
  });

  it('gives the bot roll time to display when the bot must pass', async () => {
    const start = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    const { run } = start.data;
    const openingRoll = ['P', 'P', 'P'] as const;
    const game = {
      ...run.activeGame!,
      baseFen: '4k3/8/8/8/8/8/PPPP4/4K3 w - - 0 1',
      currentRoll: openingRoll,
    };
    await dbSaveRun({
      ...run,
      playerKey: 'user:t2_alice',
      openingRoll,
      activeGame: game,
    });

    const turn = await postJson<SubmitTurnRsp>(Endpoint.SubmitTurn, {
      runId: run.runId,
      gameInstanceId: game.gameInstanceId,
      plyNumber: game.plyNumber,
      moves: chooseBotTurn(game.baseFen, game.currentRoll, 'greedy'),
    });
    assert.equal(turn.status, 200);
    assert.deepEqual(turn.data.botReplay?.roll, openingRoll);
    assert.deepEqual(turn.data.lastBotMoves, []);
    const next = turn.data.run.activeGame!;
    const replayMs = botReplayDurationMs(0);
    assert.ok(replayMs > 0);
    assert.ok(next.turnStartedAtMs > mockNowMs + replayMs);

    mockNowMs += replayMs;
    const ack = await postJson<BeginTurnClockRsp>(Endpoint.BeginTurnClock, {
      runId: run.runId,
      gameInstanceId: next.gameInstanceId,
      plyNumber: next.plyNumber,
    });
    assert.equal(ack.status, 200);
    assert.equal(ack.data.turnStartedAtMs, mockNowMs);
  });

  it('uses the private book only for the Stage 6 opening and selects Tactician for other Ashby turns', async (t) => {
    const start = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    const openingRoll = ['P', 'P', 'P'] as const;
    const openingMoves = ['a2a3', 'b2b3', 'c2c3'];
    const packedBook = deflateRawSync(
      `PPP\t${openingMoves.join(',')}`,
    ).toString('base64');
    const profile = JSON.stringify({
      candidateLimit: 1,
      kingThreatCp: 0,
      kingDangerCp: 0,
      hangingWeight: 0,
    });
    const readSettings = t.mock.method(settings, 'getAll', async () => ({
      ashbyOpeningBook: packedBook,
      ashbyTacticianProfile: profile,
    }));
    const getBestMove = t.mock.method(DiceChess, 'getBestMove');
    const paused: StoredRunState = {
      ...start.data.run,
      playerKey: 'user:t2_alice',
      currentStage: 6,
      openingRoll,
      wins: 5,
      activeGame: null,
      status: 'paused_between_games',
    };
    await dbSaveRun(paused);

    const opened = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    const active = opened.data.run.activeGame!;
    assert.equal(opened.status, 200);
    assert.deepEqual([...active.lastBotMoves].sort(), openingMoves);
    assert.equal(active.plyNumber, 2);
    assert.equal(readSettings.mock.callCount(), 1);
    assert.equal(
      getBestMove.mock.calls[0]?.arguments[1]?.algorithm,
      'ashby-opening',
    );
    const openingRegistry = getBestMove.mock.calls[0]?.arguments[2];
    assert(openingRegistry);
    assert(
      DiceChess.getAvailableBots(openingRegistry).some(
        ({ id }) => id === 'ashby-tactician',
      ),
    );
    assert(!JSON.stringify(opened.data).includes('kingThreatCp'));

    const responseMoves = chooseBotTurn(
      active.baseFen,
      active.currentRoll,
      'greedy',
    );
    getBestMove.mock.resetCalls();
    const response = await postJson<SubmitTurnRsp>(Endpoint.SubmitTurn, {
      runId: paused.runId,
      gameInstanceId: active.gameInstanceId,
      plyNumber: active.plyNumber,
      moves: responseMoves,
    });
    assert.equal(response.status, 200);
    assert.equal(
      getBestMove.mock.calls[0]?.arguments[1]?.algorithm,
      'ashby-tactician',
    );
    assert.equal(readSettings.mock.callCount(), 2);

    await dbSaveRun({ ...paused, currentStage: 12, wins: 11 });
    getBestMove.mock.resetCalls();
    const ascended = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    assert.equal(ascended.status, 200);
    assert.equal(ascended.data.run.activeGame?.opponent.boss.id, 'ashby');
    assert.equal(
      getBestMove.mock.calls[0]?.arguments[1]?.algorithm,
      'ashby-tactician',
    );
    const ascendedRegistry = getBestMove.mock.calls[0]?.arguments[2];
    assert(ascendedRegistry);
    assert(
      !DiceChess.getAvailableBots(ascendedRegistry).some(
        ({ id }) => id === 'ashby-opening',
      ),
    );
    assert.equal(readSettings.mock.callCount(), 3);
  });

  it('keeps the legal opening book and aggressive fallback when the profile is unavailable', async (t) => {
    const packedBook = deflateRawSync('PPP\ta2a3,b2b3,c2c3').toString('base64');
    let profile: string | undefined;
    const readSettings = t.mock.method(settings, 'getAll', async () => ({
      ashbyOpeningBook: packedBook,
      ashbyTacticianProfile: profile,
    }));
    const ashby = getStageOpponent(6);

    assert.deepEqual(await selectOpponentBot(getStageOpponent(5), 3), {
      algorithm: 'aggressive',
    });
    assert.equal(readSettings.mock.callCount(), 0);

    const opening = await selectOpponentBot(ashby, 1);
    assert.equal(opening.algorithm, 'ashby-opening');
    assert.deepEqual(
      chooseBotTurn(
        STANDARD_START_FEN,
        ['P', 'P', 'P'],
        opening.algorithm,
        opening.registry,
      ).sort(),
      ['a2a3', 'b2b3', 'c2c3'],
    );

    profile = '{"candidateLimit":0}';
    assert.deepEqual(await selectOpponentBot(ashby, 3), {
      algorithm: 'aggressive',
    });
  });

  it('advances stage on win, increments Ashby hunt on Stage 6, holds stage on draw, and avoids leaking earlier rank onto weaker runs', async () => {
    const start = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    const run = start.data.run;

    // Seed a Stage 6 position where Black (player) can capture Ashby's White King on e1 immediately.
    const stage6Run: StoredRunState = {
      ...run,
      playerKey: 'user:t2_alice',
      currentStage: 6,
      wins: 5,
      totalTurns: 40,
      activeGame: {
        ...run.activeGame!,
        stage: 6,
        opponent: getStageOpponent(6),
        baseFen: '4k3/8/8/8/4q3/8/8/4K3 b - - 0 1',
        plyNumber: 2,
        playerTurnCount: 1,
        currentRoll: ['P', 'Q', 'K'] as const,
        turnStartedAtMs: mockNowMs,
      },
    };
    await dbSaveRun(stage6Run);

    mockNowMs += 1_000;
    const winRsp = await postJson<SubmitTurnRsp>(Endpoint.SubmitTurn, {
      runId: run.runId,
      gameInstanceId: run.activeGame!.gameInstanceId,
      plyNumber: 2,
      moves: ['e4e1'],
    });
    assert.equal(winRsp.status, 200);
    assert.equal(winRsp.data.stageOutcome, 'win');
    assert.equal(winRsp.data.run.wins, 6);
    assert.equal(winRsp.data.run.isNewDailyBest, true);
    assert.equal(winRsp.data.run.currentStage, 7);
    assert.equal(winRsp.data.run.status, 'paused_between_games');
    assert.equal(winRsp.data.communityHuntCount, 1);
    assert.equal(winRsp.data.communityHuntTarget, 5);
    assert.equal(winRsp.data.communityHuntBadge, null);

    // Pause between games succeeds when paused_between_games.
    const pauseRsp = await postJson<PauseRunRsp>(Endpoint.PauseRun, {
      runId: run.runId,
    });
    assert.equal(pauseRsp.status, 200);
    assert.equal(pauseRsp.data.run.status, 'paused_between_games');

    // Resume into Stage 7 (Ascended Gauntlet) and trigger a 100-halfmove draw.
    const resumed = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    assert.equal(resumed.data.resumed, true);
    assert.equal(resumed.data.run.currentStage, 7);

    const drawStage7: StoredRunState = {
      ...resumed.data.run,
      playerKey: 'user:t2_alice',
      activeGame: {
        ...resumed.data.run.activeGame!,
        baseFen: '4k3/8/8/8/8/8/8/4K3 w - - 99 50',
        plyNumber: 100,
        playerTurnCount: 0,
        currentRoll: ['K', 'P', 'P'] as const,
        turnStartedAtMs: mockNowMs,
      },
    };
    await dbSaveRun(drawStage7);

    const drawRsp = await postJson<SubmitTurnRsp>(Endpoint.SubmitTurn, {
      runId: run.runId,
      gameInstanceId: resumed.data.run.activeGame!.gameInstanceId,
      plyNumber: 100,
      moves: ['e1d1'],
    });
    assert.equal(drawRsp.status, 200);
    assert.equal(drawRsp.data.stageOutcome, 'draw');
    assert.equal(drawRsp.data.run.wins, 6);
    assert.equal(drawRsp.data.run.currentStage, 7);
    assert.equal(drawRsp.data.run.status, 'paused_between_games');

    // Verify all 4 leaderboard periods contain Alice's 6-win run with isViewer=true and no playerKey.
    const lbs = (await (
      await fetch(`${serverURL}/${Endpoint.GetLeaderboards}`)
    ).json()) as LeaderboardsBundle;
    assert.equal(lbs.day[0]?.username, 'alice_chess');
    assert.equal(lbs.day[0]?.wins, 6);
    assert.equal(lbs.day[0]?.isViewer, true);
    assert.equal(
      'playerKey' in (lbs.day[0] as unknown as Record<string, unknown>),
      false,
    );
    assert.equal(lbs.week[0]?.wins, 6);
    assert.equal(lbs.month[0]?.wins, 6);
    assert.equal(lbs.year[0]?.wins, 6);

    // Resigning while paused_between_games finishes without recording a Stage 7 death.
    const resignRsp = await postJson<ResignRunRsp>(Endpoint.ResignRun, {
      runId: run.runId,
    });
    assert.equal(resignRsp.data.run.status, 'finished');
    assert.equal(resignRsp.data.run.dailyRank, 1);

    const legacyPost = await postJson<ShareCommentRsp>(Endpoint.ShareComment, {
      runId: run.runId,
    });
    assert.equal(legacyPost.status, 200);
    assert.equal(legacyPost.data.posted, false);
    assert.equal(postedComments.length, 0);

    await redis.set('score-thread:t3_daily1', 't1_scores');
    const shares = await Promise.all(
      Array.from({ length: 2 }, () =>
        postJson<ShareCommentRsp>(Endpoint.ShareComment, { runId: run.runId }),
      ),
    );
    assert.ok(shares.every((share) => share.status === 200));
    assert.equal(shares.filter((share) => share.data.posted).length, 1);
    assert.equal(postedComments.length, 1);
    assert.equal(postedComments[0]!.id, 't1_scores');
    assert.match(postedComments[0]!.text, /Ashby/);
    assert.match(postedComments[0]!.text, /Streak: 6 Wins/);

    // Attempt 2 resigns at Stage 1 (0 wins): must NOT inherit Attempt 1's #1 dailyRank on its share card.
    const attempt2 = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    const attempt2Resign = await postJson<ResignRunRsp>(Endpoint.ResignRun, {
      runId: attempt2.data.run.runId,
    });
    assert.equal(attempt2Resign.data.run.wins, 0);
    assert.equal(attempt2Resign.data.run.dailyRank, undefined);
    assert.doesNotMatch(
      attempt2Resign.data.run.shareCardText ?? '',
      /Rank #1 today/,
    );
  });

  it('tracks asynchronous rival targets and unlocks tiered Community Hunt badges', async () => {
    const today = utcDayKey(mockNowMs);
    await redis.hSet(`hunt:${today}:members`, {
      u1: '1',
      u2: '1',
      u3: '1',
      u4: '1',
      u5: '1',
    });

    // Alice completes a 1-win run and claims Rank #1.
    const aliceStart = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    const aliceWinBoard: StoredRunState = {
      ...aliceStart.data.run,
      playerKey: 'user:t2_alice',
      activeGame: {
        ...aliceStart.data.run.activeGame!,
        baseFen: '4k3/8/8/8/4Q3/8/8/4K3 w - - 0 1',
        plyNumber: 1,
        currentRoll: ['Q', 'P', 'P'] as const,
        turnStartedAtMs: mockNowMs,
      },
    };
    await dbSaveRun(aliceWinBoard);
    const aliceWin = await postJson<SubmitTurnRsp>(Endpoint.SubmitTurn, {
      runId: aliceStart.data.run.runId,
      gameInstanceId: aliceStart.data.run.activeGame!.gameInstanceId,
      plyNumber: 1,
      moves: ['e4e8'],
    });
    assert.equal(aliceWin.data.communityHuntTarget, 15);
    assert.equal(aliceWin.data.communityHuntBadge, '🥉 Bronze Dragon Slayers');
    assert.equal(aliceWin.data.run.rivalTarget, null);

    // Bob enters the gauntlet and sees Alice as his rival target at Stage 2.
    mockUser = { userId: 't2_bob', username: 'bob_rook' };
    const bobDaily = (await (
      await fetch(`${serverURL}/${Endpoint.GetDailyState}`)
    ).json()) as GetDailyStateRsp;
    assert.equal(bobDaily.communityHuntCount, 5);
    assert.equal(bobDaily.communityHuntTarget, 15);
    assert.equal(bobDaily.communityHuntBadge, '🥉 Bronze Dragon Slayers');
    assert.equal(bobDaily.rivalTarget?.username, 'alice_chess');
    assert.equal(bobDaily.rivalTarget?.wins, 1);
    assert.equal(bobDaily.rivalTarget?.targetStage, 2);

    const bobStart = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    assert.equal(bobStart.data.run.rivalTarget?.username, 'alice_chess');

    // Bob wins Stage 1 and Stage 2 (2 wins > Alice's 1 win) -> overtakes Alice!
    const bobStage2WinBoard: StoredRunState = {
      ...bobStart.data.run,
      playerKey: 'user:t2_bob',
      wins: 1,
      totalTurns: 1,
      currentStage: 2,
      activeGame: {
        ...bobStart.data.run.activeGame!,
        stage: 2,
        opponent: getStageOpponent(2),
        baseFen: '4k3/8/8/8/4q3/8/8/4K3 b - - 0 1',
        plyNumber: 2,
        currentRoll: ['Q', 'P', 'P'] as const,
        turnStartedAtMs: mockNowMs,
      },
    };
    await dbSaveRun(bobStage2WinBoard);
    const bobWin = await postJson<SubmitTurnRsp>(Endpoint.SubmitTurn, {
      runId: bobStart.data.run.runId,
      gameInstanceId: bobStart.data.run.activeGame!.gameInstanceId,
      plyNumber: 2,
      moves: ['e4e1'],
    });
    assert.equal(bobWin.data.run.wins, 2);
    assert.equal(bobWin.data.run.isNewDailyBest, true);
    assert.equal(bobWin.data.run.rivalTarget, null);

    // Advancing to Stage 3 clears the stage win banner, while losing/resigning Stage 3 still preserves personal best on finish.
    const bobStage3 = await postJson<StartRunRsp>(Endpoint.StartRun, {});
    assert.equal(bobStage3.data.resumed, true);
    assert.equal(bobStage3.data.run.currentStage, 3);
    assert.equal(bobStage3.data.run.isNewDailyBest, undefined);

    const bobResign = await postJson<ResignRunRsp>(Endpoint.ResignRun, {
      runId: bobStart.data.run.runId,
    });
    assert.equal(bobResign.data.run.status, 'finished');
    assert.equal(bobResign.data.run.isNewDailyBest, true);
    assert.equal(
      'achievedDailyBest' in
        (bobResign.data.run as unknown as Record<string, unknown>),
      false,
    );
  });

  it('requires valid Reddit or guest identity on mutating endpoints', async () => {
    mockUser = {};
    const badStart = await postJson<ErrorRsp>(Endpoint.StartRun, {});
    assert.equal(badStart.status, 400);

    const goodGuestStart = await postJson<StartRunRsp>(Endpoint.StartRun, {
      guestId: 'guest_valid_1234',
      guestNickname: 'KnightFan',
    });
    assert.equal(goodGuestStart.status, 200);
    assert.equal(goodGuestStart.data.run.isGuest, true);
    assert.equal(goodGuestStart.data.run.username, 'KnightFan');
  });

  it('returns 404 for wrong HTTP method or unknown endpoint', async () => {
    const wrongMethod = await fetch(`${serverURL}/${Endpoint.GetDailyState}`, {
      method: 'POST',
    });
    assert.equal(wrongMethod.status, 404);
    assert.deepEqual((await wrongMethod.json()) as ErrorRsp, {
      error: 'not found',
      status: 404,
    });

    const unknown = await fetch(`${serverURL}/api/does-not-exist`);
    assert.equal(unknown.status, 404);
  });
});
