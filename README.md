# Dice Chess Daily (Reddit Devvit Web)

[![License: AGPL-3.0-only](https://img.shields.io/badge/License-AGPL--3.0--only-blue.svg)](LICENSE)

Three dice decide which pieces you can move. Capture the opposing king and see
how many challengers you can defeat in one run.

Dice Chess Daily brings Fortemate's
[Fire TV game](https://devpost.com/software/dice-chess-for-fire-tv) to a Reddit
Interactive Post. The Reddit version adds a shared daily opening roll, a
six-character survival ladder, daily ranks and rivals, a cooperative Ashby hunt,
and spoiler-free run cards for the post's score thread. It runs on
[Devvit Web](https://developers.reddit.com/) and Devvit Redis.

## How to Play

1. Tap **Play today's gauntlet** in the post to meet Rolly.
2. Select a highlighted piece and a marked destination. Each die shows a piece
   type you can move. While your turn is in progress, **Undo** reverses your
   last micro-move. The turn submits automatically once you've used all playable
   dice.
3. Capture the other king to win. After a match, face the next opponent or close
   the game and come back later. Your best run ranks for the day.

- **Daily Opening Roll (`P + 2` dice)**: On turn 1 of **both White and Black**,
  the dice pool guarantees a Pawn (`P`) plus two daily-fixed dice derived
  deterministically from the `00:00 UTC` date (`Knight's Charge`,
  `Iron Cavalry`, `Royal Surge`, etc.). From turn 2 onward, dice rolls are
  independent and random.
- **6-Character Boss Gauntlet & Ascended Mode**:
  1. **Rolly** (Forest Pixie) — `random-king-capture`
  2. **Grabby** (Treasure Goblin) — `greedy`
  3. **Rampage** (Little Imp) — `checkmate-aware`
  4. **Prowla** (Cat Sorceress) — `greedy-v2`
  5. **Thinkle** (Star Wizard) — `aggressive`
  6. **Ashby** (Mountain Dragon — Daily Boss) — server-configured Tactician with
     an `aggressive` fallback. Ashby opens as White from the opening book on
     Stage 6.
  7. **Stage 7+ (Ascended Gauntlet)**: Endless escalating stages until your
     first loss.
- **3+2 Time Control & Between-Game Pauses**: Your clock beside the dice starts
  at 3 minutes and gains 2 seconds after each completed turn. After the
  opponent's turn, your clock resumes once their move animation finishes. The
  clock keeps running server-side during your turn if you close the game. You
  may **pause freely between matches** on the stage-transition screen.
- **Attempts, Scoring & Leaderboards**:
  - Unlimited daily attempts (your best run counts); your first attempt each UTC
    day earns the **`⭐ First Try`** badge.
  - Score counts **Wins** before your first loss. A draw holds your current
    stage for a replay with your streak intact.
  - Tie-breakers: (1) fewer total turns across winning games, (2)
    `⭐ First Try`, (3) earlier completion timestamp.
  - **Day / Week / Month / Year** leaderboards aligned to `00:00 UTC`.
- **Reddit Community Features**:
  - **Live Feed Preview (`splash.html`)**: Shows today's `P + 2` roll, tiered
    Ashby Community Hunt progress (`5 / 15 / 30` players) with celebration
    badges, Top 3 daily streaks, UTC reset countdown, and context-aware
    Start/Resume button.
  - **Asynchronous Rivalry & Personal Bests**: Tracks your nearest daily rival
    above you on the leaderboard (`🎯 Beat #k`), marks their target stage on the
    ladder strip, and celebrates new daily personal records (`🏆`).
  - **Stage Epitaphs**: Displays the percentage of daily runs eliminated on the
    upcoming boss and the last fallen hero.
  - **Spoiler-Free Run Card**: Copy your score or choose to share it as a reply
    in the pinned scores thread when the post has one.

## Architecture

- `src/shared/` — Isomorphic rules & domain logic (`daily.ts`, `engine.ts`,
  `dialogue.ts`, `api.ts`)
- `src/server/` — Devvit Web CJS server (`server.ts`, `db.ts`) persisting runs,
  clocks, epitaphs, community hunt, and Day/Week/Month/Year leaderboards in
  `@devvit/web/server` Redis, plus standalone local dev server (`local-dev.ts`,
  `redis-mock.ts`)
- `src/client/` & `public/` — Mobile-first Custom Post Preview (`splash.html`,
  `splash.ts`) and interactive board & gauntlet views (`game.html`, `game.ts`,
  `avatars.ts`, `audio.ts`, `guest.ts`)
- `public/pieces/` — CC0-1.0 vector chess piece SVGs (RhosGFX)
- `public/boss-portraits.jpg` — original character portraits generated with
  OpenAI ImageGen for the Reddit version

See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for package and asset
notices.

## Local Development

```bash
mise install
mise exec -- npm ci
mise exec -- lefthook install
mise exec -- npm run check
```

To run the splash and full gauntlet locally without authenticating with Reddit
(`http://127.0.0.1:4173/splash.html` and `http://127.0.0.1:4173/game.html`):

```bash
mise exec -- npm run dev:local
```

### Optional character recordings

For builds with a licensed voice pack, put its transcript catalogue at
`.local/character-voices.json`, and put the clips and their license notices in
`public/voices/`. The JSON maps a character ID to event names and ordered
transcript arrays with unique strings per event. Supported events are `intro`,
`capture_heavy`, `win`, `loss`, and `draw`. Name the matching MP3s
`<character>_<event>_<index>.mp3` with indices starting at `1`. For example, the
first `intro` entry under `rolly` goes with `rolly_intro_1.mp3`.

Run the regular build or restart the local dev or playtest watcher after
changing the pack. The build checks that each transcript has a clip. The voice
toggle is off by default and appears in builds with a catalogue. Keep the
licensed files in the ignored directories above. See
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md#optional-character-recordings).

## License

Project-authored code and documentation are licensed under
**[AGPL-3.0-only](LICENSE)** (matching `dicechess-engine`). External
contributors sign [CLA.md](CLA.md).
