# Ensemble

An AI agent app that gets tasks done across Gmail, Google Calendar, Drive, Docs and Sheets, for work and personal errands. It runs as a Claude artifact page, using the viewer's own claude.ai connectors.

- Live plan and a step-by-step trace of every app call
- Approval cards before anything is sent, booked, edited or deleted (three approval modes)
- Clarifying questions when a choice matters
- Editable memory, saved privately per user
- Activity log with undo for reversible actions
- One-click routines, schedulable to run in the background via the Claude Code connector
- Dictation in, read-aloud out

Everything is in `index.html`. It needs the Claude artifact runtime (`window.claude.use`) for Claude, connectors and storage; opened elsewhere it renders but can't run tasks.
