import type { BossId } from './daily.ts';
import type { DialogueEvent } from './dialogue.ts';

export type CharacterVoicePack = Partial<
  Record<BossId, Partial<Record<DialogueEvent, readonly string[]>>>
>;

// App builds provide the same catalogue to the server and client. Tests can
// import this module directly from TypeScript with the regular text-only pool.
declare const __CHARACTER_VOICE_LINES__: CharacterVoicePack | undefined;

export const CHARACTER_VOICE_LINES: CharacterVoicePack =
  typeof __CHARACTER_VOICE_LINES__ === 'undefined'
    ? {}
    : __CHARACTER_VOICE_LINES__;
