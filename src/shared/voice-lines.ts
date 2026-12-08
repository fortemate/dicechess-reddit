import type { BossId } from './daily.ts';
import type { DialogueEvent } from './dialogue.ts';

interface RecordedLine {
  readonly text: string;
  readonly path: string;
}

type CharacterVoicePack = Partial<
  Record<BossId, Partial<Record<DialogueEvent, readonly RecordedLine[]>>>
>;

// App builds provide the same catalogue to the server and client. Tests can
// import this module directly from TypeScript with the regular text-only pool.
export const CHARACTER_VOICE_LINES: CharacterVoicePack =
  (globalThis as { __CHARACTER_VOICE_LINES__?: CharacterVoicePack })
    .__CHARACTER_VOICE_LINES__ ?? {};
