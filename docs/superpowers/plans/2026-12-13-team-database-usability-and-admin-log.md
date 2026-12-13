# Team Database Usability and Admin Team Log Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Team database tab easy to search and manage, and give admins a log of who did what to the team library.

**Architecture:** Search and suggestions are pure functions on the laptop. The team server writes one `activity` row in the same transaction as each change; the laptop backend passes it to an admin-only tab.

**Tech Stack:** React 18, TypeScript, Vitest; FastAPI, SQLAlchemy, Alembic, Postgres; pytest.

**Spec:** `docs/superpowers/specs/2026-12-13-team-database-usability-and-admin-log-design.md`

## Global Constraints

- **Do not run `git commit`** unless the user asks. Each task ends with its tests passing, not with a commit.
- Do not deploy or contact the live team server.
- Search input: remove control and invisible characters, join repeated spaces, at most 100 characters and 8 words. Never build a `RegExp` from input.
- At most 8 suggestions. Log pages hold 100 entries, newest first.
- Log actions, exactly: `uploaded`, `edited`, `deleted`, `restored`, `downloaded`.
- UI copy, exactly: `Show logs I already have (N)`, `Added to My sessions`, `View`, `Add selected`, `Clear filters`, `Missing info`, `Team log`, `Load more`.
- No new dependencies.

## Review Focus

1. Search text with pattern characters (`(`, `.*`, `[`): it matches literally and never throws. (Task 1)
2. One download fails during **Add selected**: the others still finish, the failed log stays listed, the message counts only successes. (Task 2)
3. Rows are selected, then a filter hides some: **Add selected** adds only rows that are visible. (Task 2)
4. A save or upload that changes nothing: no log entry. (Task 3)
5. An admin loses the admin role while **Team log** is open: the app returns to My sessions. (Task 5)

---

### Task 1: Search, cleaning and suggestions

**Files:**
- Create: `client/src/lib/teamSearch.ts`
- Test: `client/src/lib/teamSearch.test.ts`

**Interfaces:**
- Produces:
  - `sanitizeSearch(raw: string): string` (keeps one trailing space so typing works)
  - `searchWords(query: string): string[]` (lower case, max 8)
  - `matchesSearch(s: LocalSession, words: string[]): boolean`
  - `interface Suggestion { value: string; field: 'File' | 'Event' | 'Track' | 'Driver' | 'Car' | 'Weather' | 'Uploaded by' }`
  - `suggest(sessions: LocalSession[], query: string): Suggestion[]`
  - `applySuggestion(query: string, value: string): string`

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it } from 'vitest';
import { applySuggestion, matchesSearch, sanitizeSearch, searchWords, suggest } from './teamSearch';
import type { LocalSession } from './api';

const run = {
  filename: 'run_012.xrk', event_type: 'Testing', track_name: 'Lime Rock', driver_name: 'Sam', vehicle_name: 'CT17',
  weather: 'Wet', notes: 'new log setup', uploaded_by: 'pat', aim_session_id: 'a_0012', recorded_at: '2026-12-09T10:00:00',
} as LocalSession;
const hit = (q: string) => matchesSearch(run, searchWords(q));

describe('teamSearch', () => {
  it('needs every word, in any order and field', () => {
    for (const q of ['testing', 'log', 'rock test', 'wet sam', 'run_012.xrk', 'dec 2026', 'december', '2026-12']) expect(hit(q)).toBe(true);
    expect(hit('testing dry')).toBe(false);
  });
  it('treats pattern characters as text', () => {
    for (const q of ['(', '.*', '[', '\\']) expect(hit(q)).toBe(false);
  });
  it('cleans input', () => {
    expect(sanitizeSearch('  te​st‮\u0007   run ')).toBe('test run ');
    expect(sanitizeSearch('a'.repeat(500))).toHaveLength(100);
    expect(searchWords('a b c d e f g h i j')).toHaveLength(8);
    expect(searchWords('   ')).toEqual([]);
  });
  it('suggests values that match the last word, without duplicates, at most 8', () => {
    expect(suggest([run, run], 'tes')).toContainEqual({ value: 'Testing', field: 'Event' });
    expect(suggest([run, run], 'tes').filter(s => s.value === 'Testing')).toHaveLength(1);
    expect(suggest([run], '')).toEqual([]);
    expect(suggest([run], 'tes ')).toEqual([]);
    const many = Array.from({ length: 20 }, (_, i) => ({ ...run, filename: `log${i}.xrk` }));
    expect(suggest(many, 'log')).toHaveLength(8);
  });
  it('replaces the typed words with the chosen value', () => {
    expect(applySuggestion('wet lime ro', 'Lime Rock')).toBe('wet Lime Rock ');
    expect(applySuggestion('tes', 'Testing')).toBe('Testing ');
  });
});
```

- [ ] **Step 2: Run** `npx vitest run client/src/lib/teamSearch.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement** the six exports.
  - Invisible characters: the same ranges as `_INVISIBLE_RE` in `backend/sanitize.py`; turn tabs and newlines into spaces first.
  - Fields searched: filename, event_type, track_name, driver_name, vehicle_name, weather, notes, uploaded_by, aim_session_id, and from `recorded_at` the `YYYY-MM-DD` day plus the English month name (fixed list, not the locale).
  - `suggest`: substring match on the last word; values that start with it come first. No suggestions for notes.
  - `applySuggestion`: remove trailing words that are contained in `value` (ignore case), then append `value` and a space.

- [ ] **Step 4: Run** the same command. Expected: PASS.

### Task 2: Team database tab

**Files:**
- Create: `client/src/components/TeamSearchBox.tsx`
- Modify: `client/src/components/TeamDatabase.tsx`, `client/src/components/SessionBrowser.tsx` (`addHere`, banners, `TeamDatabase` props)
- Test: `client/src/components/TeamDatabase.test.tsx`, `client/src/components/SessionBrowser.sync.test.tsx`

**Interfaces:**
- Consumes: Task 1 exports.
- Produces:
  - `TeamSearchBox({ value, onChange, sessions }: { value: string; onChange: (v: string) => void; sessions: LocalSession[] })`
  - `TeamDatabase` prop `onAdd: (ids: string[]) => void` (replaces `(id: string)`)

**Behaviour:**
- "Already have" means `sync_state !== 'on_server'` (the same rule My sessions uses). These rows are hidden unless the checkbox is on.
- Columns: select checkbox, **File name** (new, sortable; default sort stays date, newest first), then the existing ones.
- `TeamSearchBox`: keeps `aria-label="Search the team database"`; suggestions are a `role="listbox"` of `role="option"` shown as `Testing — Event`; Up/Down, Enter, click choose; Escape closes.
- Row checkbox label: `Select <filename>`; only on rows you do not have. **Add selected** shows when a visible row is selected.
- A `Missing info` checkbox filter. **Clear filters** shows when any filter or search is set, including in the empty result.
- Empty states: you have them all → `You already have every log in the team database.`; filters match nothing → `No team sessions match these filters.`
- `SessionBrowser`: `onAdd` downloads the ids one at a time. Afterwards a banner reads `Added to My sessions` (with the count when above 1) and a **View** button that switches to My sessions. Failures use the existing error banner.

- [ ] **Step 1: Write the failing tests** in `TeamDatabase.test.tsx`

```tsx
const have = () => fireEvent.click(screen.getByLabelText(/show logs i already have/i));

it('hides logs you already have until asked', () => {
  show();
  expect(rowNames()).toEqual(['endu.xrz', 'old.xrz']);
  expect(screen.getByText('Show logs I already have (1)')).toBeTruthy();
  have();
  expect(rowNames()).toEqual(['endu.xrz', 'skid.xrz', 'old.xrz']);
});

it('shows the file name', () => {
  show();
  expect(within(screen.getAllByRole('row')[1]).getByText('endu.xrz')).toBeTruthy();
});

it('offers suggestions and applies one', () => {
  show();
  fireEvent.change(screen.getByLabelText('Search the team database'), { target: { value: 'endu' } });
  fireEvent.click(screen.getByRole('option', { name: /endurance — event/i }));
  expect(rowNames()).toEqual(['endu.xrz']);
  expect(screen.queryByRole('listbox')).toBeNull();
});

it('adds only selected rows that are still visible', () => {
  const h = show();
  fireEvent.click(screen.getByLabelText('Select endu.xrz'));
  fireEvent.click(screen.getByLabelText('Select old.xrz'));
  fireEvent.change(screen.getByLabelText('Weather filter'), { target: { value: 'Wet' } });
  fireEvent.click(screen.getByRole('button', { name: /add selected/i }));
  expect(h.onAdd).toHaveBeenCalledWith(['endu']);
});

it('clears every filter', () => {
  show();
  fireEvent.change(screen.getByLabelText('Search the team database'), { target: { value: 'zzz' } });
  fireEvent.click(screen.getByRole('button', { name: /clear filters/i }));
  expect(rowNames()).toEqual(['endu.xrz', 'old.xrz']);
});
```

Update the existing tests: call `have()` where they expect `skid.xrz`, and expect `onAdd` with `['endu']`.

- [ ] **Step 2: Write the failing test** in `SessionBrowser.sync.test.tsx`: with two `on_server` rows selected in the Team database, `addToThisComputer` resolves for the first and rejects for the second. Assert both ids were requested, the text `Added to My sessions` appears without a count, the rejection message appears, and clicking `View` selects the `My sessions` tab.

- [ ] **Step 3: Run** `npx vitest run client/src/components/TeamDatabase client/src/components/SessionBrowser`. Expected: new tests FAIL.

- [ ] **Step 4: Implement** the behaviour above.

- [ ] **Step 5: Run** the same command. Expected: PASS.

### Task 3: Server records and serves the log

**Files:**
- Create: `server/quickscope_server/migrations/versions/0004_activity.py`, `server/quickscope_server/activity.py`
- Modify: `server/quickscope_server/models.py`, `sessions_api.py`, `blob_routes.py`, `app.py`, `server/tests/conftest.py` (add `activity` to the truncate)
- Test: `server/tests/test_activity.py`

**Interfaces:**
- Produces:
  - Table `activity`: `id` bigint identity primary key, `at` timestamptz default `now()`, `user_id` uuid FK `users.id` not null, `action` text with a check for the five actions, `sha256` String(64) not null, `filename` text default `''`, `changes` JSONB null. No FK to `sessions`.
  - `activity.record(conn: Connection, user: User, action: str, sha256: str, filename: str, changes: dict | None = None) -> None`
  - `GET /v1/activity?before=<id>` (admin only) → `{"entries": [{"id", "at", "user", "action", "sha256", "filename", "changes"}], "more": bool}`; `changes` is `{field: [old, new]}` or `null`.

- [ ] **Step 1: Write the failing tests** (reuse `create`, `sign_in` and the `member` and `admin` fixtures from `test_sessions_api.py`)

```python
from test_sessions_api import META, admin, create, member  # noqa: F401 (fixtures)


def log(client, admin, **params):
    res = client.get("/v1/activity", params=params, headers=admin)
    assert res.status_code == 200, res.text
    return res.json()


def test_each_change_is_recorded_newest_first(client, member, admin):
    digest, _ = create(client, member)
    client.patch(f"/v1/sessions/{digest}", json={"notes": "new"}, headers=member)
    client.get(f"/v1/blobs/{digest}", headers=member, follow_redirects=False)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    client.post(f"/v1/sessions/{digest}/restore", headers=admin)
    entries = log(client, admin)["entries"]
    assert [e["action"] for e in entries] == ["restored", "deleted", "downloaded", "edited", "uploaded"]
    edited = entries[3]
    assert (edited["user"], edited["filename"], edited["changes"]) == ("pat", "run.xrk", {"notes": ["hello", "new"]})


def test_nothing_changed_records_nothing(client, member, admin):
    digest, _ = create(client, member)
    client.put(f"/v1/sessions/{digest}", json=META, headers=member)
    client.patch(f"/v1/sessions/{digest}", json={"notes": "hello"}, headers=member)
    client.post(f"/v1/sessions/{digest}/restore", headers=admin)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    assert [e["action"] for e in log(client, admin)["entries"]] == ["deleted", "uploaded"]


def test_only_admins_read_the_log(client, member):
    assert client.get("/v1/activity", headers=member).status_code == 403
    assert client.get("/v1/activity").status_code == 401


def test_pages_of_100(client, member, admin):
    digest, _ = create(client, member)
    for i in range(100):
        client.patch(f"/v1/sessions/{digest}", json={"notes": str(i)}, headers=member)
    first = log(client, admin)
    assert len(first["entries"]) == 100 and first["more"] is True
    second = log(client, admin, before=first["entries"][-1]["id"])
    assert [e["action"] for e in second["entries"]] == ["uploaded"] and second["more"] is False
```

Also add `activity` to any table list in `server/tests/test_schema.py` if it checks one.

- [ ] **Step 2: Start the test database** with `docker compose -f server/compose.dev.yml up -d`, then run `cd server && python -m pytest tests/test_activity.py -v`. Expected: FAIL, 404 on `/v1/activity`.

- [ ] **Step 3: Implement.** Call `record` inside the same `engine.begin()` block as each change (`rev` path), only where a row really changed. In `get_blob`, record `downloaded` with the session's current filename after the existence check. Dates in `changes` are ISO strings. Put the route in `activity.py` with its own `APIRouter(prefix="/v1")` and include it in `app.py`.

- [ ] **Step 4: Run** `cd server && python -m pytest`. Expected: all PASS.

### Task 4: Laptop backend passes the log through

**Files:**
- Modify: `backend/services/sync_client.py`, `backend/routes/sync.py`
- Test: `tests/test_sync_routes.py`, `tests/fake_sync_server.py`

**Interfaces:**
- Consumes: Task 3 `GET /v1/activity`.
- Produces:
  - `SyncClient.activity(before: int | None = None) -> dict`
  - `GET /api/sync/activity?before=<id>` → the server's body unchanged

- [ ] **Step 1: Write the failing tests**, using the `team` and `sign_in_as` fixtures:
  - admin gets `{"entries": [...], "more": False}` from the fake server, and `before=5` reaches it;
  - a member gets 403 `Only team admins can see the team log.`;
  - when the fake raises `SyncRejected(404, "Not Found")` the answer is 404 `Update the team server to see the log.`;
  - a body without an `entries` list raises `SyncRejected` in `SyncClient.activity` (test it the way `deleted_sessions` is tested in `tests/test_sync_client.py`).

- [ ] **Step 2: Run** `python -m pytest tests/test_sync_routes.py tests/test_sync_client.py -q`. Expected: new tests FAIL.

- [ ] **Step 3: Implement.** Give `_ask_as_admin` a `refusal: str = _ADMINS_RESTORE` argument used for both 403 cases. Turn the old-server 404 into the `HTTPException` inside the callable so it passes through.

- [ ] **Step 4: Run** `npm test`. Expected: PASS.

### Task 5: Team log tab

**Files:**
- Create: `client/src/components/TeamLog.tsx`, `client/src/components/TeamLog.test.tsx`
- Modify: `client/src/lib/api.ts`, `client/src/components/SessionBrowser.tsx` (tabs, `view`)
- Test: `client/src/components/SessionBrowser.sync.test.tsx`

**Interfaces:**
- Consumes: Task 4 route.
- Produces:
  - In `api.ts`: `type TeamLogAction = 'uploaded' | 'edited' | 'deleted' | 'restored' | 'downloaded'`; `interface TeamLogEntry { id: number; at: string; user: string; action: TeamLogAction; sha256: string; filename: string; changes: Record<string, [unknown, unknown]> | null }`; `getTeamLog(before?: number): Promise<{ entries: TeamLogEntry[]; more: boolean }>`
  - `TeamLog()` takes no props and loads on mount.

**Behaviour:** columns When, Who, Action, File, Changes. Changes read `Notes: "hello" → "new"`, field names as in the upload form (`vehicle_name` is `Car`). Text filter (`aria-label="Search the team log"`, cleaned with `sanitizeSearch`, matches who, file and changes) and `aria-label="Action filter"`, both over loaded entries. **Refresh** reloads page one. **Load more** shows while `more` is true. A failed load shows the message with `role="alert"`; an empty log shows `No activity yet.`

- [ ] **Step 1: Write the failing tests.** In `TeamLog.test.tsx`, mock `getTeamLog` and assert: an edit entry renders `Notes: "hello" → "new"`; choosing `deleted` in the action filter hides the rest; **Load more** calls `getTeamLog` with the last id and appends; a rejected call shows its message. In `SessionBrowser.sync.test.tsx`: a member sees no `Team log` tab; an admin does; when the next sync status says `member` while the tab is open, `My sessions` becomes selected.

- [ ] **Step 2: Run** `npx vitest run client/src/components`. Expected: new tests FAIL.

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run** `npm run test:client && npm run check`. Expected: PASS, no type errors.

- [ ] **Step 5: Check the whole app.** Run `npm test`, `npm run test:client`, `npm run build`. Then start it with `./start.sh` and open the Team database tab. Report anything that could not be checked without a signed-in team server.
