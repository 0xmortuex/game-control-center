# The Vex bridge (GCC writes, Vex reads)

GCC writes one small file for the Vex browser: `%APPDATA%\game-control-center\vex-bridge.json`
(`<data dir>\vex-bridge.json`; `GCC_DATA_DIR` moves it with everything else). The contract (version 1)
is in the Vex repository, `docs/gcc-bridge.md`. Code: `src/main/vexbridge/writer.ts`.

- It says which game GCC is handling (`game.name`, `game.exe`, `running`). The game is the newest active
  play session. Nothing here reads, signals or touches a game or any other process.
- Written atomically (a temp file beside it, then a rename), at most once a second, and only when its
  words changed. While a game runs it is refreshed every 30 s, so Vex (which calls a file older than
  2 minutes "GCC is not running") never mistakes a running game for a crash.
- When the game ends, one last write says `game: null`; after that nothing is written and the file ages out.
  On quit, the last word is written at once.
- Not written in safe mode.
- `profile` is the name of the scene that is on (GCC's scenes: Competitive, Quiet ...), or left out when none is. It is
  written when a scene goes on or off, never guessed.
- `streamer`, `capture`, `clipsDir` and `recentClips` are optional in the contract. GCC has no source for them today
  (it does not detect streaming, does not record, and has no clips folder), so they are left out rather than guessed.
  A running OBS or similar program is not proof that the screen is shared or that GCC is recording. The writer already
  accepts and validates them (absolute `clipsDir`, at most 50 clips, `file` a name not a path) for when GCC has one.
- A failed write is reported through GCC's error list and tried again at the next change.

Tests: `tests/vexbridge-writer.test.ts` (temp folder, fake clock).
