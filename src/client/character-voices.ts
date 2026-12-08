import type { BossId } from '../shared/daily.ts';
import type { DialogueEvent } from '../shared/dialogue.ts';
import { CHARACTER_VOICE_LINES } from '../shared/voice-lines.ts';
import { getAudioContext, isSoundMuted } from './audio.ts';

const VOICES_KEY = 'dicechess_daily_voices_enabled';
const MAX_PLAYBACK_DELAY_MS = 1500;
const CLIP_FETCH_TIMEOUT_MS = 5000;
const buffers = new Map<string, Promise<AudioBuffer | undefined>>();
let playing: AudioBufferSourceNode | undefined;
let playbackRequest = 0;
let enabled = hasCharacterVoices() && readVoicePreference();

function readVoicePreference(): boolean {
  try {
    return window.localStorage.getItem(VOICES_KEY) === '1';
  } catch {
    return false;
  }
}

export function hasCharacterVoices(): boolean {
  return Object.keys(CHARACTER_VOICE_LINES).length > 0;
}

export function isCharacterVoiceEnabled(): boolean {
  return enabled;
}

export function setCharacterVoiceEnabled(value: boolean): void {
  enabled = value;
  if (!enabled) stopCharacterVoice();
  try {
    window.localStorage.setItem(VOICES_KEY, enabled ? '1' : '0');
  } catch {
    // Keep the preference for this game when storage is unavailable.
  }
}

function canPlayVoices(): boolean {
  return enabled && !isSoundMuted() && !document.hidden;
}

function voiceContext(): AudioContext | null {
  if (!canPlayVoices() || navigator.userActivation?.hasBeenActive === false) {
    return null;
  }
  try {
    return getAudioContext();
  } catch {
    return null;
  }
}

function loadBuffer(
  context: AudioContext,
  path: string,
): Promise<AudioBuffer | undefined> {
  const cached = buffers.get(path);
  if (cached) return cached;

  const request = fetch(path, {
    signal: AbortSignal.timeout?.(CLIP_FETCH_TIMEOUT_MS) ?? null,
  })
    .then(async (response) => {
      if (!response.ok) return undefined;
      return context.decodeAudioData(await response.arrayBuffer());
    })
    .catch(() => undefined)
    .then((buffer) => {
      if (!buffer) buffers.delete(path);
      return buffer;
    });
  buffers.set(path, request);
  return request;
}

export function preloadCharacterVoices(bossId: BossId): void {
  const context = voiceContext();
  const events = CHARACTER_VOICE_LINES[bossId];
  if (!context || !events) return;

  for (const lines of Object.values(events)) {
    for (const line of lines) {
      void loadBuffer(context, line.path);
    }
  }
}

export function stopCharacterVoice(): void {
  playbackRequest += 1;
  playing?.stop();
  playing = undefined;
}

export function playCharacterVoice(
  bossId: BossId,
  event: DialogueEvent,
  text: string | undefined,
): boolean {
  stopCharacterVoice();
  const line = CHARACTER_VOICE_LINES[bossId]?.[event]?.find(
    (candidate) => candidate.text === text,
  );
  if (!line) return false;
  const context = voiceContext();
  if (!context) return false;

  const request = playbackRequest;
  const deadline = performance.now() + MAX_PLAYBACK_DELAY_MS;
  const ready = context.state === 'running' ? undefined : context.resume();
  void Promise.all([loadBuffer(context, line.path), ready])
    .then(([buffer]) => {
      if (
        !buffer ||
        request !== playbackRequest ||
        !canPlayVoices() ||
        performance.now() > deadline ||
        context.state !== 'running'
      ) {
        return;
      }

      const source = context.createBufferSource();
      const volume = context.createGain();
      volume.gain.value = 0.65;
      source.buffer = buffer;
      source.connect(volume);
      volume.connect(context.destination);
      source.onended = () => {
        if (playing === source) playing = undefined;
        source.disconnect();
        volume.disconnect();
      };
      source.start();
      playing = source;
    })
    .catch(() => undefined);
  return true;
}
