# Spitzli Cloud promo

English, 45 seconds, 128 BPM. The motion graphics illustrate CLI commands
and infrastructure. They do not capture a live deployment.

Run `bun install --frozen-lockfile` from the repository root. From
`apps/video`, with FFmpeg and ffprobe on PATH:

- `bun run check` checks TypeScript.
- `bun run prepare-assets` synthesizes the score and mixes in an existing
  `out/voice.wav` if present.
- `bun run studio` opens Remotion Studio.
- `bun run preview` renders 1080p60. `bun run master` renders 2160p60.
  Both write to `out/` and work without ElevenLabs credentials.

## Optional narration

Keep ELEVENLABS_API_KEY in the ignored `voice/.env` file. Remotion can expose
variables from the app's top-level .env to the browser. For a fresh setup
run `npx -y @elevenlabs/cli@latest onboard init` from the voice directory.

Only `bun run voice` requests speech and spends credits. It caches the takes
by voice and request content under `out/takes/`. Review the English script
in `voice/generate.ts` before generating. Render again to use the new mix.
Move `out/voice.wav` aside to restore the instrumental version.
