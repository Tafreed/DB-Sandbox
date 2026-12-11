@AGENTS.md

# Claude Code notes

The project guide is `AGENTS.md`, imported above and shared with Gemini/Antigravity. Put project facts there, not here. Keep this file for things only Claude Code can do.

- **Memory:** Claude's own memory is invisible to Gemini. Anything the next agent needs goes in `docs/HANDOFF.md`, not only in memory.
- **Publish the artifact:** run `cd frontend && npm run build:single`, then use the artifacts `publish_files` tool with slug `6738feed-f297-4876-8eeb-6ef1c79ed7b2`, `index.html`, `favicon.svg` and `apple-touch-icon.png` from `frontend/dist-single/` and the current `base_version` (`get_artifact`). The video files are already in the artifact and are kept.
- **Parallel sessions:** parallel Claude sessions share this folder and commit nothing. List them in the HANDOFF "In progress" table so Gemini knows which files are busy.
- **HyperFrames videos** (parked; see `docs/BACKLOG.md`): use the `hyperframes` skills. The project lives in `~/Code/HyperframesVideo`.
