# Team database usability and admin team log — design

Dec 13, 2026. Builds on `2026-12-09-team-database-tab-design.md`. Status: waiting for approval.

## Intent
The Team database tab is hard to use. People must find a log by any word they remember, see its file
name, and see it move to My sessions when they add it. Admins must see who did what to the team library.

## Decisions made with the user
- An added log leaves the Team database list and is in My sessions. A switch shows it again.
- The log is a team history on the server, shown to admins only.

## Goals
File name in the table; search that understands every detail field and suggests while typing; cleaned
search input; easier management; admin team log.

## Non-goals
Search inside telemetry; spelling correction; server-side search; a debug log file; recording what
happens only on one laptop (import, AiM pull, local delete, sync failures).

## Approaches
- **Search:** on the laptop (picked, as before: instant and offline) or a server search endpoint (more
  parts, no gain at this library size).
- **Log:** written by the team server (picked: it sees every laptop and cannot be skipped) or reported by
  each laptop (can be lost or faked). The earlier options, local activity history and debug file, were
  not chosen.

## Team database tab
- **File name** is the first column and can be sorted.
- **Added logs:** hidden by default. **Show logs I already have (N)** brings them back, with **Open**,
  edit and delete as today. After an add, a message says "Added to My sessions" with a **View** button.
- **Search:** each word must match somewhere (any order, part of a word, any case) in file name, event
  type, track, driver, car, weather, notes, uploader, AiM session id or date ("dec", "2026-12").
  So "testing lot" finds Testing runs at the Lot.
- **Suggestions:** while typing, up to 8 matching values with their field ("Testing — Event").
  Arrow keys and Enter, or click, replace the last word with the value. Escape closes the list.
- **Input cleaning:** remove control and invisible characters, join repeated spaces, at most 100
  characters and 8 words. The text is never used as a pattern (no regular expressions from input).
- **Manage:** select rows and **Add selected**; **Clear filters**; a **Missing info** filter; an empty
  result offers **Clear filters**.

## Admin team log
- Recorded: upload, edit (which fields, old and new value), delete for team, restore, download. A
  download is "a file was requested", from Add to this computer or from opening a team session.
- Server: migration `0004` adds table `activity` (time, user, action, sha256, file name at that time,
  changes). Written in the same transaction as the change. `GET /v1/activity` is admin only, newest
  first, 100 per page. Entries are kept; nothing edits or removes them.
- Laptop: `GET /api/sync/activity` passes the request on, admin only.
- App: a **Team log** tab that only admins see: When, Who, Action, File, Changes; a text filter and an
  action filter over the loaded entries; **Refresh** and **Load more**.
- An older team server answers "not found": the tab says the server needs an update.

## Constraints
- History starts when the server is updated. Earlier actions are not there.
- Offline edits are recorded at the time the server receives them.
- Changes made with the server's `admin.py` commands are not recorded.
- The team server must be updated to get the log. Deploying it is not part of this work.

## Left to the builder
Layout, wording and component split. Tests follow the existing files for `TeamDatabase`, the sync
routes and the server API.

## Added after review: your own event type and weather
- Both dropdowns offer **Add your own…**. Values the team added show in the dropdowns and filters.
- Cleaning, on the app, laptop backend and team server: hidden characters removed, single spaces, at most
  40 characters, starts with a letter or number, then letters, numbers, spaces and `- _ . / & ( ) + '`.
  A listed value typed in other capitals gets the listed spelling.
- A team server that is not updated refuses an upload with such a value and the app says so.
