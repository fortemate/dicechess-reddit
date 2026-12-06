import type { BossId } from '../shared/daily.ts';

export function renderBossPortrait(
  element: HTMLElement | null,
  bossId: BossId,
): void {
  if (element) element.dataset.bossPortrait = bossId;
}
