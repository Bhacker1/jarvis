# School

Google Classroom coursework and PowerSchool grades in one place: a School page in the Control Center, a
`school` connector for the agent, and Telegram reminders when work is due or overdue or a grade changes.

Everything here is plain code. No model runs in the sync loop or in the reminder rules; the agent only reads
the stored result through the `school_*` tools.

- [Setup (owner's steps)](#setup-owners-steps)
- [Architecture](#architecture)
- [Sources](#sources)
- [Sync loop](#sync-loop)
- [Reminders](#reminders)
- [Settings](#settings)
- [Troubleshooting](#troubleshooting)
- [What is stored, and what never is](#what-is-stored-and-what-never-is)
- [Tests and what they cannot cover](#tests-and-what-they-cannot-cover)

## Setup (owner's steps)

Do these once, on the Mac that runs JARVIS. Steps 1 to 3 are for Google Classroom, step 4 is for PowerSchool.
Either source works without the other.

**If your school blocks third-party apps** (Google says "Access blocked: your institution's admin needs to
review this app"), skip steps 1 to 3: on the School page's Google Classroom card choose **Browser sign-in** and
press **Sign in with browser**, then sign in in the Chrome window that opens. See
[Google Classroom in browser mode](#google-classroom-in-browser-mode). This is the default while the Classroom
API is not connected.

1. **Enable the Classroom API.** Open [console.cloud.google.com](https://console.cloud.google.com), pick
   project **1053867905518** (the one whose OAuth client JARVIS already uses), then APIs & Services → Library →
   "Google Classroom API" → Enable.
2. **Let the school account in.** APIs & Services → OAuth consent screen:
   - User type must be **External** (Internal only admits accounts of the project's own organisation).
   - While the screen is in **Testing**: add the school Google address under **Test users**. In Testing mode
     Google expires the sign-in after 7 days, so you will reconnect weekly.
   - To stop the weekly expiry, press **Publish app**. Classroom scopes are "sensitive", so Google shows an
     "unverified app" warning on the consent screen; for a personal project that is fine (Advanced → continue).
3. **Connect.** Open JARVIS → School → **Connect Google Classroom**. Sign in with the *school* account (not the
   personal one) and leave every checkbox ticked. The page returns to School and the first sync starts.
   This must happen in a browser on the Mac itself, because Google redirects to `http://127.0.0.1:<port>`.
4. **Sign in to PowerSchool.** School → **Sign in to PowerSchool**. A Chrome window opens on the Mac. Sign in
   there the way you normally do (the school's single sign-on). When the grades page loads, the window closes
   by itself and grades sync. JARVIS never asks for, sees or stores the password.
5. **Telegram.** Reminders use the existing Telegram channel. If it is not paired yet: Connections → Channels →
   Telegram. The School page has a **Send test message** button.

The School page shows, per source, exactly which of these steps is still open. Until a source is connected the
poller skips it without touching the network or the browser.

## Architecture

```
packages/shared/src/school.ts         wire shapes shared by daemon and UI (zod)
apps/daemon/src/school/
  types.ts          SchoolProvider interface, normalised records, SchoolSyncError codes
  classroom.ts      Google Classroom provider (REST over fetch) + error translation
  classroom-web.ts  Google Classroom in browser mode (reads the To-do pages in the daemon's Chrome profile)
  classroom-web-parse.ts  pure rendered To-do page → records parser (links, visible text, due texts)
  powerschool.ts    PowerSchool provider (drives the daemon's Chrome profile), URL guards, debug capture
  powerschool-parse.ts  pure HTML → records parsers (grades page, score-detail page, page classifier)
  html.ts           small dependency-free HTML reader used by the parsers
  store.ts          SQLite reads/writes (upsert, mark vanished, grade history, dedupe keys)
  derive.ts         status (done / todo / overdue), to-do buckets, overdue groups, counts
  format.ts         wire conversion + the compact text the agent tools return
  schedule.ts       pure: when each source may be polled
  reminders.ts      pure: stored state + clock in → messages and dedupe keys out
  time.ts           timezone helpers (no hard-coded zone)
  settings.ts       setting keys, defaults, validation
  service.ts        SchoolService: sync orchestration, poller tick, delivery, connection flows
  index.ts          process wiring (real providers, channel sender, WS broadcast), startSchool/stopSchool
apps/daemon/src/server/routes/school.ts   /api/school/*
apps/daemon/src/connectors/host/school.ts `school` connector and its six tools
apps/daemon/src/integrations/google.ts    second OAuth account slot ("school")
apps/daemon/src/server/routes/google.ts   /oauth/google/start?account=school, shared callback
apps/control-center/app/school/page.tsx   the School page
apps/control-center/components/shell/SchoolChip.tsx   the school-mode chip in the shell
```

`mk2/boot.ts` starts the poller (`startSchool`) after protocols and stops it on shutdown. The service is built
from injected dependencies (clock, providers, sender, settings), which is how the tests run it on fakes.

A new source implements `SchoolProvider` (`status()`, `sync()`), returns normalised courses / assignments /
grades, and is registered in `index.ts`. Nothing else needs to know about it.

## Sources

### Google Classroom

Read-only, straight REST calls with `fetch` (no `googleapis` package).

- **Account slot.** The school account is a second, independent Google connection: same OAuth client ID and
  secret as the personal one, but its own refresh token (secret `school_google_refresh_token`), its own
  granted-scope / e-mail / auth-error settings (`school_google_*`) and its own access-token cache. The
  Classroom scopes are never added to the personal connection, and connecting, failing or disconnecting one
  account does not touch the other.
- **Scopes.** `classroom.courses.readonly`, `classroom.coursework.me.readonly`,
  `classroom.student-submissions.me.readonly`, `userinfo.email`, with `access_type=offline` and
  `prompt=consent`.
- **OAuth flow.** `/oauth/google/start?account=school` records a random `state` together with the slot and
  redirects to Google. The shared `/oauth/google/callback` decides which slot receives the tokens **only** from
  that recorded state (never from a query parameter); states are single-use; an unknown state is rejected
  before anything is exchanged.
- **Sync.** `courses.list` (`studentId=me`, `courseStates=ACTIVE`), then per course `courseWork.list` and
  `courseWork/-/studentSubmissions.list` (`userId=me`). Every list follows `nextPageToken` (up to 40 pages).
  A course that answers 403/404 is skipped with a warning and its stored work is left alone.
- **Normalised assignment.** id, course, title, description (capped at 600 characters), due time (Classroom's
  UTC date + time; a date without a time means end of that day), link, max points, work type, submission state,
  late flag, assigned / draft grade.
- **Status.** `done` when turned in or returned; otherwise `overdue` once the due time has passed; otherwise
  `todo`. Work without a due date stays `todo`.

### Google Classroom in browser mode

A second way to fill the same "classroom" source, for schools whose Google Workspace blocks third-party OAuth
apps (then the API connector above cannot connect, whatever is done on the Mac). It works like PowerSchool:
you sign in yourself, once, in a visible window of JARVIS's own Chrome profile, and syncs read the pages you
can already see. Everything downstream (to-do buckets, overdue, the current-quarter filter, reminders, the
digest, the `school_*` tools) reads the "classroom" source and works unchanged.

- **Choosing it.** `school.classroom.mode` is `"api"` or `"browser"`. Unset, it is `"api"` while the Classroom
  API is connected and `"browser"` otherwise. The School page's Classroom card has the choice ("Read through
  Browser sign-in / Classroom API"); a browser sign-in sets `"browser"`, connecting the API sets `"api"`.
- **Sign-in.** School → Google Classroom → **Sign in with browser** (or the `school_classroom_signin` tool, or
  `POST /api/school/classroom/browser-signin`). A Chrome window opens at
  `https://classroom.google.com/u/0/a/not-turned-in/all`; Google sends it to its sign-in and on to your school's
  SSO. You finish there, including any "verify it's you" check. JARVIS only watches the address: it never reads,
  types into or clicks on the sign-in pages. Success is a To-do page loading on classroom.google.com (5 minute
  limit); the window closes and the first sync runs. The session stays in the profile
  (`browser.keepSessionCookies`).
- **What is read.** The three student To-do lists, in one headless tab: Assigned
  (`/u/0/a/not-turned-in/all`), Missing (`/u/0/a/missing/all`) and Done (`/u/0/a/turned-in/all`). The paths are
  constants at the top of `classroom-web.ts` (`TODO_PAGES`). `/u/0/` is the first Google account signed in to
  that profile; if the school account is not the first one, change the paths. Every address goes through
  `assertClassroomUrl` (https, exactly `https://classroom.google.com`).
- **Rendered pages.** Classroom is a JavaScript app, so the provider waits for the list to render (up to
  about 12 s), then opens collapsed sections and scrolls until the list stops growing (at most 10 rounds). The
  only clicks are disclosure controls: a collapsed (`aria-expanded="false"`) section header named like a To-do
  section ("No due date", "This week", "Later", …) or a "View all" / "Show more" button. Never a link, never
  anything inside an assignment, a form, a dialog or a menu, never anything labelled with an action (turn in,
  submit, unsubmit, comment, …). Nothing is typed, nothing in Classroom is changed.
- **Polite.** One tab; at least 1.5 s between page loads and between scroll rounds. The poller reads at most
  every 2 hours and only between 06:00 and 22:00 local time (like PowerSchool); while reads keep failing it
  waits as long again as it has been failing (2 h, 4 h, then 8 h at most). "Sync now" bypasses the schedule.
- **Never.** No cookies or tokens are read from the browser, no Google API (public or internal endpoints
  such as `/batchexecute`) is called with the browser's session, no OAuth client is borrowed. Only rendered
  pages are read.
- **Parsing** (`classroom-web-parse.ts`, pure) ignores Classroom's obfuscated class names. It relies on:
  item links `…/c/<courseId>/a/<itemId>/details` (one per assignment), course links `…/c/<courseId>` in the
  navigation drawer (course names), the visible text of each item (title, course name, due text, labels such as
  "Missing", "Turned in late", "Graded", "95/100") and which list the page is. Due texts are read in your
  timezone relative to now: "Due today", "Due tomorrow, 11:59 PM", weekday names (forward on Assigned, backward
  on Missing), "Due Dec 12", "Due Dec 12, 2026 8:00 AM", "12/18", "No due date"; a date without a year takes
  the nearest sensible year (December → January rolls over). Without a time the due time is 23:59 that day.
- **Ids.** Classroom URLs carry base64 of the API's numeric ids, so the decoded ids are used: a row read in
  browser mode is the same row the API would produce, and switching modes does not duplicate work or repeat
  reminders. When an id is not such an encoding, `courseId:itemId` is used.
- **Status.** Done list → done (`TURNED_IN`, or `RETURNED` when graded); Missing list → overdue (even without a
  readable due date); Assigned → todo, or overdue once its due time has passed. Grades stay PowerSchool's.
- **Partial reads.** Work and courses are only marked as removed after a complete read: all three lists
  recognised, none still growing, and each either has items or says it is empty ("No work missing"). Otherwise
  the sync still stores what it saw, with a warning, and removes nothing.
- **Session expiry / challenges.** Landing on accounts.google.com, the school's SSO or a "verify it's you"
  page stops the sync with `needs_signin` and that page is not read. The card and one Telegram notice ask you
  to press **Sign in with browser** again; the poller leaves Classroom alone until you do.
- **Unknown layout.** A page with neither assignment links nor Classroom's To-do navigation fails with
  "Google Classroom To-do page not recognised (Assigned: …)" and, with debug capture off, tells you to switch
  it on. See Troubleshooting.
- **Disconnect** (`POST /api/school/classroom/browser-disconnect`) forgets the browser sign-in and, in browser
  mode, the synced Classroom rows. The Google session itself stays in JARVIS's Chrome profile until Google
  ends it.

**Limits, honestly.** This reads a web app that Google changes without notice: a redesign can break the
parser until it is tuned again (the layout error says so instead of showing an empty list). Google may ask a
headless browser to verify it is you more often than a normal browser; each time, you sign in again by hand.
How often that happens has not been measured. Reading your own Classroom pages with an automated browser may
be covered by your school's acceptable-use policy: check it before turning this on.

### PowerSchool

The student portal has no API for students, so JARVIS reads the same pages you see, in its own Chrome profile
(`<data dir>/chrome-profile`, the profile the browser connector already uses).

- **Sign-in** happens once, by you, in a visible window. JARVIS navigates that window to
  `<portal>/guardian/home.html`; the portal sends it to its sign-in page and to the school's identity provider,
  and you finish there. JARVIS types nothing and clicks nothing in that window; it only watches for the grades
  page to load (5 minute limit).
- **Sync** runs headlessly in a tab of its own, so a page the agent has open is not disturbed. It loads
  "Grades and Attendance" and then the score-detail page of the current term for each class, with a pause
  between page loads. Read-only: page loads and DOM reads, no form posts.
- **Only the portal origin.** Every navigation goes through `assertPortalUrl`: https, exactly the configured
  origin, path under `/guardian/`. Score links found in the page are resolved and checked the same way; a link
  that points anywhere else is skipped with a warning and never opened.
- **Parsing** is tolerant: tables are found by their header text ("Course", "Exp", term columns such as Q1 / S1,
  "Absences", "Tardies"; "Due Date", "Category", "Assignment", "Score"), not by position or CSS class. The
  newer script-rendered score page is waited for until its rows are filled in.
- **Session expiry.** If the portal answers with its sign-in page (or sends the browser to the identity
  provider), the sync stops with `needs_signin`: the School page and one Telegram notice ask you to press
  **Sign in to PowerSchool** again. The poller then leaves the portal alone until you do.
  How long a PowerSchool session lasts is decided by the district's server. This has not been measured against
  the real portal; if sessions turn out to be short, expect this notice regularly (see the opt-in below).
- **Unknown layout.** If no class rows can be found the status reads
  "parsed 0 classes, portal layout not recognised" instead of showing an empty grade list.
- **What is read.** Per class: name, teacher, period, room, term grades (letter and percent), absences and
  tardies. Per score row of the current term: due date, category, title, score, percent, letter, and the
  missing / late / collected / exempt flags.

Grades shown as "official" always come from PowerSchool. When PowerSchool is not connected the Grades view falls
back to work returned in Classroom and says that these are not term grades.

## Sync loop

`SchoolService.tick()` runs once a minute and decides, from the last attempt and the clock, what is due:

| Source      | Poller                                                                 | Manual "Sync now" |
| ----------- | ---------------------------------------------------------------------- | ----------------- |
| Classroom (API) | every 30 minutes                                                   | immediately       |
| Classroom (browser mode) | at most once every 2 hours, only 06:00–22:00 local; 4 h / 8 h while failing | immediately |
| PowerSchool | at most once every 2 hours, only between 06:00 and 22:00 local time    | immediately       |

- A source that is not connected is skipped cleanly (`skipped: …`), with no network or browser activity.
- Overlap is guarded twice: a tick that is still running is not started again, and concurrent requests for
  the same source share one in-flight sync.
- Failures are recorded per source (`school_sync_state`) with a code: `transient` (retried at the normal
  interval, never messaged) or one that needs the owner (`needs_signin`, `insufficient_scopes`, `api_disabled`,
  `admin_blocked`, `layout`, …), which is shown on the page with its actionable text.
- Each sync upserts courses and assignments and marks rows that disappeared upstream as removed (only inside
  the courses / terms that were actually read completely, so a partial failure never "deletes" work).
- After every sync and status change the daemon emits the WS global event `school` (`{reason}`), which the
  page and the chip listen to.
- PowerSchool and Classroom in browser mode share JARVIS's Chrome profile, which one Chrome holds at a time:
  only one visible sign-in window can be open, none opens while a headless read is running, and a read waits
  while the other source's sign-in window is open.

## Reminders

`reminders.ts` is one pure function: stored state plus "now" in, messages plus dedupe keys out. The service
sends the messages through the channel module and records the keys in `school_notifications` only after a
successful delivery.

Every message is plain text and starts with the tag line (default `🎓 SCHOOL`). Each item has the course, the
title, the due time in your timezone (setting `timezone`, nothing is hard-coded) and the Classroom link.

| Rule             | When                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------- |
| Connected        | First successful sync of a source. The existing backlog is marked silently and **one** summary is sent ("Connected. N to do, M overdue across K courses."). You do not get a message per old assignment. |
| Due soon         | Once per lead time (default 24 h and 2 h before due), batched into one message per pass.       |
| Now overdue      | Once, when unfinished work passes its due time. Never repeated for the same assignment.        |
| Daily digest     | Weekdays at 15:30: due today, due tomorrow, rest of the week, total overdue grouped by course, grade changes. Skipped when there is nothing to say. If the daemon was not running at 15:30 it is sent once later the same day. |
| Grade update     | A PowerSchool term grade changed ("Algebra II Q2: C+ 78% -> B- 81.5%") or a new score was posted. |
| Needs you        | A source needs the owner (sign-in expired, permissions missing): one notice per episode.       |

- **Quiet hours** (`pulse.quietStart` / `pulse.quietEnd`, and the Pulse snooze) hold everything. Nothing is
  sent or recorded while quiet; the first pass afterwards re-derives what is still true, so a 2-hour nudge
  whose deadline passed overnight arrives as the overdue notice instead.
- **Master switch** `school.reminders.enabled`. While off, keys are still recorded, so switching it on later
  does not release a flood of old reminders.
- **Delivery failure** (channel down, nothing paired): nothing is recorded, the error is shown on the School
  page, and delivery is retried after 10 minutes.
- Under `NODE_ENV=test` the daemon never sends to a channel; the sender is injected and tests read an outbox.

## Settings

| Key                                   | Default                                       | Meaning |
| ------------------------------------- | --------------------------------------------- | ------- |
| `school.powerschool.url`              | `https://oldsaybrookschools.powerschool.com`  | Portal address. Only its origin is used. Changing it disconnects PowerSchool and clears its stored data. |
| `school.powerschool.debugCapture`     | `false`                                       | Save fetched pages for parser tuning: PowerSchool pages, and the Classroom To-do pages in browser mode (see Troubleshooting). |
| `school.classroom.mode`               | unset                                         | `"api"` or `"browser"`; unset = the API when it is connected, else the browser. |
| `school.powerschool.autoRenewSession` | `false`                                       | Opt-in, see below. |
| `school.reminders.enabled`            | `true`                                        | Master switch for all School messages. |
| `school.reminders.leadHours`          | `[24, 2]`                                     | Due-soon lead times in hours (up to 6 values; `[]` turns due-soon nudges off). |
| `school.reminders.digestTime`         | `"15:30"`                                     | Weekday digest time, local. |
| `school.reminders.channel`            | `"telegram"`                                  | Channel id the reminders go to. |
| `school.telegram.tag`                 | `"🎓 SCHOOL"`                                 | First line of every School message. |
| `timezone`, `pulse.quietStart`, `pulse.quietEnd` | (existing settings)                | Reused, not duplicated. |
| `browser.keepSessionCookies`          | `true`                                        | Browser connector setting, see below. |

The School page edits the reminder settings, the portal address and the two PowerSchool toggles
(`PUT /api/school/settings`), and the Classroom mode. `school.powerschool.connected`,
`school.classroom.connectError`, `school.classroom.browser.connected` and `school.classroom.browser.account`
(the Google account the To-do page showed, display only) are internal state, not options.

Two things go beyond the original brief and are worth a conscious decision:

- **`browser.keepSessionCookies` (default on, affects the whole browser connector).** PowerSchool keeps its
  login in a *session* cookie, which Chrome normally drops when it exits, and the daemon's Chrome exits when
  idle. With this setting Chrome is started with `--restore-last-session` so session cookies survive a restart.
  The side effect is that every site you sign in to in JARVIS's Chrome profile stays signed in across restarts
  too. Set it to `false` to get the old behaviour; PowerSchool will then need a new sign-in after every browser
  restart.
- **`school.powerschool.autoRenewSession` (default off).** With it on, when a sync finds the portal's sign-in
  page, JARVIS presses the portal's own "Student Sign In" (SSO) button and lets Chrome follow the identity
  provider's redirects using the sign-in already saved in the profile. It types nothing, and it only presses
  that button while the browser is on the portal's own origin. If the identity provider asks for anything, it
  gives up and you get the normal "needs sign-in" notice. With it off (the default), JARVIS never causes a
  navigation away from the portal outside your own manual sign-in.

## Troubleshooting

**"Enable the Google Classroom API in Google Cloud project 1053867905518"**: step 1 above was not done (or
was done in another project). Enable it, wait a minute, press Sync now.

**"Your school's Google Workspace admin is blocking this app"** (or Google shows "Access blocked: your
institution's admin needs to review this app" and never returns to JARVIS): the district restricts third-party
apps for student accounts. Nothing on the Mac can override that. Options:
- Ask the district's IT / Workspace admin to allow the OAuth client for the Classroom API (Admin console →
  Security → API controls → App access control). Give them the client ID from the Google Cloud project.
- Use PowerSchool alone. Grades and the gradebook's missing flags still work, and the overdue view is filled
  from PowerSchool's "missing" rows; you lose the Classroom to-do list, due times and links.

**"Google no longer accepts the saved sign-in (invalid_grant)"**: the refresh token expired or was revoked.
In Testing mode this happens every 7 days. Press Connect Google Classroom again; publish the consent screen
to stop the weekly expiry.

**"…missing Classroom permissions (insufficient scopes)"**: a checkbox was left unticked on Google's consent
screen. Connect again and leave them all ticked.

**"Google did not return a refresh token"**: the school account had already granted this app before. Remove
JARVIS under myaccount.google.com → Security → Third-party access for that account, then connect again.

**"Google Classroom session expired"** (browser mode): press Sign in with browser on the Classroom card and
sign in again. **"Google wants to verify it's you"**: same button; answer Google's check yourself in the window.
JARVIS never answers these checks.

**"Google Classroom To-do page not recognised"** (browser mode): Classroom's markup differs from what the
parser knows (a redesign, or a list that rendered differently). Tune the parser from a capture:
1. School page → **Save fetched pages for debugging** (the same switch as PowerSchool's), then Sync now.
2. The rendered pages are in `<data dir>/school-debug/classroom-<time>-assigned.html` (and `-missing`,
   `-done`, `-signin`). They contain your real assignments: do not commit them.
3. Look at how one assignment is marked up: its link should still match `…/c/<id>/a/<id>`, and the title,
   course and due text should be visible text inside the same list item. Adjust `classroom-web-parse.ts`
   (`ITEM_HREF`, `EMPTY_STATE_TEXT`, the due-text patterns, `STATUS_WORDS`) and the `TODO_PAGES` paths in
   `classroom-web.ts`.
4. Turn the capture into a test fixture only after replacing titles, names, e-mail addresses and ids (see
   `apps/daemon/src/school/__tests__/fixtures/classroom-*.html`), add a case to `classroom-web-parse.test.ts`,
   then switch the capture off again.

A warning such as "Missing: no items and no 'nothing here' message" means the list was empty but did not say
so in words the parser knows; add that wording to `EMPTY_STATE_TEXT`. Until then nothing is marked removed.

**"PowerSchool session expired"**: press Sign in to PowerSchool again. If this happens often, consider
`school.powerschool.autoRenewSession`.

**"parsed 0 classes, portal layout not recognised"**: the portal's markup differs from what the parser
knows. Turn on the HTML capture so the parser can be adjusted:
1. School page → PowerSchool → **Save portal HTML for debugging** (or set `school.powerschool.debugCapture`
   to `true`).
2. Press Sync now.
3. The fetched pages are in `<data dir>/school-debug/` (normally `~/.jarvis2/school-debug/`), named by time and
   page. The newest 40 are kept, files are readable by your user only.
4. These files contain your real grades. They are outside the repository on purpose: do not commit them. To
   turn one into a test fixture, replace names and numbers first (see
   `apps/daemon/src/school/__tests__/fixtures/`).
5. Switch the capture off again afterwards.

**No Telegram messages**: the School page shows the reason (channel not set up, no chat paired, last delivery
error). Use Send test message. Also check quiet hours.

## What is stored, and what never is

Stored in the JARVIS database (`<data dir>/jarvis.db`, tables created by raw DDL in `db/client.ts`):

- `school_courses`, `school_assignments` (rows that vanish upstream get `removed_at`, they are not deleted)
- `school_grades` (history: one row per observed change of a term grade)
- `school_notifications` (dedupe keys of what was sent or deliberately skipped; pruned after a while)
- `school_sync_state` (last attempt / success / error per source, first-sync marker)
- the school Google refresh token, encrypted like every other secret

Never stored or logged: the PowerSchool password (JARVIS never has it), Google access or refresh tokens in
logs, page HTML (unless you turn the debug capture on). Disconnecting a source deletes its stored rows.

## Tests and what they cannot cover

`bun test` in `apps/daemon` covers, without any network, browser or channel:

- Classroom normalisation, pagination, 401 retry, per-course failures and every error translation, with a
  mocked `fetch`
- the school-slot OAuth round-trip against the real routes (state handling, replay, slot isolation)
- the PowerSchool parsers on fixture HTML (classic tables, the script-rendered score page, a bare table, an
  unknown layout, the sign-in page) and the provider on a fake browser (origin guard, session expiry, layout
  error, debug capture, sign-in window flow)
- the reminder rules with a fake clock (first-sync seeding, dedupe, batching, quiet hours, digest catch-up,
  grade changes, trouble notices)
- the service (throttles, overlap guard, delivery retry, master switch), the store, the routes and the tools
- Classroom browser mode: the To-do parser on SYNTHETIC fixtures that imitate the rendered page (obfuscated
  class names, base64 ids, due texts split across elements, sections, empty lists, year rollover, the
  signed-out and "verify it's you" pages); the provider on a fake browser (address guard, polite pauses, needs
  sign-in without reading the sign-in page, layout error, debug capture, lazy lists, partial reads, the sign-in
  window); and the service with the real provider (mode choice, the classroom source filled, overdue from the
  Missing list, the quarter filter, 2-hour cadence and backoff, one trouble notice, one window at a time)

The fixtures were written from the standard PowerSchool student-portal markup, not captured from the
district's portal. Until the first real sign-in, these remain unverified: the live Classroom calls with the
school account, the district portal's actual markup and session lifetime, the sign-in window with the school's
identity provider, session-cookie persistence across Chrome restarts, and real Telegram delivery.

Classroom browser mode is likewise unverified against the real thing: the fixtures imitate Classroom's
rendered To-do pages but were not captured from them, so the real markup (item and drawer links, where the
due text sits, section expanders, empty-state wording, lazy loading), the sign-in through the school's SSO in
JARVIS's window, and how often Google challenges a headless browser all wait for the first real sign-in and a
debug capture.

## Current quarter

School settings → "Current quarter": Auto (the quarter PowerSchool says is running), Q1–Q4, or a custom start date. Work due before the quarter starts is left out of due/overdue buckets, counts, the digest and reminders (grades are untouched). Quarter dates are learned on each PowerSchool sync (`school.term.dates`); a chosen quarter also decides which score pages are read.
