import { inflateRawSync } from 'node:zlib';
import { settings } from '@devvit/web/server';
import {
  DiceChess,
  type BotRegistry,
  type TacticianConfig,
} from '@fortemate/dicechess-engine';
import { STANDARD_START_FEN, type StageOpponent } from '../shared/daily.ts';

export interface OpponentBot {
  readonly algorithm: string;
  readonly registry?: BotRegistry;
}

interface AshbySettings {
  readonly ashbyOpeningBook?: string;
  readonly ashbyTacticianProfile?: string;
}

const ASHBY_TACTICIAN = 'ashby-tactician';
const ASHBY_OPENING = 'ashby-opening';
const BUILT_IN_BOTS = DiceChess.builtInBotRegistry();
const OPENING_POSITION_KEY = STANDARD_START_FEN.split(' ')
  .slice(0, 4)
  .join(' ');

let cachedProfile:
  | { readonly json: string; readonly registry: BotRegistry | undefined }
  | undefined;
let cachedBook:
  | {
      readonly packed: string;
      readonly base: BotRegistry;
      readonly registry: BotRegistry | undefined;
    }
  | undefined;

function tacticianRegistry(json: string): BotRegistry | undefined {
  if (cachedProfile?.json === json) return cachedProfile.registry;
  let registry: BotRegistry | undefined;
  try {
    registry = DiceChess.withTacticianBot(
      JSON.parse(json) as TacticianConfig,
      ASHBY_TACTICIAN,
      'Ashby',
      BUILT_IN_BOTS,
    );
  } catch {
    // Treat malformed settings as missing.
  }
  if (!registry) console.warn('Ashby Tactician profile is invalid');
  cachedProfile = { json, registry };
  return registry;
}

function openingRegistry(
  packed: string,
  bot: OpponentBot,
): BotRegistry | undefined {
  const base = bot.registry ?? BUILT_IN_BOTS;
  if (cachedBook?.packed === packed && cachedBook.base === base) {
    return cachedBook.registry;
  }

  let registry: BotRegistry | undefined;
  try {
    // The secret contains only dice and moves. The initial position is common to every row.
    const rows = inflateRawSync(Buffer.from(packed, 'base64'), {
      maxOutputLength: 16_384,
    }).toString('utf8');
    const tsv = rows
      .trim()
      .split('\n')
      .map((row) => OPENING_POSITION_KEY + ' ' + row)
      .join('\n');
    registry = DiceChess.withOpeningBookBot(
      tsv,
      bot.algorithm,
      ASHBY_OPENING,
      'Ashby',
      base,
    );
  } catch {
    // Treat malformed settings as missing.
  }
  if (!registry) console.warn('Ashby opening book is invalid');
  cachedBook = { packed, base, registry };
  return registry;
}

export async function selectOpponentBot(
  opponent: StageOpponent,
  plyNumber: number,
): Promise<OpponentBot> {
  const fallback = { algorithm: opponent.boss.engineAlgorithm };
  if (opponent.boss.id !== 'ashby') return fallback;

  let config: AshbySettings;
  try {
    config = await settings.getAll<AshbySettings>();
  } catch {
    console.warn('Ashby settings are unavailable');
    return fallback;
  }

  const profile = config.ashbyTacticianProfile;
  const tactics = profile ? tacticianRegistry(profile) : undefined;
  const bot = tactics
    ? { algorithm: ASHBY_TACTICIAN, registry: tactics }
    : fallback;
  const book = config.ashbyOpeningBook;
  if (opponent.stage !== 6 || plyNumber !== 1 || !book) return bot;

  const opening = openingRegistry(book, bot);
  return opening ? { algorithm: ASHBY_OPENING, registry: opening } : bot;
}
