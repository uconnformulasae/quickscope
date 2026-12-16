# Team database tab, upload details, faster refresh — design

Dec 9, 2026. Builds on `2026-12-02-sync-server-design.md` and `2026-12-05-netid-sign-in-design.md`.

## Intent
The team wants to find runs by what they were ("all endurance runs at the Lot in the wet"), keep only
the files they chose on their own laptop, and see a teammate's upload without restarting QuickScope.

## Decisions made with the user
- **Two tabs** on the session screen: **My sessions** (files on this computer only) and **Team database**
  (every session on the team server; table with sortable columns, filters, and **Add to this computer**).
  Team sessions no longer appear in My sessions until they are added.
- **Metadata:** event type, track, driver, car, date, weather, notes.
  - Event type: one of Endurance, Autocross, Acceleration, Skidpad, Testing, Other.
  - Weather: one of Dry, Damp, Wet (no temperature).
  - Track, driver, car: typed, with suggestions from names already on the server.
  - Date: filled from the logger file, editable. Notes: free text.
- **Upload form:** uploading opens a form; **event type, track and driver are required** before the upload
  goes through.
- **Search runs on the laptop** over the metadata sync already copies (instant, offline). No server search.
- **Refresh:** check every 10 s while the app is open, right away when the window regains focus, and a
  Refresh button.
- **Editing afterwards:** only the uploader or an admin may change a session's details.

## Approaches considered
Tab inside the session screen (picked) vs. a separate screen. Laptop-side search (picked) vs. a server search
endpoint. 10 s polling (picked) vs. server push. Picks are recorded with reasons in the conversation; push and
server search add moving parts for a few seconds or a library far larger than the team's.

## Changes
Server: migration `0003` adds `sessions.event_type` and `sessions.weather` (text, default ''). The API
accepts them only as one of the listed values or ''. New uploads (`PUT`) require event type, track and driver.
`PATCH` is refused (403 `not_owner`) unless the caller uploaded it or is an admin. Rows already on the server
keep blanks and show as "Missing info".

Laptop: `event_type` and `weather` join `SYNCED_FIELDS`, the metadata route and the upload route. The upload
route takes the details with the ids and refuses (422) when a required one is missing. New
`POST /api/sync/download/{id}` fetches a file without opening it. `GET /api/sync/status` reports
`signed_in_user` so the app knows what may be edited. The sync runner checks every 10 s; the app asks for a
pass when it regains focus and when Refresh is pressed.

App: `My sessions` hides rows whose file is not on this computer. `TeamDatabase` table and filters.
`UploadDetailsDialog` with the required fields. "Car" is the label for `vehicle_name`.

## Non-goals
Searching inside telemetry; custom event types; temperature; server-side search; push updates.

## Left to the builder (my calls)
Exact layout and wording; the 10 s interval; that a sync that is offline still backs off (the Refresh button
and focus retry right away); that admins and uploaders edit from the Team database tab.
