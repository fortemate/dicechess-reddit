import {
  BOT_REPLAY_GAP_MS,
  BOT_REPLAY_ROLL_MS,
  BOT_REPLAY_SLIDE_MS,
} from '../shared/bot-replay.ts';
import type { BoardMotionStep, Side } from '../shared/engine.ts';
import { PIECE_IMAGES } from './pieces.ts';

const FILES = 'abcdefgh';
const PLAYER_SLIDE_MS = 220;

interface BotMotion {
  readonly onRoll: () => void;
  readonly onMove: (index: number) => void;
}

type PieceSlide = { img: HTMLImageElement; x: number; y: number };

let motion:
  | {
      controller: AbortController;
      board: HTMLElement;
      layer: HTMLElement | undefined;
      finished: Promise<void>;
    }
  | undefined;

export function stopBoardMotion(): void {
  const active = motion;
  if (!active) return;
  motion = undefined;
  active.controller.abort();
  active.layer?.remove();
  active.board.classList.remove('animating');
}

export function boardMotionFinished(): Promise<void> | undefined {
  return motion?.finished;
}

export function animateBoardMoves(
  steps: readonly BoardMotionStep[],
  side: Side,
  bot?: BotMotion,
): Promise<void> | undefined {
  stopBoardMotion();
  const board = document.getElementById('board');
  if (!board?.parentElement || document.hidden) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const slides =
    steps.length > 0 &&
    !reducedMotion.matches &&
    typeof board.animate === 'function';
  if (!slides && !bot) return;

  const controller = new AbortController();
  const { signal } = controller;
  const layer = slides ? document.createElement('div') : undefined;
  if (layer) {
    layer.className = 'board-motion';
    layer.setAttribute('aria-hidden', 'true');
    board.parentElement.append(layer);
    board.classList.add('animating');
  }
  reducedMotion.addEventListener('change', stopBoardMotion, { signal });
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.hidden) stopBoardMotion();
    },
    { signal },
  );

  const playback = layer
    ? playSteps(layer, side, steps, bot, signal)
    : playStaticRoll(bot!, steps.length, signal);
  const finished = playback
    .catch((err) => console.warn('Board animation failed', err))
    .finally(() => {
      if (motion?.controller === controller) stopBoardMotion();
    });
  motion = { controller, board, layer, finished };
  return finished;
}

function playSteps(
  layer: HTMLElement,
  side: Side,
  steps: readonly BoardMotionStep[],
  bot: BotMotion | undefined,
  signal: AbortSignal,
): Promise<void> {
  const durationMs = bot ? BOT_REPLAY_SLIDE_MS : PLAYER_SLIDE_MS;
  return steps.reduce(
    (previous, step, index) =>
      previous.then(async () => {
        if (signal.aborted) return;
        const slides = renderStep(layer, side, step);
        if (bot) {
          if (index === 0) bot.onRoll();
          await waitForPause(
            signal,
            index === 0 ? BOT_REPLAY_ROLL_MS : BOT_REPLAY_GAP_MS,
          );
          if (signal.aborted) return;
          bot.onMove(index);
        }
        return playSlides(slides, durationMs, signal);
      }),
    Promise.resolve(),
  );
}

async function playStaticRoll(
  bot: BotMotion,
  stepCount: number,
  signal: AbortSignal,
): Promise<void> {
  bot.onRoll();
  await waitForPause(signal, BOT_REPLAY_ROLL_MS);
  if (signal.aborted || stepCount === 0) return;
  bot.onMove(stepCount - 1);
  await waitForPause(signal, BOT_REPLAY_GAP_MS);
}

function waitForPause(signal: AbortSignal, delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function renderStep(
  layer: HTMLElement,
  side: Side,
  step: BoardMotionStep,
): PieceSlide[] {
  const destinations = slideDestinations(step);
  const sprites = document.createDocumentFragment();
  const slides: PieceSlide[] = [];
  for (const [square, piece] of step.before) {
    const src = PIECE_IMAGES[piece];
    if (!src) continue;
    const [x, y] = coordinates(square, side);
    const img = document.createElement('img');
    img.src = src;
    img.alt = '';
    img.style.left = `${x * 12.5}%`;
    img.style.top = `${y * 12.5}%`;
    sprites.append(img);
    const to = destinations.get(square);
    if (to) {
      const [toX, toY] = coordinates(to, side);
      img.className = 'sliding-piece';
      slides.push({ img, x: toX - x, y: toY - y });
    }
  }
  layer.replaceChildren(sprites);
  return slides;
}

async function playSlides(
  slides: readonly PieceSlide[],
  durationMs: number,
  signal: AbortSignal,
): Promise<void> {
  const animations = slides.map(({ img, x, y }) =>
    img.animate(
      [
        { transform: 'translate(0, 0)' },
        { transform: `translate(${x * 100}%, ${y * 100}%)` },
      ],
      {
        duration: durationMs,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'forwards',
      },
    ),
  );
  const cancel = () => animations.forEach((animation) => animation.cancel());
  signal.addEventListener('abort', cancel, { once: true });
  await Promise.allSettled(animations.map((animation) => animation.finished));
  signal.removeEventListener('abort', cancel);
}

function coordinates(square: string, side: Side): [number, number] {
  const file = FILES.indexOf(square.charAt(0));
  const rank = Number(square.charAt(1));
  return side === 'w' ? [file, 8 - rank] : [7 - file, rank - 1];
}

function slideDestinations(step: BoardMotionStep): Map<string, string> {
  const from = step.move.slice(0, 2);
  const to = step.move.slice(2, 4);
  const destinations = new Map([[from, to]]);
  const fromFile = FILES.indexOf(from.charAt(0));
  const toFile = FILES.indexOf(to.charAt(0));
  const rank = from.charAt(1);
  if (
    step.before.get(from)?.toLowerCase() === 'k' &&
    rank === to.charAt(1) &&
    Math.abs(toFile - fromFile) === 2
  ) {
    const rookFile = toFile > fromFile ? 'h' : 'a';
    destinations.set(
      `${rookFile}${rank}`,
      `${FILES.charAt((toFile + fromFile) / 2)}${rank}`,
    );
  }
  return destinations;
}
