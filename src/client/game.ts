import {
  Endpoint,
  type ActiveGameSnapshot,
  type BeginTurnClockReq,
  type BeginTurnClockRsp,
  type GetDailyStateRsp,
  type LeaderboardEntry,
  type LeaderboardsBundle,
  type PauseRunRsp,
  type ResignRunRsp,
  type RivalTarget,
  type RunState,
  type ShareCommentRsp,
  type StageEpitaph,
  type StageOutcome,
  type StartRunRsp,
  type SubmitTurnRsp,
} from '../shared/api.ts';
import {
  botReplayDeadlineMs,
  botReplayDurationMs,
} from '../shared/bot-replay.ts';
import {
  DIE_METADATA,
  formatUtcResetCountdown,
  GAUNTLET_LADDER,
  getDailyThemeName,
  getStageOpponent,
  msUntilNextUtcMidnight,
  STANDARD_START_FEN,
  utcDayKey,
  type DiePiece,
  type StageOpponent,
} from '../shared/daily.ts';
import { pickCharacterLine, type DialogueEvent } from '../shared/dialogue.ts';
import {
  getTurnView,
  parseFenBoard,
  replayMicroMoves,
  type Side,
  type TurnView,
} from '../shared/engine.ts';
import { isSoundMuted, playSoundCue, setSoundMuted } from './audio.ts';
import { renderBossPortrait } from './avatars.ts';
import {
  animateBoardMoves,
  boardMotionFinished,
  stopBoardMotion,
} from './board-motion.ts';
import {
  hasCharacterVoices,
  isCharacterVoiceEnabled,
  playCharacterVoice,
  preloadCharacterVoices,
  setCharacterVoiceEnabled,
  stopCharacterVoice,
} from './character-voices.ts';
import { createDie } from './dice.ts';
import {
  dismissMicroGuide,
  getGuestNickname,
  getOrCreateGuestId,
  isMicroGuideDismissed,
  setGuestNickname,
} from './guest.ts';
import { PIECE_IMAGES } from './pieces.ts';

type LeaderboardPeriod = 'day' | 'week' | 'month' | 'year';

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const;
const PROMO_PIECES = [
  { code: 'q', label: 'Queen' },
  { code: 'r', label: 'Rook' },
  { code: 'b', label: 'Bishop' },
  { code: 'n', label: 'Knight' },
] as const;
const OUTCOME_VOICE_EVENT: Record<StageOutcome, DialogueEvent> = {
  win: 'loss',
  draw: 'draw',
  loss: 'win',
};

let dailyInfo: GetDailyStateRsp | null = null;
let currentRun: RunState | null = null;
let pendingMoves: string[] = [];
let selectedSquare: string | null = null;
let isSubmitting = false;
let botReplayLabel = '';
let turnSubmitFailed = false;
let microGuideDismissed = false;
let clockGame: RunState['activeGame'] = null;
let clockBasePerfMs = performance.now();
let clockElapsedAtSyncMs = 0;
let clockStartRequest: Promise<void> | undefined;
let autoTimeoutTriggered = false;
let lastOutcomeText = '';
let lastOutcomeQuote = '';
let greetedGameId: string | undefined;
let activeLbPeriod: LeaderboardPeriod = 'day';
let cachedLeaderboards: LeaderboardsBundle | null = null;
let leaderboardLoadError = false;
let runUpdateEpoch = 0;
let serverClockOffsetMs = 0;
let dayRolloverRefreshInFlight = false;
let lastRenderedResetIn = '';

function currentEstimatedServerNowMs(): number {
  return Date.now() + serverClockOffsetMs;
}

async function init(): Promise<void> {
  microGuideDismissed = isMicroGuideDismissed();
  setupLightDismissFallback();
  setupControls();
  setupBoardSizing();

  const guestId = getOrCreateGuestId();

  void refreshDailyPreviewState(guestId)
    .then((info) => {
      if (info && currentRun?.dayKey === info.dayKey) {
        renderAll();
      }
    })
    .catch((err) => {
      console.warn('Preview load failed; proceeding with run start', err);
    });

  await loadGame();
  window.setInterval(tickLiveTimers, 250);
}

function setupBoardSizing(): void {
  const match = document.getElementById('view-game');
  const frame = document.querySelector<HTMLElement>('.board-wrap');
  const controls = document.querySelector<HTMLElement>('.controls-panel');
  if (!match || !frame || !controls) return;

  const fitBoard = () => {
    if (match.classList.contains('hidden')) return;
    // Measure the board's page position even when the player has scrolled.
    const boardTop = frame.getBoundingClientRect().top + window.scrollY;
    const bottomPadding = Number.parseFloat(
      getComputedStyle(document.body).paddingBlockEnd,
    );
    const availableHeight = window.innerHeight - boardTop - bottomPadding;
    const controlsSize =
      controls.getBoundingClientRect().height +
      Number.parseFloat(getComputedStyle(controls).marginBlockStart);
    match.style.setProperty('--board-available-height', `${availableHeight}px`);
    match.style.setProperty('--controls-block-size', `${controlsSize}px`);
  };

  const observer = new ResizeObserver(fitBoard);
  const panels = document.querySelectorAll(
    '.header-bar, .ladder-strip, .match-opponent, .match-roll',
  );
  for (const panel of panels) observer.observe(panel, { box: 'border-box' });
  observer.observe(controls, { box: 'border-box' });
  window.addEventListener('resize', fitBoard);
}

async function loadGame(): Promise<void> {
  const sub = document.getElementById('header-sub');
  const errorView = document.getElementById('view-connection-error');
  errorView?.classList.add('hidden');
  if (sub) sub.textContent = 'Loading gauntlet…';
  if (!(await handleStartOrAdvance(false))) {
    if (sub) sub.textContent = 'Connection interrupted';
    errorView?.classList.remove('hidden');
  }
}

async function refreshDailyPreviewState(
  guestId = getOrCreateGuestId(),
): Promise<GetDailyStateRsp | null> {
  const dailyRsp = await fetch(
    `/${Endpoint.GetDailyState}?guestId=${encodeURIComponent(guestId)}`,
  );
  if (!dailyRsp.ok) return null;
  const info = (await dailyRsp.json()) as GetDailyStateRsp;
  dailyInfo = info;
  serverClockOffsetMs = info.serverNowMs - Date.now();
  return info;
}

function setupControls(): void {
  const soundBtn = document.getElementById('btn-sound');
  if (soundBtn) {
    let muted = isSoundMuted();
    const renderSoundButton = () => {
      const label = muted ? 'Unmute sound' : 'Mute sound';
      soundBtn.textContent = muted ? '🔇' : '🔊';
      soundBtn.setAttribute('aria-label', label);
      soundBtn.setAttribute('title', label);
    };
    renderSoundButton();
    soundBtn.addEventListener('click', () => {
      muted = !muted;
      setSoundMuted(muted);
      if (muted) stopCharacterVoice();
      else prepareActiveVoices();
      renderSoundButton();
    });
  }
  setupVoiceControls();

  const rulesDialog = document.getElementById(
    'rules-dialog',
  ) as HTMLDialogElement | null;
  document
    .getElementById('btn-rules')
    ?.addEventListener('click', () => rulesDialog?.showModal());

  const lbDialog = document.getElementById(
    'leaderboard-dialog',
  ) as HTMLDialogElement | null;
  document.getElementById('btn-lb')?.addEventListener('click', () => {
    void openLeaderboards(lbDialog);
  });

  document.getElementById('btn-retry-start')?.addEventListener('click', () => {
    void loadGame();
  });
  setupLeaderboardTabs();
  setupGameplayControls();
  setupRunLifecycleControls();
}

function setupVoiceControls(): void {
  const button = document.getElementById('btn-voices');
  if (!button || !hasCharacterVoices()) return;

  const renderButton = () => {
    const enabled = isCharacterVoiceEnabled();
    button.setAttribute('aria-pressed', String(enabled));
    button.title = enabled ? 'Character voices on' : 'Character voices off';
  };
  button.classList.remove('hidden');
  renderButton();
  button.addEventListener('click', () => {
    setCharacterVoiceEnabled(!isCharacterVoiceEnabled());
    renderButton();
    renderTurnMessage(
      document.getElementById('turn-status')?.textContent ?? '',
    );
    renderOutcomeQuote('between-outcome-quote');
    renderOutcomeQuote('finish-outcome-quote');
    prepareActiveVoices();
  });
  document.addEventListener('click', prepareActiveVoices, { once: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopCharacterVoice();
  });
  window.addEventListener('pagehide', stopCharacterVoice);
}

function prepareActiveVoices(): void {
  const active = currentRun?.activeGame;
  if (!active || !isCharacterVoiceEnabled()) return;
  preloadCharacterVoices(active.opponent.boss.id);
  if (!isSubmitting) playOpeningVoice(active);
}

function playOpeningVoice(active: ActiveGameSnapshot): void {
  if (active.playerTurnCount > 0 || greetedGameId === active.gameInstanceId) {
    return;
  }
  if (playCharacterVoice(active.opponent.boss.id, 'intro', active.botLine)) {
    greetedGameId = active.gameInstanceId;
  }
}

function setupLeaderboardTabs(): void {
  document
    .querySelectorAll<HTMLButtonElement>('[data-period]')
    .forEach((btn) => {
      btn.addEventListener('click', () => {
        const period = btn.dataset.period as LeaderboardPeriod | undefined;
        if (!period) return;
        activeLbPeriod = period;
        document
          .querySelectorAll<HTMLButtonElement>('[data-period]')
          .forEach((other) => {
            other.setAttribute(
              'aria-selected',
              other === btn ? 'true' : 'false',
            );
          });
        renderLeaderboardTable();
      });
    });
}

function markMicroGuideDismissed(): void {
  microGuideDismissed = true;
  dismissMicroGuide();
}

function setupGameplayControls(): void {
  document
    .getElementById('btn-dismiss-guide')
    ?.addEventListener('click', () => {
      markMicroGuideDismissed();
      renderTurnMessage('');
    });

  document.getElementById('btn-undo')?.addEventListener('click', () => {
    const lastMove = pendingMoves.at(-1);
    if (isSubmitting || !lastMove) return;
    stopBoardMotion();
    pendingMoves = pendingMoves.slice(0, -1);
    selectedSquare = null;
    turnSubmitFailed = false;
    renderAll();
    document
      .querySelector<HTMLButtonElement>(
        `[data-square="${lastMove.slice(0, 2)}"]`,
      )
      ?.focus({ preventScroll: true });
  });

  document.getElementById('btn-retry-turn')?.addEventListener('click', () => {
    void submitPendingTurn();
  });
}

function setupMatchMenu(): void {
  const menu = document.querySelector<HTMLDetailsElement>('#match-menu');
  const trigger = menu?.querySelector('summary');
  const resignDialog =
    document.querySelector<HTMLDialogElement>('#resign-dialog');
  if (!menu || !trigger || !resignDialog) return;

  document.addEventListener('pointerdown', (event) => {
    if (
      menu.open &&
      event.target instanceof Node &&
      !menu.contains(event.target)
    ) {
      menu.open = false;
    }
  });
  menu.addEventListener('keydown', (event) => {
    if (menu.open && event.key === 'Escape') {
      event.preventDefault();
      menu.open = false;
      trigger.focus();
    }
  });
  document.getElementById('btn-resign')?.addEventListener('click', () => {
    if (isSubmitting || currentRun?.status !== 'in_game') return;
    menu.open = false;
    trigger.focus({ preventScroll: true });
    resignDialog.showModal();
  });
  resignDialog.addEventListener('submit', (event) => {
    if (event.submitter?.getAttribute('value') === 'resign') {
      void handleResign();
    }
  });
}

function setupRunLifecycleControls(): void {
  setupMatchMenu();
  document.getElementById('btn-next-stage')?.addEventListener('click', () => {
    void handleStartOrAdvance(false);
  });
  document.getElementById('btn-pause')?.addEventListener('click', () => {
    void handlePause();
  });
  document.getElementById('btn-play-again')?.addEventListener('click', () => {
    void handleStartOrAdvance(true);
  });
  document.getElementById('btn-copy-share')?.addEventListener('click', () => {
    void handleCopyShare();
  });
  document.getElementById('btn-post-comment')?.addEventListener('click', () => {
    void handlePostComment();
  });

  document.getElementById('btn-save-nick')?.addEventListener('click', () => {
    const input = document.getElementById(
      'guest-nick-input',
    ) as HTMLInputElement | null;
    if (!input) return;
    const saved = setGuestNickname(input.value);
    const fb = document.getElementById('share-feedback');
    if (fb) {
      fb.textContent = saved
        ? 'Nickname saved for your next run.'
        : 'Nickname kept for this session (storage restricted).';
    }
  });
}

function setupLightDismissFallback(): void {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  document
    .querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]')
    .forEach((dialog) => {
      let pressedOutside = false;
      const isOutside = (ev: PointerEvent) => {
        const rect = dialog.getBoundingClientRect();
        return (
          ev.clientX < rect.left ||
          ev.clientX > rect.right ||
          ev.clientY < rect.top ||
          ev.clientY > rect.bottom
        );
      };
      dialog.addEventListener('pointerdown', (ev) => {
        pressedOutside = isOutside(ev);
      });
      dialog.addEventListener('pointerup', (ev) => {
        if (pressedOutside && isOutside(ev)) {
          dialog.close();
        }
      });
    });
}

function applyRunUpdate(
  run: RunState,
  serverNowMs?: number,
  replayPending = false,
): void {
  runUpdateEpoch += 1;
  stopBoardMotion();
  botReplayLabel = '';
  const promoDialog = document.getElementById(
    'promo-dialog',
  ) as HTMLDialogElement | null;
  if (promoDialog?.open) {
    promoDialog.close();
  }

  if (
    run.activeGame?.gameInstanceId !== currentRun?.activeGame?.gameInstanceId
  ) {
    document.getElementById('match-menu')?.removeAttribute('open');
    document.querySelector<HTMLDialogElement>('#resign-dialog[open]')?.close();
  }
  document.getElementById('run-feedback')?.classList.add('hidden');
  currentRun = run;
  if (
    !microGuideDismissed &&
    ((run.activeGame?.playerTurnCount ?? 0) > 0 ||
      run.chronicle.some(({ turns }) => turns > 0))
  ) {
    markMicroGuideDismissed();
  }
  pendingMoves = [];
  selectedSquare = null;
  turnSubmitFailed = false;
  autoTimeoutTriggered = false;
  clockStartRequest = undefined;
  syncRunClock(run, serverNowMs);
  if (!replayPending) beginPlayerClock();

  if (!dailyInfo || dailyInfo.dayKey !== run.dayKey) {
    void refreshDailyPreviewState()
      .then((info) => {
        if (info && currentRun?.dayKey === info.dayKey) {
          renderAll();
        }
      })
      .catch(() => undefined);
  }

  renderAll();
  // An empty legal move tree also completes a turn (a forced pass).
  if (run.status === 'in_game') void submitPendingTurn();
}

async function applyStartResponse(
  rsp: StartRunRsp,
  requestStartedAt: number,
): Promise<void> {
  const receivedAt = performance.now();
  const active = rsp.run.activeGame;
  const botOpened = active?.plyNumber === 2 && rsp.stageStarted === true;

  isSubmitting = botOpened;
  applyRunUpdate(rsp.run, rsp.serverNowMs, isSubmitting);
  if (!active) return;
  if (rsp.stageStarted) preloadCharacterVoices(active.opponent.boss.id);
  if (!botOpened) {
    if (rsp.stageStarted) playOpeningVoice(active);
    return;
  }

  const replayEpoch = runUpdateEpoch;
  await showBotMoves(
    { baseFen: STANDARD_START_FEN, roll: rsp.run.openingRoll },
    active.lastBotMoves,
    active.opponent,
    replayDeadline(rsp, requestStartedAt, receivedAt),
  );
  if (replayEpoch !== runUpdateEpoch) return;
  isSubmitting = false;
  beginPlayerClock();
  renderAll();
  playOpeningVoice(active);
  void submitPendingTurn();
}

async function showBotMoves(
  { baseFen, roll }: NonNullable<SubmitTurnRsp['botReplay']>,
  moves: readonly string[],
  { boss, playerColor }: StageOpponent,
  deadline?: number,
): Promise<void> {
  const steps = replayMicroMoves(baseFen, roll, moves);
  if (steps.length !== moves.length) return;
  const availableMs =
    deadline === undefined ? undefined : deadline - performance.now();
  if (
    availableMs !== undefined &&
    availableMs < botReplayDurationMs(steps.length)
  )
    return;
  const botColor = playerColor === 'w' ? 'b' : 'w';
  const diceLabel = `${boss.name}'s dice`;
  const replayEpoch = runUpdateEpoch;
  const finished = animateBoardMoves(steps, playerColor, {
    onRoll: () => {
      botReplayLabel = steps.length
        ? `${boss.name} is rolling…`
        : `${boss.name} passes · no legal moves`;
      renderTurnMessage(botReplayLabel);
      renderDiceTray(
        roll,
        botColor,
        { remainingDice: roll.join('') },
        diceLabel,
        true,
      );
      playSoundCue('dice_roll');
    },
    onMove: (index) => {
      botReplayLabel = `${boss.name} is moving…`;
      renderTurnMessage(botReplayLabel);
      renderDiceTray(roll, botColor, steps[index]!, diceLabel);
    },
  });
  if (!finished) return;
  const stopAtDeadline =
    availableMs === undefined
      ? undefined
      : window.setTimeout(stopBoardMotion, availableMs);
  try {
    await finished;
  } finally {
    window.clearTimeout(stopAtDeadline);
    if (runUpdateEpoch === replayEpoch) botReplayLabel = '';
  }
}

function replayDeadline(
  { run, serverNowMs, serverProcessingMs }: StartRunRsp | SubmitTurnRsp,
  requestStartedAt: number,
  receivedAt: number,
): number | undefined {
  if (!run.activeGame) return undefined;
  return botReplayDeadlineMs(
    run.activeGame.turnStartedAtMs - serverNowMs,
    requestStartedAt,
    receivedAt,
    serverProcessingMs,
  );
}

function updateHeaderResetCountdown(): void {
  const headerSub = document.getElementById('header-sub');
  if (!headerSub) return;
  const resetIn = formatUtcResetCountdown(
    msUntilNextUtcMidnight(currentEstimatedServerNowMs()),
  );
  lastRenderedResetIn = resetIn;
  headerSub.textContent = `New roll in ${resetIn}`;
}

function renderAll(): void {
  if (!currentRun) return;
  const run = currentRun;

  const headerTitle = document.getElementById('header-title');
  if (headerTitle) {
    const themeName =
      dailyInfo && dailyInfo.dayKey === run.dayKey
        ? dailyInfo.themeName
        : getDailyThemeName(run.openingRoll);
    headerTitle.textContent = themeName;
  }
  updateHeaderResetCountdown();

  renderLadderStrip(run);

  document
    .getElementById('view-game')
    ?.classList.toggle('hidden', run.status !== 'in_game');
  document
    .getElementById('view-between')
    ?.classList.toggle('hidden', run.status !== 'paused_between_games');
  document
    .getElementById('view-finished')
    ?.classList.toggle('hidden', run.status !== 'finished');

  if (run.status === 'in_game' && run.activeGame) {
    renderActiveGame(run);
  } else if (run.status === 'paused_between_games') {
    renderBetweenGames(run);
  } else if (run.status === 'finished') {
    renderFinished(run);
  }
}

function formatRivalLabel(rival: RivalTarget): string {
  return `🎯 Beat #${rival.rank} ${rival.username}: ${rival.wins}W · ${rival.totalTurns}t`;
}

function renderLadderStrip(run: RunState): void {
  const strip = document.getElementById('ladder-strip');
  if (!strip) return;
  strip.replaceChildren();
  const rivalStage =
    run.status !== 'finished' ? run.rivalTarget?.targetStage : undefined;

  for (const boss of GAUNTLET_LADDER) {
    const item = document.createElement('div');
    item.className = 'ladder-step';
    if (run.currentStage > boss.stage) {
      item.classList.add('cleared');
    } else if (run.currentStage === boss.stage && run.status !== 'finished') {
      item.classList.add('active');
    }
    const isRivalMark = rivalStage === boss.stage;
    if (isRivalMark) {
      item.classList.add('rival');
    }
    item.textContent = boss.name;
    item.title = `Stage ${boss.stage}: ${boss.name}${isRivalMark ? ' · Rival target' : ''}`;
    if (run.currentStage === boss.stage && run.status !== 'finished') {
      item.setAttribute('aria-current', 'step');
    }
    strip.appendChild(item);
  }
}

function renderActiveGame(run: RunState): void {
  const active = run.activeGame;
  if (!active) return;

  const { boss, playerColor, isAscended, ascensionTier } = active.opponent;
  renderBossPortrait(document.getElementById('opp-avatar'), boss.id);

  const oppName = document.getElementById('opp-name');
  if (oppName) {
    const tierTag = isAscended ? ` (Ascended +${ascensionTier})` : '';
    oppName.textContent = `Stage ${active.stage}: ${boss.name}${tierTag}`;
  }
  const oppBubble = document.getElementById('opp-bubble');
  if (oppBubble) {
    oppBubble.textContent = active.botLine
      ? `“${active.botLine}”`
      : boss.summary;
  }

  const streakPill = document.getElementById('streak-pill');
  if (streakPill) {
    streakPill.textContent = `${run.wins} ${run.wins === 1 ? 'Win' : 'Wins'} · ${run.totalTurns}t`;
  }
  document
    .getElementById('first-try-pill')
    ?.classList.toggle('hidden', !run.firstTry);

  const rivalPill = document.getElementById('rival-pill');
  if (rivalPill) {
    rivalPill.classList.toggle('hidden', !run.rivalTarget);
    rivalPill.textContent = run.rivalTarget
      ? formatRivalLabel(run.rivalTarget)
      : '';
  }

  const turnView = getTurnView(
    active.baseFen,
    active.currentRoll,
    pendingMoves,
    active.plyNumber,
  );

  renderBoard(turnView, playerColor, active.lastBotMoves);
  if (!botReplayLabel)
    renderDiceTray(active.currentRoll, playerColor, turnView);
  renderTurnActions(turnView);
  updateClockDisplay();
}

function buildLegalTargetLookup(
  legalNextMoves: readonly string[],
): Map<string, string[]> {
  const legalTargets = new Map<string, string[]>();
  if (!selectedSquare) return legalTargets;

  for (const move of legalNextMoves) {
    if (move.startsWith(selectedSquare)) {
      const dest = move.slice(2, 4);
      const list = legalTargets.get(dest) ?? [];
      list.push(move);
      legalTargets.set(dest, list);
    }
  }
  return legalTargets;
}

function buildLastMoveSquares(lastBotMoves: readonly string[]): Set<string> {
  const squares = new Set<string>();
  const highlightList = pendingMoves.length > 0 ? pendingMoves : lastBotMoves;
  for (const mv of highlightList) {
    squares.add(mv.slice(0, 2));
    squares.add(mv.slice(2, 4));
  }
  return squares;
}

function formatTargetDescription(
  matchingMoves: readonly string[] | undefined,
  piece: string | undefined,
): string {
  if (!matchingMoves || matchingMoves.length === 0) return '';
  return piece?.toLowerCase() === 'k' ? 'capture King' : 'legal move';
}

function appendSquareDecorations(params: {
  readonly btn: HTMLButtonElement;
  readonly piece: string | undefined;
  readonly file: string;
  readonly rank: number;
  readonly showRank: boolean;
  readonly showFile: boolean;
}): void {
  const { btn, piece, file, rank, showRank, showFile } = params;
  const imageUrl = piece && PIECE_IMAGES[piece];
  if (imageUrl) {
    const img = document.createElement('img');
    img.src = imageUrl;
    img.alt = '';
    img.draggable = false;
    btn.appendChild(img);
  }
  if (showRank) {
    const rankLabel = document.createElement('span');
    rankLabel.className = 'coord rank';
    rankLabel.setAttribute('aria-hidden', 'true');
    rankLabel.textContent = String(rank);
    btn.appendChild(rankLabel);
  }
  if (showFile) {
    const fileLabel = document.createElement('span');
    fileLabel.className = 'coord file';
    fileLabel.setAttribute('aria-hidden', 'true');
    fileLabel.textContent = file;
    btn.appendChild(fileLabel);
  }
}

function createBoardSquareButton(params: {
  readonly file: string;
  readonly rank: number;
  readonly showRank: boolean;
  readonly showFile: boolean;
  readonly piece: string | undefined;
  readonly highlightedLastSquares: ReadonlySet<string>;
  readonly legalOrigins: ReadonlySet<string>;
  readonly legalTargets: ReadonlyMap<string, string[]>;
}): HTMLButtonElement {
  const {
    file,
    rank,
    piece,
    highlightedLastSquares,
    legalOrigins,
    legalTargets,
  } = params;
  const sqName = `${file}${rank}`;
  const fileNum = FILES.indexOf(file as (typeof FILES)[number]);
  const isDark = (fileNum + rank) % 2 === 1;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = isDark ? 'sq dark' : 'sq';
  btn.dataset.square = sqName;
  btn.setAttribute('role', 'gridcell');

  if (highlightedLastSquares.has(sqName)) btn.classList.add('last-move');
  if (selectedSquare === sqName) btn.classList.add('selected');
  if (!selectedSquare && legalOrigins.has(sqName)) {
    btn.classList.add('legal-origin');
  }

  const matchingMoves = legalTargets.get(sqName);
  if (matchingMoves && matchingMoves.length > 0) {
    btn.classList.add('legal-target');
    if (piece) btn.classList.add('legal-capture');
    if (piece?.toLowerCase() === 'k') btn.classList.add('king-target');
  }

  appendSquareDecorations({
    btn,
    piece,
    file,
    rank,
    showRank: params.showRank,
    showFile: params.showFile,
  });

  const targetDesc = formatTargetDescription(matchingMoves, piece);
  btn.setAttribute(
    'aria-label',
    [sqName, piece ? describePiece(piece) : 'empty', targetDesc]
      .filter(Boolean)
      .join(' '),
  );
  btn.addEventListener('click', () => {
    onSquareTap(sqName, legalOrigins, legalTargets);
  });
  return btn;
}

function renderBoard(
  turnView: TurnView,
  playerColor: 'w' | 'b',
  lastBotMoves: readonly string[],
): void {
  const boardEl = document.getElementById('board');
  if (!boardEl) return;

  const activeEl = document.activeElement;
  const focusedSquare =
    activeEl instanceof HTMLElement && boardEl.contains(activeEl)
      ? activeEl.dataset.square
      : undefined;

  boardEl.replaceChildren();

  const parsed = parseFenBoard(turnView.boardFen);
  const legalOrigins = new Set(
    turnView.legalNextMoves.map((move) => move.slice(0, 2)),
  );
  const legalTargets = buildLegalTargetLookup(turnView.legalNextMoves);
  const highlightedLastSquares = buildLastMoveSquares(lastBotMoves);

  const ranks =
    playerColor === 'w' ? [8, 7, 6, 5, 4, 3, 2, 1] : [1, 2, 3, 4, 5, 6, 7, 8];
  const files = playerColor === 'w' ? [...FILES] : [...FILES].reverse();

  for (let rIdx = 0; rIdx < ranks.length; rIdx += 1) {
    const rank = ranks[rIdx]!;
    for (let fIdx = 0; fIdx < files.length; fIdx += 1) {
      const file = files[fIdx]!;
      boardEl.appendChild(
        createBoardSquareButton({
          file,
          rank,
          showRank: fIdx === 0,
          showFile: rIdx === ranks.length - 1,
          piece: parsed.pieces.get(`${file}${rank}`),
          highlightedLastSquares,
          legalOrigins,
          legalTargets,
        }),
      );
    }
  }

  if (focusedSquare) {
    boardEl
      .querySelector<HTMLButtonElement>(
        `button[data-square="${focusedSquare}"]`,
      )
      ?.focus({ preventScroll: true });
  }
}

function onSquareTap(
  square: string,
  legalOrigins: ReadonlySet<string>,
  legalTargets: ReadonlyMap<string, string[]>,
): void {
  if (isSubmitting || !currentRun?.activeGame) return;

  const targetMoves = legalTargets.get(square);
  if (selectedSquare && targetMoves && targetMoves.length > 0) {
    if (targetMoves.length === 1) {
      applyLocalMicroMove(targetMoves[0]!);
      return;
    }
    openPromotionPicker(
      targetMoves,
      currentRun.activeGame.opponent.playerColor,
      currentRun.activeGame.gameInstanceId,
      currentRun.activeGame.plyNumber,
    );
    return;
  }

  if (legalOrigins.has(square)) {
    selectedSquare = selectedSquare === square ? null : square;
    renderActiveGame(currentRun);
    return;
  }

  if (selectedSquare) {
    selectedSquare = null;
    renderActiveGame(currentRun);
  }
}

function openPromotionPicker(
  moves: readonly string[],
  side: 'w' | 'b',
  expectedGameInstanceId: string,
  expectedPlyNumber: number,
): void {
  const dialog = document.getElementById(
    'promo-dialog',
  ) as HTMLDialogElement | null;
  const grid = document.getElementById('promo-grid');
  if (!dialog || !grid) return;

  grid.replaceChildren();
  for (const promo of PROMO_PIECES) {
    const match = moves.find((m) => m.endsWith(promo.code));
    if (!match) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'promo-choice';
    const img = document.createElement('img');
    img.src =
      PIECE_IMAGES[side === 'w' ? promo.code.toUpperCase() : promo.code]!;
    img.alt = '';
    const label = document.createElement('span');
    label.textContent = promo.label;
    btn.append(img, label);
    btn.addEventListener('click', () => {
      dialog.close();
      const active = currentRun?.activeGame;
      if (
        isSubmitting ||
        currentRun?.status !== 'in_game' ||
        active?.gameInstanceId !== expectedGameInstanceId ||
        active?.plyNumber !== expectedPlyNumber
      ) {
        return;
      }
      applyLocalMicroMove(match);
    });
    grid.appendChild(btn);
  }
  dialog.showModal();
}

function applyLocalMicroMove(uci: string): void {
  if (!currentRun?.activeGame) return;
  const active = currentRun.activeGame;

  const beforeView = getTurnView(
    active.baseFen,
    active.currentRoll,
    pendingMoves,
    active.plyNumber,
  );
  const parsedBefore = parseFenBoard(beforeView.boardFen);
  const movingPiece = parsedBefore.pieces.get(uci.slice(0, 2));
  const captured = parsedBefore.pieces.get(uci.slice(2, 4));
  const isCastle =
    movingPiece?.toLowerCase() === 'k' &&
    Math.abs((uci.codePointAt(0) ?? 0) - (uci.codePointAt(2) ?? 0)) === 2;

  pendingMoves = [...pendingMoves, uci];
  selectedSquare = null;

  if (uci.length === 5) playSoundCue('promotion');
  else if (isCastle) playSoundCue('castle');
  else if (captured) playSoundCue('piece_capture');
  else playSoundCue('piece_move');

  renderActiveGame(currentRun);
  void animateBoardMoves(
    [{ before: parsedBefore.pieces, move: uci }],
    active.opponent.playerColor,
  );
  void submitPendingTurn();
}

function renderDiceTray(
  roll: readonly [DiePiece, DiePiece, DiePiece],
  side: Side,
  {
    playableDice,
    remainingDice,
  }: { playableDice?: string; remainingDice: string },
  label = 'Your dice',
  rolling = false,
): void {
  const tray = document.getElementById('dice-tray');
  if (!tray) return;
  tray.setAttribute('aria-label', label);
  tray.classList.toggle('rolling', rolling);
  tray.replaceChildren();

  const playablePool = [...(playableDice ?? '')];
  const remainingPool = [...remainingDice];

  for (const face of roll) {
    const remIdx = remainingPool.indexOf(face);
    const isSpent = remIdx === -1;
    if (!isSpent) remainingPool.splice(remIdx, 1);

    const playIdx = playablePool.indexOf(face);
    const isPlayable = !isSpent && playIdx !== -1;
    if (isPlayable) playablePool.splice(playIdx, 1);

    const playerDieState = isPlayable ? 'playable' : 'unavailable';
    const unspentState =
      playableDice === undefined ? undefined : playerDieState;
    tray.append(createDie(face, side, isSpent ? 'spent' : unspentState));
  }
}

function renderTurnActions(turnView: TurnView): void {
  const canUndo =
    pendingMoves.length > 0 && !turnView.isTurnComplete && !isSubmitting;
  document.getElementById('btn-undo')?.classList.toggle('hidden', !canUndo);
  document
    .getElementById('btn-retry-turn')
    ?.classList.toggle('hidden', !turnSubmitFailed);
  const resignBtn = document.querySelector<HTMLButtonElement>('#btn-resign');
  if (resignBtn) resignBtn.disabled = isSubmitting;

  if (botReplayLabel) {
    renderTurnMessage(botReplayLabel);
  } else if (turnSubmitFailed) {
    renderTurnMessage('Could not send your turn.');
  } else if (isSubmitting) {
    renderTurnMessage(
      turnView.isForcedPass
        ? 'No legal moves · passing turn…'
        : 'Sending turn…',
    );
  } else {
    renderTurnMessage('');
  }
}

function renderTurnMessage(message: string): void {
  const status = document.getElementById('turn-status');
  if (status && status.textContent !== message) status.textContent = message;

  const showGuide = !message && !microGuideDismissed;
  document
    .getElementById('micro-guide')
    ?.classList.toggle('hidden', !showGuide);
  document
    .getElementById('btn-dismiss-guide')
    ?.classList.toggle('hidden', !showGuide);
  const hideDialogue = !isCharacterVoiceEnabled() && (!!message || showGuide);
  document
    .getElementById('opp-bubble')
    ?.classList.toggle('hidden', hideDialogue);
}

async function reconcileRunFromServer(): Promise<boolean> {
  const capturedEpoch = runUpdateEpoch;
  try {
    const preview = await refreshDailyPreviewState();
    if (capturedEpoch !== runUpdateEpoch) {
      return false;
    }
    const serverRun = preview?.activeRun;
    if (
      serverRun &&
      currentRun &&
      (serverRun.runId !== currentRun.runId ||
        serverRun.revision > currentRun.revision)
    ) {
      isSubmitting = false;
      applyRunUpdate(serverRun, preview?.serverNowMs);
      return true;
    }
  } catch {
    // Keep local view if recovery check also fails.
  }
  return false;
}

async function submitPendingTurn(): Promise<void> {
  const run = currentRun;
  if (isSubmitting || !run?.activeGame) return;
  const active = run.activeGame;
  const turnView = getTurnView(
    active.baseFen,
    active.currentRoll,
    pendingMoves,
    active.plyNumber,
  );
  if (!turnView.isTurnComplete) return;

  isSubmitting = true;
  turnSubmitFailed = false;
  renderTurnActions(turnView);
  const requestEpoch = runUpdateEpoch;

  try {
    await clockStartRequest;
    if (requestEpoch !== runUpdateEpoch) {
      isSubmitting = false;
      void submitPendingTurn();
      return;
    }
    const requestStartedAt = performance.now();
    const rsp = await postJson<SubmitTurnRsp>(Endpoint.SubmitTurn, {
      guestId: getOrCreateGuestId(),
      runId: run.runId,
      gameInstanceId: active.gameInstanceId,
      plyNumber: active.plyNumber,
      moves: pendingMoves,
    });
    const receivedAt = performance.now();
    if (requestEpoch === runUpdateEpoch) {
      syncRunClock(rsp.run, rsp.serverNowMs);
      updateClockDisplay();
    }
    await boardMotionFinished();
    if (requestEpoch === runUpdateEpoch && rsp.botReplay) {
      await showBotMoves(
        rsp.botReplay,
        rsp.lastBotMoves,
        active.opponent,
        replayDeadline(rsp, requestStartedAt, receivedAt),
      );
    }
    isSubmitting = false;
    if (requestEpoch !== runUpdateEpoch) {
      renderAll();
      void submitPendingTurn();
      return;
    }

    playOutcomeAudioAndSetLabel(rsp, active.opponent.boss.name);

    if (dailyInfo) {
      dailyInfo = {
        ...dailyInfo,
        serverNowMs: rsp.serverNowMs,
        communityHuntCount: rsp.communityHuntCount,
        communityHuntTarget: rsp.communityHuntTarget,
        communityHuntBadge: rsp.communityHuntBadge ?? null,
      };
    }

    if (rsp.stageOutcome && isCharacterVoiceEnabled()) {
      lastOutcomeQuote = rsp.botLine ?? '';
    }
    applyRunUpdate(rsp.run, rsp.serverNowMs + performance.now() - receivedAt);
    const event = rsp.stageOutcome
      ? OUTCOME_VOICE_EVENT[rsp.stageOutcome]
      : rsp.dialogueEvent;
    if (event) playCharacterVoice(active.opponent.boss.id, event, rsp.botLine);
  } catch (err) {
    console.error('Turn submit error', err);
    const reconciled = await reconcileRunFromServer();
    if (!reconciled) {
      isSubmitting = false;
      turnSubmitFailed = true;
      renderAll();
    }
  }
}

function playOutcomeAudioAndSetLabel(
  rsp: SubmitTurnRsp,
  bossName: string,
): void {
  if (rsp.stageOutcome === 'win') {
    playSoundCue(rsp.run.isNewDailyBest ? 'new_record' : 'game_win');
    lastOutcomeText = `Victory vs ${bossName}!`;
  } else if (rsp.stageOutcome === 'draw') {
    playSoundCue('game_draw');
    lastOutcomeText = `Draw vs ${bossName} — Streak Held! Replay Stage ${rsp.run.currentStage}`;
  } else if (rsp.stageOutcome === 'loss') {
    playSoundCue(rsp.run.isNewDailyBest ? 'new_record' : 'game_loss');
    lastOutcomeText =
      rsp.outcomeReason === 'timeout'
        ? 'Time Expired!'
        : `${bossName} captured your King!`;
  } else {
    playSoundCue('dice_roll');
  }
}

function renderBetweenGames(run: RunState): void {
  const opp = getStageOpponent(run.currentStage);
  document.getElementById('pause-note')?.classList.add('hidden');
  renderBetweenBanner(run);
  renderBetweenNextOpponent(run, opp);
}

function renderBetweenBanner(run: RunState): void {
  const titleEl = document.getElementById('between-title');
  const streakEl = document.getElementById('between-streak');
  const bestEl = document.getElementById('between-best');
  const rivalEl = document.getElementById('between-rival');
  renderOutcomeQuote('between-outcome-quote');

  if (titleEl) {
    titleEl.textContent =
      lastOutcomeText || `Ready for Stage ${run.currentStage}`;
  }
  if (streakEl) {
    const star = run.firstTry ? ' · ⭐ First Try' : '';
    const winUnit = run.wins === 1 ? 'Win' : 'Wins';
    streakEl.textContent = `Current Streak: ${run.wins} ${winUnit} (${run.totalTurns} turns)${star}`;
  }
  bestEl?.classList.toggle('hidden', !run.isNewDailyBest);
  if (rivalEl) {
    rivalEl.classList.toggle('hidden', !run.rivalTarget);
    rivalEl.textContent = run.rivalTarget
      ? `Target (Stage ${run.rivalTarget.targetStage}): ${formatRivalLabel(run.rivalTarget)}`
      : '';
  }
}

function renderBetweenNextOpponent(
  run: RunState,
  opp: ReturnType<typeof getStageOpponent>,
): void {
  const nameEl = document.getElementById('next-boss-name');
  const detailsEl = document.getElementById('next-boss-details');
  const summaryEl = document.getElementById('next-boss-summary');
  const epitaphEl = document.getElementById('next-boss-epitaph');
  const nextBtn = document.getElementById('btn-next-stage');

  renderBossPortrait(document.getElementById('next-boss-avatar'), opp.boss.id);
  if (nameEl) nameEl.textContent = opp.boss.name;
  if (detailsEl) {
    const sideLabel =
      opp.playerColor === 'w' ? 'You play White' : 'You play Black';
    const ascended = opp.isAscended ? ` · Ascended +${opp.ascensionTier}` : '';
    detailsEl.textContent = `Stage ${run.currentStage} · ${sideLabel}${ascended}`;
  }
  if (summaryEl) summaryEl.textContent = opp.boss.summary;
  if (epitaphEl) {
    epitaphEl.textContent = formatEpitaph(run.nextStageEpitaph, opp.boss.name);
  }
  if (nextBtn) {
    nextBtn.textContent = `⚔️ Fight ${opp.boss.name} (Stage ${run.currentStage})`;
  }
}

function renderFinishedSummary(run: RunState): void {
  const titleEl = document.getElementById('finish-title');
  const bestEl = document.getElementById('finish-best');
  const summaryEl = document.getElementById('finish-summary');
  const huntEl = document.getElementById('finish-hunt');
  const cardEl = document.getElementById('finish-card');
  renderOutcomeQuote('finish-outcome-quote');

  if (titleEl) titleEl.textContent = lastOutcomeText || 'Gauntlet Complete';
  bestEl?.classList.toggle('hidden', !run.isNewDailyBest);
  if (summaryEl) {
    const rankStr = run.dailyRank ? ` · Rank #${run.dailyRank} today` : '';
    const star = run.firstTry ? ' · ⭐ First Try' : '';
    summaryEl.textContent = `${run.wins} ${run.wins === 1 ? 'Win' : 'Wins'} (${run.totalTurns} turns)${rankStr}${star}`;
  }
  if (huntEl && dailyInfo) {
    const badgePart = dailyInfo.communityHuntBadge
      ? ` · ${dailyInfo.communityHuntBadge}`
      : '';
    huntEl.textContent = `Community Hunt: ${dailyInfo.communityHuntCount} / ${dailyInfo.communityHuntTarget} defeated ${dailyInfo.dailyBoss.name} today${badgePart}`;
  }
  if (cardEl) {
    cardEl.textContent = run.shareCardText ?? '';
  }
}

function renderOutcomeQuote(id: string): void {
  const quote = document.getElementById(id);
  if (!quote) return;
  const show = !!lastOutcomeQuote && isCharacterVoiceEnabled();
  quote.textContent = show ? `“${lastOutcomeQuote}”` : '';
  quote.classList.toggle('hidden', !show);
}

function renderFinishedGuestBox(run: RunState): void {
  const nickBox = document.getElementById('guest-nick-box');
  const nickInput = document.getElementById(
    'guest-nick-input',
  ) as HTMLInputElement | null;
  if (!nickBox || !nickInput) return;
  nickBox.classList.toggle('hidden', !run.isGuest);
  if (run.isGuest && !nickInput.value) {
    nickInput.value = getGuestNickname();
  }
}

function renderFinished(run: RunState): void {
  renderFinishedSummary(run);
  renderFinishedGuestBox(run);
}

function formatEpitaph(
  epitaph: StageEpitaph | undefined,
  bossName: string,
): string {
  if (!epitaph || epitaph.losses === 0) {
    return `No players have fallen to ${bossName} yet today — set the pace!`;
  }
  const base = `${epitaph.eliminationRatePct}% of runs ended at ${bossName} today (${epitaph.losses} defeated)`;
  if (epitaph.lastFallenUser) {
    return `${base} · Last fallen: ${epitaph.lastFallenUser} (${epitaph.lastFallenTurns ?? 0}t)`;
  }
  return base;
}

async function handleStartOrAdvance(forceNew: boolean): Promise<boolean> {
  if (isSubmitting) return false;
  stopCharacterVoice();
  isSubmitting = true;
  try {
    const requestStartedAt = performance.now();
    const rsp = await postJson<StartRunRsp>(Endpoint.StartRun, {
      guestId: getOrCreateGuestId(),
      ...(getGuestNickname() ? { guestNickname: getGuestNickname() } : {}),
      forceNew,
    });
    lastOutcomeText = '';
    lastOutcomeQuote = '';
    playSoundCue('dice_roll');
    await applyStartResponse(rsp, requestStartedAt);
    return true;
  } catch (err) {
    isSubmitting = false;
    console.error('Failed to start/advance run', err);
    return false;
  }
}

async function handlePause(): Promise<void> {
  if (!currentRun || isSubmitting) return;
  isSubmitting = true;
  try {
    const rsp = await postJson<PauseRunRsp>(Endpoint.PauseRun, {
      guestId: getOrCreateGuestId(),
      runId: currentRun.runId,
    });
    currentRun = rsp.run;
    document.getElementById('pause-note')?.classList.remove('hidden');
  } catch (err) {
    console.error('Pause failed', err);
  } finally {
    isSubmitting = false;
  }
}

async function handleResign(): Promise<void> {
  if (currentRun?.status !== 'in_game' || isSubmitting) return;
  isSubmitting = true;
  try {
    const rsp = await postJson<ResignRunRsp>(Endpoint.ResignRun, {
      guestId: getOrCreateGuestId(),
      runId: currentRun.runId,
    });
    lastOutcomeText = 'You resigned';
    isSubmitting = false;
    applyLossWithVoice(rsp.run);
  } catch (err) {
    isSubmitting = false;
    if (await reconcileRunFromServer()) return;
    const feedback = document.getElementById('run-feedback');
    if (feedback) {
      feedback.textContent = 'Could not resign. Try again.';
      feedback.classList.remove('hidden');
    }
    console.error('Failed to resign', err);
  }
}

function applyLossWithVoice(run: RunState, serverNowMs?: number): void {
  const bossId = currentRun?.activeGame?.opponent.boss.id;
  lastOutcomeQuote =
    bossId && isCharacterVoiceEnabled()
      ? pickCharacterLine(bossId, 'win').text
      : '';
  applyRunUpdate(run, serverNowMs);
  if (bossId) playCharacterVoice(bossId, 'win', lastOutcomeQuote);
}

async function handleCopyShare(): Promise<void> {
  const text = currentRun?.shareCardText ?? '';
  const fb = document.getElementById('share-feedback');
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    if (fb) fb.textContent = 'Copied spoiler-free card to clipboard!';
  } catch {
    if (fb) fb.textContent = 'Copy from the box above to share.';
  }
}

async function handlePostComment(): Promise<void> {
  if (!currentRun || isSubmitting) return;
  const fb = document.getElementById('share-feedback');
  isSubmitting = true;
  try {
    const rsp = await postJson<ShareCommentRsp>(Endpoint.ShareComment, {
      guestId: getOrCreateGuestId(),
      runId: currentRun.runId,
    });
    if (fb) {
      fb.textContent = rsp.posted
        ? 'Posted your run card in the scores thread.'
        : (rsp.reason ?? 'Could not post comment directly.');
    }
  } catch {
    if (fb) fb.textContent = 'Comment failed — copy the card above instead.';
  } finally {
    isSubmitting = false;
  }
}

async function openLeaderboards(
  dialog: HTMLDialogElement | null,
): Promise<void> {
  if (!dialog) return;
  leaderboardLoadError = false;
  dialog.showModal();
  try {
    const guestId = getOrCreateGuestId();
    const rsp = await fetch(
      `/${Endpoint.GetLeaderboards}?guestId=${encodeURIComponent(guestId)}`,
    );
    if (!rsp.ok) {
      leaderboardLoadError = true;
      renderLeaderboardTable();
      return;
    }
    cachedLeaderboards = (await rsp.json()) as LeaderboardsBundle;
    renderLeaderboardTable();
  } catch (err) {
    console.warn('Could not load leaderboards', err);
    leaderboardLoadError = true;
    renderLeaderboardTable();
  }
}

function renderLeaderboardTable(): void {
  const tbody = document.getElementById('lb-body');
  if (!tbody) return;
  tbody.replaceChildren();

  const entries: readonly LeaderboardEntry[] = cachedLeaderboards
    ? cachedLeaderboards[activeLbPeriod]
    : [];

  if (entries.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.textContent = leaderboardLoadError
      ? 'Could not load leaderboards right now.'
      : 'No scores recorded for this period yet.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  entries.forEach((entry, idx) => {
    const tr = document.createElement('tr');
    if (entry.isViewer) {
      tr.className = 'me';
    }
    const c1 = document.createElement('td');
    c1.textContent = `#${idx + 1}`;
    const c2 = document.createElement('td');
    c2.textContent = `${entry.username}${entry.firstTry ? ' ⭐' : ''}`;
    const c3 = document.createElement('td');
    c3.textContent = String(entry.wins);
    const c4 = document.createElement('td');
    c4.textContent = `${entry.totalTurns}t`;
    tr.append(c1, c2, c3, c4);
    tbody.appendChild(tr);
  });
}

function tickLiveTimers(): void {
  tickUtcResetBanner();
  updateClockDisplay();
}

function tickUtcResetBanner(): void {
  if (!currentRun) return;
  const estimatedNowMs = currentEstimatedServerNowMs();
  const nextLabel = formatUtcResetCountdown(
    msUntilNextUtcMidnight(estimatedNowMs),
  );
  if (nextLabel !== lastRenderedResetIn) {
    updateHeaderResetCountdown();
  }
  if (
    dailyInfo &&
    utcDayKey(estimatedNowMs) !== dailyInfo.dayKey &&
    !dayRolloverRefreshInFlight
  ) {
    dayRolloverRefreshInFlight = true;
    void refreshDailyPreviewState()
      .then(() => {
        if (currentRun) updateHeaderResetCountdown();
      })
      .catch(() => undefined)
      .finally(() => {
        dayRolloverRefreshInFlight = false;
      });
  }
}

function syncRunClock(run: RunState, serverNowMs?: number): void {
  clockGame = run.activeGame;
  clockBasePerfMs = performance.now();

  if (typeof serverNowMs === 'number') {
    serverClockOffsetMs = serverNowMs - Date.now();
  }

  clockElapsedAtSyncMs = clockGame
    ? (serverNowMs ?? run.updatedAtMs) - clockGame.turnStartedAtMs
    : 0;
}

function beginPlayerClock(): void {
  const run = currentRun;
  const active = run?.activeGame;
  const waitingMs = -(
    clockElapsedAtSyncMs +
    performance.now() -
    clockBasePerfMs
  );
  if (!run || !active || waitingMs <= 0) return;

  const epoch = runUpdateEpoch;
  const request: BeginTurnClockReq = {
    guestId: getOrCreateGuestId(),
    runId: run.runId,
    gameInstanceId: active.gameInstanceId,
    plyNumber: active.plyNumber,
  };
  const acknowledge = () =>
    postJson<BeginTurnClockRsp>(
      Endpoint.BeginTurnClock,
      request,
      AbortSignal.timeout(1_000),
    );
  clockStartRequest = acknowledge()
    .catch((err) => {
      if (epoch !== runUpdateEpoch) throw err;
      // The server may have started the clock before the response was lost.
      // A repeated acknowledgement returns that same authoritative start.
      return acknowledge();
    })
    .then((clock) => {
      if (epoch !== runUpdateEpoch) return;
      currentRun = {
        ...run,
        revision: clock.revision,
        activeGame: { ...active, turnStartedAtMs: clock.turnStartedAtMs },
      };
      syncRunClock(currentRun, clock.serverNowMs);
      updateClockDisplay();
    })
    .catch((err) => {
      if (epoch === runUpdateEpoch) {
        console.warn('Unable to synchronize the player clock', err);
      }
    });
}

function updateClockDisplay(): void {
  const active = clockGame;
  if (!active) return;
  const elapsedMs = Math.max(
    0,
    clockElapsedAtSyncMs + performance.now() - clockBasePerfMs,
  );
  const remainingMs = Math.max(0, active.playerRemainingMs - elapsedMs);

  const playerClockEl = document.getElementById('player-clock');
  if (playerClockEl) {
    playerClockEl.textContent = formatClock(remainingMs);
    playerClockEl.classList.toggle('low', remainingMs < 15_000);
  }
  if (remainingMs === 0 && !isSubmitting && !autoTimeoutTriggered) {
    autoTimeoutTriggered = true;
    const expectedEpoch = runUpdateEpoch;
    void refreshDailyPreviewState()
      .then((preview) => {
        if (expectedEpoch !== runUpdateEpoch) return;
        const serverRun = preview?.activeRun;
        if (
          serverRun &&
          currentRun &&
          (serverRun.runId !== currentRun.runId ||
            serverRun.revision > currentRun.revision ||
            serverRun.status === 'finished')
        ) {
          if (serverRun.status === 'finished') {
            playSoundCue('game_loss');
            lastOutcomeText = 'Time Expired!';
            applyLossWithVoice(serverRun, preview?.serverNowMs);
          } else {
            applyRunUpdate(serverRun, preview?.serverNowMs);
          }
          return;
        }
        autoTimeoutTriggered = false;
      })
      .catch(() => {
        autoTimeoutTriggered = false;
      });
  }
}

function formatClock(ms: number): string {
  const totalSec = Math.ceil(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function describePiece(symbol: string): string {
  const side = symbol === symbol.toUpperCase() ? 'White' : 'Black';
  const pieceKey = symbol.toUpperCase() as DiePiece;
  const label = DIE_METADATA[pieceKey]?.label ?? 'Piece';
  return `${side} ${label}`;
}

async function postJson<T>(
  endpoint: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const rsp = await fetch(`/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!rsp.ok) {
    throw new Error(`HTTP ${rsp.status}`);
  }
  return (await rsp.json()) as T;
}

await init();
