import { existsSync, readFileSync, statSync } from 'node:fs';
import { build, context } from 'esbuild';
import { GAUNTLET_LADDER } from '../src/shared/daily.ts';

const VOICED_EVENTS = new Set([
  'intro',
  'capture_heavy',
  'win',
  'loss',
  'draw',
]);
const BOSS_IDS = new Set(GAUNTLET_LADDER.map((boss) => boss.id));

function readVoiceCatalogue() {
  const filename = '.local/character-voices.json';
  if (!existsSync(filename)) return {};

  const catalogue = JSON.parse(readFileSync(filename, 'utf8'));
  if (!catalogue || typeof catalogue !== 'object' || Array.isArray(catalogue)) {
    throw new Error('Voice catalogue must map characters to event entries');
  }
  const voices = {};
  for (const [boss, events] of Object.entries(catalogue)) {
    if (!BOSS_IDS.has(boss))
      throw new Error(`Unknown voice character: ${boss}`);
    if (!events || typeof events !== 'object' || Array.isArray(events)) {
      throw new Error(`Invalid voice events for ${boss}`);
    }
    voices[boss] = {};
    for (const [event, lines] of Object.entries(events)) {
      if (
        !VOICED_EVENTS.has(event) ||
        !Array.isArray(lines) ||
        !lines.length ||
        !lines.every((line) => typeof line === 'string' && line.trim())
      ) {
        throw new Error(`Invalid voice entries for ${boss}/${event}`);
      }
      if (new Set(lines).size !== lines.length) {
        throw new Error(`Duplicate voice transcripts for ${boss}/${event}`);
      }

      voices[boss][event] = lines.map((text, index) => {
        const path = `./voices/${boss}_${event}_${index + 1}.mp3`;
        const file = statSync(`public/${path}`, { throwIfNoEntry: false });
        if (!file?.isFile() || !file.size) {
          throw new Error(`Missing or empty voice clip: ${path}`);
        }
        return { text, path };
      });
    }
  }
  return voices;
}

const targets = {
  client: {
    entryPoints: ['src/client/splash.ts', 'src/client/game.ts'],
    format: 'esm',
    outdir: 'public',
    platform: 'browser',
    loader: { '.svg': 'dataurl' },
  },
  server: {
    entryPoints: ['src/server/index.ts'],
    format: 'cjs',
    outfile: 'dist/server/index.cjs',
    platform: 'node',
  },
  local: {
    entryPoints: ['src/server/local-dev.ts'],
    format: 'esm',
    outfile: 'dist/local/dev.mjs',
    platform: 'node',
    packages: 'external',
  },
};

const [target, ...flags] = process.argv.slice(2);
if (!Object.hasOwn(targets, target))
  throw new Error(`Unknown build: ${target}`);

const options = {
  ...targets[target],
  bundle: true,
  logLevel: 'warning',
  target: 'es2023',
  sourcemap: 'linked',
  minify: flags.includes('--minify'),
  define: {
    'globalThis.__CHARACTER_VOICE_LINES__':
      JSON.stringify(readVoiceCatalogue()),
  },
};

if (flags.includes('--watch=forever')) {
  const watcher = await context(options);
  await watcher.watch();
} else {
  await build(options);
}
