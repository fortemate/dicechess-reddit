import type { BossId } from './daily.ts';
import type { DialogueEvent } from './dialogue.ts';

export type CharacterVoicePack = Partial<
  Record<BossId, Partial<Record<DialogueEvent, readonly string[]>>>
>;

// A build with licensed recordings supplies the transcripts in clip order.
// Each corresponding file is served as voices/<boss>_<event>_<index>.mp3.
export const CHARACTER_VOICE_LINES: CharacterVoicePack = {};
