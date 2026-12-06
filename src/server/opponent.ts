import { gunzipSync } from 'node:zlib';
import { settings } from '@devvit/web/server';
import { DiceChess } from '@fortemate/dicechess-engine';
import type { StageOpponent } from '../shared/daily.ts';

const ASHBY_OPENING_ALGORITHM = 'ashby-opening';
let registeredBook: string | undefined;

export async function registerAshbyOpeningBook(): Promise<boolean> {
  try {
    const packedBook = await settings.get<string>('ashbyOpeningBook');
    if (!packedBook) return false;
    if (packedBook === registeredBook) return true;

    const tsv = gunzipSync(Buffer.from(packedBook, 'base64'), {
      maxOutputLength: 16_384,
    }).toString('utf8');
    if (
      !DiceChess.registerOpeningBookBot(
        tsv,
        'aggressive',
        ASHBY_OPENING_ALGORITHM,
        'Ashby',
      )
    ) {
      console.warn('Ashby opening book registration failed');
      return false;
    }
    registeredBook = packedBook;
    return true;
  } catch {
    console.warn('Ashby opening book is unavailable');
    return false;
  }
}

export function opponentAlgorithm(
  opponent: StageOpponent,
  plyNumber: number,
  openingBookReady = false,
): string {
  return openingBookReady && opponent.stage === 6 && plyNumber === 1
    ? ASHBY_OPENING_ALGORITHM
    : opponent.boss.engineAlgorithm;
}
