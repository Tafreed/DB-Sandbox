@AGENTS.md

# Gemini (Google Antigravity) notes

The project guide is `AGENTS.md`, imported above and shared with Claude Code. If the import above doesn't load, open `AGENTS.md` yourself before doing anything. Put project facts there, not here. Keep this file for things specific to Gemini.

- **Start of session:** read `docs/HANDOFF.md` (Protocol, In progress, Session log), then run `git status` and `git log --oneline -5`.
- **Files to leave alone:** files listed under "In progress" in HANDOFF may be in the middle of being written by Claude sessions. Don't edit them until they show up as finished in the log.
- **Claude-only things to skip:** don't try to republish the claude.ai artifact or use Claude skills such as `hyperframes`. If one of these is needed, write it under "Next" in HANDOFF so Claude picks it up.
- **The contract:** keep `backend/app/contract.py` and `frontend/src/types.ts` identical in shape. Run the checks in AGENTS.md "Commands" before you stop.
- **End of session:** follow the HANDOFF protocol. Append a log entry, update "Next", and commit with a Conventional Commits message (`feat:`, `fix:`, `docs:`, `chore:`…) with no attribution lines.
