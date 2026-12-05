# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.0] - 2026-12-05

### Fixed

- Aside 2.0 broke the inbox, threads, projects, routines, models, mark read, model changes and answers (`cannot read property 'list' of undefined`). Aside 2.0 runs every `aside repl` from the CLI as an incognito session, and those no longer get `aside.sessions` / `aside.projects` / `aside.routines` / `aside.settings`. The bridge now asks Aside's local daemon for that data. It signs in as a CLI client: the daemon's challenge is signed inside the Aside CLI binary through `bridge/sign-helper.cjs`, since only that binary may use Aside's installation key.
- Tasks started from the phone could not ask anything: in Aside 2.0 a task started with `aside exec` is a headless CLI task with no question tool, and its approvals are denied. Phone tasks now start like Aside's Remote Control tasks (`sessions.createAndPrompt`, Guard permission), so they can ask and wait for you. `aside exec` stays as a fallback.
- Answers (approval, action confirmation, question) go through Aside's own answer call instead of clicking the card on the task page; cancelling a question rejects it. Aside 2.0 question ids (`ask:<toolCallId>:<n>`) are accepted.

### Removed

- `bridge/repl/answer.js` (the click-through answer snippet).

## [0.4.0] - 2026-12-04

### Fixed

- Approving from the phone did not stick: the agent asked again. Pocket sent "Approve" as a new prompt with `session resume`, and a new prompt interrupts the waiting tool call ("Session interrupted by user."), so the agent retried and asked again. Answers now go through `POST /api/sessions/:id/answer`, which clicks the answer into Aside's own card on the session's task page (through `aside repl`) and checks that Aside took it.
- Approvals, action confirmations (Confirm / Cancel before a send or post) and questions each get their own buttons: Allow / Deny, Confirm / Cancel, the question's options. Action confirmations no longer show as raw JSON. Typing in the composer of a waiting session answers it instead of interrupting it.
- Attaching a file: the file input now sits inside a label, so a tap opens the iOS picker directly instead of a scripted `click()` on a hidden input. A 404 from an outdated bridge says to restart it.

### Added

- `features.answer` and `features.uploads` in `GET /api/health`. The app shows a banner when the bridge on the Mac is older than the app.

## [0.3.0] - 2026-12-01

### Added

- Attach a file, a photo or an email to a new task or a reply. Files are saved on the Mac in the account's `pocket-uploads` folder and the path goes into the prompt; emails are picked from a Gmail search per mailbox and the agent reads the thread itself. Attachments show as chips in the thread. New endpoints `POST /api/uploads` and `GET /api/emails`.
- Aside draft cards (`gmail-draft`, `imessage-draft`, `linkedin-draft`, `slack-draft`, `calendar-event-draft`, `tweet`, `x-tweet-draft`, `linkedin-post`, `linkedin-post-draft`) render as cards with a copy button instead of raw JSON.

### Fixed

- A pinned session that was running or waiting showed twice in the inbox (under Pinned and under Running or Waiting); it now shows under Pinned only.
- A session listed twice by Aside, or by a refresh racing a stream update, showed twice. The bridge and the app now keep one entry per account and session.
- While a turn runs, the previous turn's answer and already delivered queued messages no longer show a second time.

## [0.2.0] - 2026-11-28

### Added

- Push notifications switch in Settings. Turning it off makes the bridge forget this phone, so pushes stop; turning it on subscribes again. New endpoints `POST /api/push/status` and `POST /api/push/unsubscribe`.
- Routine runs from the last 14 days in the inbox (`routineRunDays` in `config.json`).
- Pins: pin or unpin a session from the left swipe, next to Archive. Pins are kept on the Mac in `pins.json`, so every paired phone sees them.
- Subagents in a thread, drawn like Aside: one bot per agent, grouped inline where they were started, with model, time and latest words, plus an agents panel.
- Full threads: `limit` now counts text messages, with the tool steps between them, and the per-message text cap went from 4000 to 40000 characters.
- Aside citations show as text with a small source mark instead of raw `<citation>` tags, also in push bodies.
- Tap-to-talk voice: tap the mic, speak, tap again to send.

### Changed

- The bridge turns the Aside CLI setting `saveSessions` on at startup. Without it, Aside deletes CLI sessions 15 minutes after they finish, so tasks started from the phone disappeared.

### Fixed

- An empty recording from the phone returns a clear `400 no audio was recorded on the phone` instead of a Groq error; other Groq failures carry Groq's own reason.

## [0.1.0] - 2026-11-13

First public release. Tested with Aside 1.26.x on macOS and an iPhone.

### Added

- Bridge on the Mac that wraps the official Aside CLI and serves the app over `tailscale serve`. It listens on `127.0.0.1` only.
- iPhone web app (PWA) that installs to the Home Screen.
- Inbox of sessions across profiles, with waiting, running and earlier groups, an unread filter, search and a per-project view.
- Thread view with prompts, answers, tool calls and images the agent saved.
- Start a task with a model and an effort level. Tasks started from the phone always run with Guard permission.
- Reply to a finished session, steer or queue on a running one, stop, archive, mark read.
- Multiple Aside profiles, with a switcher.
- Model picker, fed by `aside-pocket catalog`, plus a typed model id. Change the model of an existing session.
- Routines list with each routine's last run. Retry of a failed run is behind `allowRoutineRetry`, off by default.
- Approvals tab for sessions that wait for the owner.
- Web Push notifications for finished, failed and waiting sessions. Optional ntfy copy through `ntfyTopic`.
- Voice input through Groq, when `GROQ_API_KEY` is set.
- Memory search and file view, read-only.
- Screenshot of the tab a session's agent is using.
- Pairing with a one-time 6-digit code or a QR code, valid for 5 minutes.
- Access control: Tailscale login allow-list plus a bearer token.
- `aside-pocket` command: `setup`, `pair`, `status`, `logs`, `doctor`, `catalog`, `update`, `uninstall`.
- `install.sh` one-line installer and a LaunchAgent (`dev.asidepocket.bridge`) that keeps the bridge running.
- iOS Shortcut recipe "Send to Aside" that starts a task from the share sheet.

### Known limits

- Replies to a pending approval are sent with `session resume` and have not been verified against a live pending approval.
- The model catalog is read from Aside's model menu and may miss entries.
- macOS only.
