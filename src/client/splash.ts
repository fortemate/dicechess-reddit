import { requestExpandedMode } from '@devvit/web/client';
import {
  Endpoint,
  type GetDailyStateRsp,
  type LeaderboardEntry,
} from '../shared/api.ts';
import {
  formatUtcResetCountdown,
  getStageOpponent,
  msUntilNextUtcMidnight,
  utcDayKey,
  type DailyOpeningRoll,
} from '../shared/daily.ts';
import { renderBossPortrait } from './avatars.ts';
import { createDie } from './dice.ts';
import { getOrCreateGuestId } from './guest.ts';

let splashServerOffsetMs = 0;
let lastSplashData: GetDailyStateRsp | null = null;
let splashRolloverInFlight = false;

async function fetchSplashState(guestId: string): Promise<void> {
  const rsp = await fetch(
    `/${Endpoint.GetDailyState}?guestId=${encodeURIComponent(guestId)}`,
  );
  if (!rsp.ok) return;
  const data = (await rsp.json()) as GetDailyStateRsp;
  renderSplash(data);
}

async function initSplash(): Promise<void> {
  const startBtn = document.getElementById(
    'start-btn',
  ) as HTMLButtonElement | null;
  if (startBtn) {
    startBtn.addEventListener('click', (ev) => {
      void launchExpandedGame(ev);
    });
  }

  const guestId = getOrCreateGuestId();
  try {
    await fetchSplashState(guestId);
  } catch (err) {
    console.warn('Unable to load daily preview state', err);
  }

  window.setInterval(() => {
    tickSplashCountdown(guestId);
  }, 15_000);
}

function tickSplashCountdown(guestId: string): void {
  if (!lastSplashData) return;
  const estimatedNowMs = Date.now() + splashServerOffsetMs;
  renderSplashStatusText(lastSplashData, estimatedNowMs);

  if (
    utcDayKey(estimatedNowMs) !== lastSplashData.dayKey &&
    !splashRolloverInFlight
  ) {
    splashRolloverInFlight = true;
    void fetchSplashState(guestId)
      .catch(() => undefined)
      .finally(() => {
        splashRolloverInFlight = false;
      });
  }
}

async function launchExpandedGame(ev: MouseEvent): Promise<void> {
  try {
    await requestExpandedMode(ev, 'game');
  } catch {
    // Allow standalone testing directly at /game.html outside the Reddit host runtime.
    window.location.assign('/game.html');
  }
}

function renderSplash(data: GetDailyStateRsp): void {
  lastSplashData = data;
  splashServerOffsetMs = data.serverNowMs - Date.now();
  renderSplashHeader(data);
  renderSplashOpeningDice(data.openingRoll);
  renderSplashCommunityHunt(data);
  renderSplashLeaders(data.topLeaders);
  renderSplashActionCta(data);
}

function renderSplashHeader(data: GetDailyStateRsp): void {
  const theme = document.getElementById('daily-theme');
  if (theme) theme.textContent = data.themeName;
  renderSplashStatusText(data, data.serverNowMs);
}

function renderSplashStatusText(
  data: GetDailyStateRsp,
  estimatedNowMs: number,
): void {
  const statusEl = document.getElementById('player-status');
  if (!statusEl) return;
  const resetIn = formatUtcResetCountdown(
    msUntilNextUtcMidnight(estimatedNowMs),
  );
  const rival = data.rivalTarget;
  const target = rival ? ` · Rival: #${rival.rank} ${rival.username}` : '';
  statusEl.textContent = `New roll in ${resetIn}${target}`;
}

function renderSplashOpeningDice(openingRoll: DailyOpeningRoll): void {
  const diceRow = document.getElementById('dice-row');
  if (!diceRow) return;
  diceRow.replaceChildren(...openingRoll.map((face) => createDie(face, 'w')));
}

function renderSplashCommunityHunt(data: GetDailyStateRsp): void {
  const avatarEl = document.getElementById('boss-avatar');
  const huntLabelEl = document.getElementById('hunt-label');
  const huntFillEl = document.getElementById('hunt-fill');
  const huntBadgeEl = document.getElementById('hunt-badge');

  renderBossPortrait(avatarEl, data.dailyBoss.id);
  if (huntLabelEl) {
    huntLabelEl.textContent = `${data.communityHuntCount}/${data.communityHuntTarget} beat ${data.dailyBoss.name}`;
  }
  if (huntFillEl) {
    const pct = Math.min(
      100,
      Math.round(
        (data.communityHuntCount / Math.max(1, data.communityHuntTarget)) * 100,
      ),
    );
    huntFillEl.style.width = `${pct}%`;
  }
  if (huntBadgeEl) {
    huntBadgeEl.classList.toggle('hidden', !data.communityHuntBadge);
    huntBadgeEl.textContent = data.communityHuntBadge ?? '';
  }
}

function renderSplashLeaders(topLeaders: readonly LeaderboardEntry[]): void {
  const leadersList = document.getElementById('leaders-list');
  if (!leadersList) return;
  leadersList.replaceChildren();
  if (topLeaders.length === 0) {
    const li = document.createElement('li');
    li.className = 'leader-item';
    li.textContent = 'First place is open.';
    leadersList.appendChild(li);
    return;
  }

  topLeaders.forEach((entry, index) => {
    const li = document.createElement('li');
    li.className = 'leader-item';
    const left = document.createElement('span');
    const star = entry.firstTry ? ' ⭐' : '';
    left.textContent = `#${index + 1} ${entry.username}${star}`;
    const score = document.createElement('span');
    score.className = 'leader-score';
    const shortScore = document.createElement('span');
    shortScore.textContent = `${entry.wins}W`;
    shortScore.setAttribute('aria-hidden', 'true');
    const scoreDetails = document.createElement('span');
    scoreDetails.className = 'visually-hidden';
    const wins = entry.wins === 1 ? 'win' : 'wins';
    const turns = entry.totalTurns === 1 ? 'turn' : 'turns';
    scoreDetails.textContent = `${entry.wins} ${wins} in ${entry.totalTurns} ${turns}`;
    score.append(shortScore, scoreDetails);
    li.append(left, score);
    leadersList.appendChild(li);
  });
}

function renderSplashActionCta(data: GetDailyStateRsp): void {
  const startBtn = document.getElementById('start-btn');
  if (!startBtn) return;
  if (data.activeRun && data.activeRun.status !== 'finished') {
    const opp = getStageOpponent(data.activeRun.currentStage);
    startBtn.textContent =
      data.activeRun.status === 'in_game'
        ? `Resume against ${opp.boss.name}`
        : `Face ${opp.boss.name} next`;
    return;
  }
  startBtn.textContent =
    data.attemptsToday === 0 ? "Play today's gauntlet" : 'Play another attempt';
}

await initSplash();
