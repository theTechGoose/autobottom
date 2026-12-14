# Requirements

Append-only. One entry per requirement, each with a stable id and links to the
tests that prove it.

---

## REQ-001 — The window label must name the window I actually asked for

> "I set the date to 9/26 - 9/26, so I'm just looking at the 26th by itself
> yeah? Well it still says '24 hours' in the corner."

On the admin Audit History page, the label in the page heading
(`Audit History (…)`) and on the Total stat card (`Total (…)`) must describe the
window that was actually queried:

- a preset button (1h / 4h / 12h / 24h / 3d / 7d) keeps its preset name;
- a typed date range names the dates instead — `Sep 26` for a single day,
  `Sep 22 – Sep 26` for a span, rendered in Eastern time;
- no date filter at all still reads `all`.

A one-day custom range spans ~24h, so the old span-bucketing logic labelled it
`24h` — which reads as "the last 24 hours" and is a different window entirely.

The typed range must also RESOLVE in Eastern. The Go button built its bounds
with `new Date(d+'T00:00:00')`, which reads the viewer's own zone: a UTC machine
asked for Sep 26 actually queried Sep 25 8PM – Sep 26 8PM Eastern, and then
honestly labelled that "Sep 25 – Sep 26". Found by driving the page in a
browser, not by the unit tests.

Tests: `frontend/tests/routes/api/admin-audit-history.test.tsx`
— "REQ-001 …" (unit). Integration/e2e: covered by the REQ-002 e2e drive of the
same page (one page, one render path).

---

## REQ-002 — FINISHED must be a real Eastern timestamp, and must not mean two things

> "the 'finished' column does not tell me when it was finished. it just says 1
> day ago. I want to know when it was actually 'finished' (so reviwed by a
> reviewer, right?) - with a timestamp in Eastern time."

The FINISHED column was ambiguous by construction: it renders the audit-done-idx
row's `completedAt`, and `writeSoleAuditDoneIndex` overwrites that field with the
review time on any reviewed row (`canonicalTs = reviewedAt ?? completedAt`). So
one column meant "reviewer finished" on some rows and "bot finished" on others,
with nothing on screen to say which.

The admin Audit History table must therefore:

- split that column in two — **Bot Done** (when the pipeline finished grading)
  and **Reviewed** (when a human finished reviewing);
- show `—` in Reviewed when nobody has reviewed the audit, and keep the existing
  `✓ Auto` pill for audits that never needed a review (`perfect_score`,
  `invalid_genie`);
- render Started, Bot Done and Reviewed as Eastern-time clock values
  (`9/26 2:41 PM`) rather than relative "1d ago" text, with the full
  date/time/zone on hover.

Scope is the admin page only — the CSV export and the manager Audit History page
are deliberately unchanged (asked and confirmed 2026-09-28).

Tests: `frontend/tests/routes/api/admin-audit-history.test.tsx`
— "REQ-002 …" (unit); e2e: driven in a browser against the Firestore emulator.

---

## REQ-003 — An audit that should be reviewed can't be appealed before it is

> "make it to where reports that aren't reviewed yet, that should be reviewed,
> do not have the ability to 'file appeal'."

Filing an appeal on an audit still in the review queue put the same failed
questions in front of a reviewer AND a judge at once, each deciding blind to the
other (prod finding `1O_T1qMvLZKQlUUJ1vgKi`, 2026-10-01). "Should be reviewed"
means the review queue picked the audit up (`review-audit-pending` exists);
"reviewed" means its review was finalized (`review-done` exists).

- The File Appeal button on the audit report and the manager remediation page
  renders as a disabled **Awaiting Review** pill while the audit waits.
- The server refuses every appeal path — judge appeal, different/additional
  recording, uploaded recording — with an "awaiting review" error, so the lock
  can't be bypassed by calling the endpoint.
- An audit the review queue never took (Invalid Genie, bypassed office) has
  nothing to wait for and stays appealable.

Tests: `src/audit/domain/business/file-appeal/test.ts`,
`src/audit/domain/business/reaudit/test.ts`,
`src/audit/domain/business/upload-reaudit/test.ts`,
`src/audit/entrypoints/audit/e2e.test.ts`,
`frontend/tests/islands/appeal-trigger-variant.test.tsx`,
`frontend/tests/components/audit-report.test.tsx` — every "REQ-003 …" test.

## REQ-004 — The appeal opens only once ALL failed questions are reviewed

> "Only until that report has been reviewed, and a reviewer finsihed reviewing
> ALL the failed questions on the report, can a user hit the 'file appeal'
> button"

A partly reviewed audit is still awaiting review. The lock lifts when the
review is finalized — which happens only after every failed question has a
decision — and not before.

Tests: `src/audit/domain/business/file-appeal/test.ts`,
`src/audit/entrypoints/audit/e2e.test.ts` — every "REQ-004 …" test.

## REQ-005 — The repo declares the merge gate's four tasks

> "A" — chosen from: "Add the four commands to `deno.json` on this branch.
> `test:unit` and `test:int` split the existing suite, and `serve` points at the
> emulator app."

`/wt:merge` refused every branch here — even with `--anyway` — because
`deno.json` lacked `test:unit`, `test:int` and `serve`. Now:

- `test:unit` — the frontend tests (pure renders, no services).
- `test:int` — the `src/` tests on the Firestore emulator, smoke tests left out
  (they move to `test:smoke`; `deno task test` still runs all three).
- `test:e2e` — `shots run` over the stories in `e2e/`, against `serve`.
- `serve` — the unified app on the emulator stack, on `$PORT`.

The gate runs the three lanes at once and they share one emulator stack (its
ports are fixed), so `tools/emulators/with-emulators.ts` now registers each run
that uses the stack: the first run starts it, the last run still using it stops
it, no run waits on another (a long-lived `serve` holds nothing up), a signal
stops the wrapped command instead of orphaning it, and
`EMULATOR_PROJECT` gives each run its own Firestore project. The older
`tests/e2e/` suites, which boot their own server, keep running as
`test:e2e:standalone`.

No tests — repo/gate wiring; proven by the gate's own run (`wt-gate` GREEN).

## REQ-006 — The login / register links are a hittable size

> "fix it"

The pre-merge hit-target audit flagged the login page's "Create organization"
link at 119×15 px, under the 24×24 minimum. The `.auth-link a` links (that one
and register's "Sign in") are now at least 24px tall, and so are links in the
audit report's metadata grid (the Record ID link to the CRM was 43×13 px).

Tests: `frontend/tests/routes/auth-link-target.test.ts` — "REQ-006 …" (unit).

## REQ-007 — An appeal's recording list starts with every recording the audit used

> "trace why it swapped instead of added" / "fix it"

A multi-recording audit (e.g. a pitch split across two genies) opened its
"Different Recording" appeal form with only the FIRST genie filled in. An agent
adding a callback typed it into a second row, submitted two IDs, and the
re-audit ran without the dropped recording (finding `Wb8LoMjcSjPAPmWY06uC4`
lost its main sales call and fell from 95 to 32). The form — on the audit
report and on the manager remediation page — now opens with every one of the
audit's `genieIds` filled in, so adding a recording appends to them.

Tests: `frontend/tests/lib/appeal-genie-ids.test.ts` — "REQ-007 …" (unit);
`e2e/appeal-genies/appeal-genies.e2e.test.ts` — "REQ-007 …" (e2e).

## REQ-008 — A re-audit that drops an original recording is never labelled "additional"

> "fix it"

`startReauditWithGenies` called a re-audit `additional-recording` whenever the
first genie was kept, even when another of the audit's recordings was missing
from the new list. It is `additional-recording` only when every original
recording is kept; otherwise `different-recording`.

Tests: `src/audit/domain/business/reaudit/test.ts` — "REQ-008 …" (int).

## REQ-009 — Genie Retry's "Find & re-run invalid genies" actually re-runs the audits

> "I'm trying to re-run the calls that fell through because the service is on now, why the fuck isn't this button working?"

In prod the run found 96 audits and never queued one. Each tick resets 5
audits through `resetFindingDerivedState`, which deleted the audit's
`audit-done-idx` rows by scanning the WHOLE index (110k rows, ~35s per scan
from a laptop), 5 scans per tick — past Deno Deploy's request budget, so no
tick ever finished and nothing was requeued. The reset now deletes those rows
by key (`deleteDoneIdxRowsForFinding`: the finding's completedAt/reviewedAt
plus the key pointer), so a tick costs a few point reads regardless of index
size.

Tests: `src/review/domain/business/review-queue/test.ts` — "REQ-009 …" (int);
`e2e/genie-retry/genie-retry.e2e.test.ts` — "REQ-009 …" (e2e).

## REQ-010 — A judged appeal closes no matter how many decisions the org has

> "okay so we can go even cheaper and actually load the fucking correct data? is that what you're saying?" / "okay worktree the fix man"

`postJudgedAudit` found an audit's judge decisions by scanning the org's whole
`judge-decided` set, capped at 1000 rows. Prod passed 1321, so an appeal whose
decisions fell past the cap read as "0 decisions" and the step quit: the
appeal stayed "pending", the overturned answer stayed "No", no result email
(x6StebJgPkhggCpqwdFQ5, judged 2026-10-12). It now reads the audit's decisions
by key, one point read per question — exact, and the same cost at any size.

Tests: `src/judge/domain/data/judge-repository/int.test.ts` — "REQ-010 …" (int).

## REQ-011 — Backfill the last 7 days of judged-but-stuck appeals, no emails

> "alright can we do a backfill script for just the last 7 days?" / "don't send"

REQ-010's bug left appeals fully judged but still "pending", answers
uncorrected. `tools/backfill-stuck-appeals.ts --days=7 [--commit]` finds every
appeal filed in the window that is still "pending" while every appealed
question has a judge decision, and re-runs `postJudgedAudit` on it with
`notify: false` — the appeal-result email is not sent. Dry run by default.
Prod dry run on 2026-10-14 found 16.

Tests: `src/judge/domain/business/appeal-close-backfill/int.test.ts` — "REQ-011 …" (int).

## REQ-012 — A Groq "output_parse_failed" falls back to the next model, never "Bot Error"

> "why did the matching IDs response error out?" / "Fix both in a worktree"

rrJvbO40W1Vk49iGFt7XC q[17] "Matching IDs" stored `answer: "Error"` with Groq's
raw 400 `output_parse_failed` (`failed_generation: ""`) as its reasoning, so the
report showed "Bot Error — Could Not Grade". `isModelDeadError` already treated
`json_validate_failed` as a reason to try the next model; `output_parse_failed`
(Groq's newer code for the same failure) was missing, so the 400 was rethrown
with no retry or fallback. It now falls back like `json_validate_failed`.

Tests: `src/audit/domain/data/groq/int.test.ts` — "REQ-012 …" (int).

## REQ-013 — The pre-review "perfect score" email fires only on a real 100%

> "so the report says 100% in the email, but it says there is a missed question, but if you click on the actual report, it says its a 96" / "Fix both in a worktree"

`stepFinalize` sent the terminate email with a hard-coded `score: 100` whenever
no answer was literally "No". An "Error" answer is neither Yes nor No, so
rrJvbO40W1Vk49iGFt7XC (24 Yes + 1 Error = 96%) mailed the rep "100%" while
listing the errored question as missed. The email now fires on the computed
`score === 100` — every answer Yes — the same score the report and the
audit-done index use; anything less waits for review.

Tests: `src/audit/domain/business/step-finalize/int.test.ts` — "REQ-013 …" (int).
## REQ-014 — The scrub page plays every recording of a multi-recording audit

> "it says on the report, there are two recordings, and they load, but the srub page does not have two recordings. Why" / "yes build it"

`/audit/scrub` hard-coded the audio bar to recording 1 (`idx=0`), so the second
recording of Pxsca8VF5NlibMlX7xP8Q could not be played from it. The bar now has
a REC tab per recording (`QueueAudioPlayer recordingCount`), and the record
details list every recording ID.

Tests: `frontend/tests/islands/queue-audio-controls.test.tsx` — "REQ-014 …" (unit);
`e2e/scrub-recordings/scrub-recordings.e2e.test.ts` — "REQ-014 …" (e2e).

## REQ-015 — Clicking a line on a multi-recording audit plays its own recording at its time

> "We have two different recordings? So why wouldn't switching to the second recording allow us to click on 00:00 of recording 2? and there is a new transcript?" / "yes build it"

The multi-recording pipeline dropped AssemblyAI's per-line times because each
recording restarts at 0:00. It now stores `recordingLineTimes` (each line's
start on its own recording) and `recordingLineIdx` (which recording) next to the
joined text, on the finding and the transcript store; step-transcribe records
which recording each transcript is so a skipped one doesn't shift the rest. The
scrub view labels where each recording starts, and a clicked line — or a
question's evidence line — switches the bar to that recording and seeks. The
grader still reads the joined text, and `utteranceTimes` stays empty for these
audits so the review/judge players (recording 1 only) never mis-seek.

Tests: `src/audit/domain/business/step-poll-transcript/test.ts`,
`src/audit/domain/business/step-transcribe/test.ts`,
`src/audit/domain/business/step-transcribe-cb/test.ts`,
`src/audit/domain/business/read-finding/int.test.ts` — "REQ-015 …" (int);
`frontend/tests/components/transcript-panel.test.tsx`,
`frontend/tests/routes/audit-scrub.test.tsx` — "REQ-015 …" (unit);
`e2e/scrub-recordings/scrub-recordings.e2e.test.ts` — "REQ-015 …" (e2e).

## REQ-016 — Backfill the line times for multi-recording audits already transcribed

> "Audits already processed would need their transcripts re-fetched from AssemblyAI to get the times back. The transcript IDs are saved on each audit, so that's doable." / "yes build it"

`tools/backfill-recording-lines.ts --id=<findingId>[,…] | --days=N [--commit]`
re-reads each audit's own AssemblyAI transcripts and stores the times only when
the rebuilt text equals the stored transcript. Dry run by default. Prod dry run
on 2026-10-19 (`--days=2`): 9 would update; Pxsca8VF5NlibMlX7xP8Q is skipped —
it has no AssemblyAI transcript ids stored.

Tests: `src/audit/domain/business/recording-lines-backfill/int.test.ts` — "REQ-016 …" (int).

## REQ-017 — Three appeal buttons instead of one "File Appeal"

> "Instead of having it hidden behind the single button, we need three buttons up top. An 'Appeal Decision' button An 'Add Genie' button An 'Direct Upload' button" / "where it is now, centered under the score. yes give the remediation queue three buttons up top with the same labelling. sure add the otehr ones first."

Agents filed judge appeals to say the audio cut out or the second genie was in
the notes, because the one "File Appeal" button led to a choice card whose
"Appeal Decision" side read like what they had just clicked. The single
button, the choice card and the recording/upload tabs are gone: the audit
report (centred under the score) and the manager remediation topbar both show
**Add Genie**, **Direct Upload** and **Appeal Decision**, in that order, each
opening its own modal.

Tests: `frontend/tests/islands/appeal-trigger-variant.test.tsx`,
`frontend/tests/components/audit-report.test.tsx` — "REQ-017 …" (unit);
`e2e/appeal-actions/appeal-actions.e2e.test.ts` — "REQ-017 …" (e2e).

## REQ-018 — Every appeal modal explains what its path does

> "behaves the way it does today, but this modal and all modals will explain more in-depth, so it'll explain that the original genie can be overwritten, and you can add more."

Add Genie still starts with every genie the audit used and can add, replace or
remove them (REQ-007/008). Each modal now says when to use it and what
submitting does: Add Genie explains that added genies are joined and audited as
one call and that overwriting the original audits a different recording;
Direct Upload explains it is for audio that isn't in Genie; Appeal Decision
explains a judge re-hears only this audit's recording.

Tests: `e2e/appeal-actions/appeal-actions.e2e.test.ts` — "REQ-018 …" (e2e).

## REQ-019 — Appeal Decision points missing-audio cases at the other modals

> "Yes add that line. AGain, these modals need to explain a bit more. If the person hits appeal decision, and sees it, there should be a button that just switches to the other modal it selected"

The Appeal Decision modal says a judge can't hear audio that isn't there, with a
button that switches straight to Add Genie (and one to Direct Upload).

Tests: `e2e/appeal-actions/appeal-actions.e2e.test.ts` — "REQ-019 …" (e2e).

## REQ-020 — One path used locks all three

> "all three lock. So with the add and upload ones, the new report gets made. if those are used and submitted, the 'view new report' button replaces all three. if they appeal decision, all 3 are replaced with 'appeal filed' etc etc"

After a submitted Add Genie or Direct Upload the three buttons become one
**View New Report** link to the new audit (a re-audit with no new id on record
stays a "Re-Audited" pill); after an Appeal Decision they become **Appeal
Filed**; while the audit waits for review they are **Awaiting Review**
(REQ-003). Same right after submitting, without a refresh.

Tests: `frontend/tests/islands/appeal-trigger-variant.test.tsx` — "REQ-020 …"
(unit); `e2e/appeal-actions/appeal-actions.e2e.test.ts` — "REQ-020 …" (e2e).

## REQ-021 — The three appeal buttons are equal size, each its own colour

> "make the fucking buttons equal size please. make them all a different color that fits the theme."

Add Genie, Direct Upload and Appeal Decision share one width (168px on the
report, 112px in the remediation topbar) and each has its own colour from the
theme: teal, blue, purple. Appeal Decision's "Add Genie instead" / "Direct
Upload instead" switches wear the colour of the button they open.

Tests: `frontend/tests/islands/appeal-trigger-variant.test.tsx` — "REQ-021 …"
(unit); `e2e/appeal-actions/appeal-actions.e2e.test.ts` — "REQ-021 …" (e2e).

## REQ-022 — The audit report is light mode

> "also make reports lightmode in general, is that possible?"

`Layout` takes `theme="light"`, which puts `theme-light` on `<body>`; that
class redefines the palette variables. `/audit/report` (the report, its
not-found and error states, and the appeal modals on it) uses it; every other
page, including the manager remediation view and `/audit/scrub`, stays dark.
The waveform reads its bar colours from the palette so it shows on light.

Tests: `frontend/tests/components/layout.test.tsx` — "REQ-022 …" (unit);
`e2e/report-light/report-light.e2e.test.ts` — "REQ-022 …" (e2e).

## REQ-023 — The scrub view is light mode too; the remediation view stays dark

> "make scrub transcript light mode too homie don't forgetti. However - will this affect the manager remediation queue?"

`/audit/scrub` (and its missing-id / not-found states) uses `theme="light"`.
It is built from the review/judge queue parts, whose dark colours are literal
hexes, so their light versions live under `body.theme-light` only: the manager
remediation, review and judge pages that share those parts keep their dark
colours. The queue audio bar's waveform reads its bar colours from the palette,
with the same white as before on dark pages.

Tests: `e2e/report-light/report-light.e2e.test.ts` — "REQ-023 …" (e2e).

## REQ-024 — Each appeal modal opens with the user's own "use this when" line, with no em dashes

> "use this when mulitple genies were used for the verification, or the wrong genie was audited." /
> "use this when the verification was not captured on a Genie" /
> "use this when you think the verificaton was graded incorrectly" /
> "say 'Wrong Genie'" / "Verificaiton is captured on a Genie? Use Add Genie" /
> "get rid of em dash" / "no fucking em dashes"

Add Genie, Direct Upload and Appeal Decision each lead with that line. The Add
Genie bullet reads **Wrong Genie:**; the Direct Upload hop reads "Verification
is captured on a Genie? Use Add Genie". No text a user sees in the three modals
(copy, labels, placeholders) carries an em dash.

Tests: `e2e/appeal-modals/appeal-modals.e2e.test.ts` — "REQ-024 …" (e2e);
`frontend/tests/islands/appeal-modal-copy.test.tsx` — "REQ-024 …" (unit).

## REQ-025 — Every Genie row in Add Genie shows its × remove button

> "where is the X?"

The × was hidden while only one Genie was listed, so the help text pointed at
nothing. It now shows on every row: with several Genies it removes that row,
and on the last one it clears the input so a different Genie can be typed.

Tests: `e2e/appeal-modals/appeal-modals.e2e.test.ts` — "REQ-025 …" (e2e).

## REQ-026 — Direct Upload warns to trim the audio to the verification

> "leave out optional say 'please trim the audio to the correct start and end times of the verification. not doing this will result in AI errors.' with ike a little warning sign."

The "Optional: trim…" paragraph is replaced by a warning callout (⚠) with that
sentence, and the trim editor no longer calls itself optional.

Tests: `e2e/appeal-modals/appeal-modals.e2e.test.ts` — "REQ-026 …" (e2e).

## REQ-027 — Direct Upload takes a dropped file as well as a picked one

> "Make this a draggable thing. Peoeple should be able to drag+drop on this window as well as clicking and going thru their finder/explorer"

Dropping an audio file anywhere on the Direct Upload modal selects it, the same
as choosing it in the file picker; the drop area highlights while a file is
dragged over it. Clicking still opens the picker.

Tests: `e2e/appeal-modals/appeal-modals.e2e.test.ts` — "REQ-027 …" (e2e).

## REQ-028 — Appeal Decision's switch buttons sit centred on their card

> "Center these on card"

Tests: `e2e/appeal-modals/appeal-modals.e2e.test.ts` — "REQ-028 …" (e2e).

## REQ-029 — The appeal modals' explainer text is two points bigger

> "up the font size for the explainers by like 2 points"

The explainer copy in Add Genie, Direct Upload and Appeal Decision (the intro,
the missing-audio callout and the trim warning) goes from 12px to 14px.

Tests: `e2e/appeal-modals/appeal-modals.e2e.test.ts` — "REQ-029 …" (e2e).

## REQ-030 — Date-leg audits carry the reservation id from QuickBase

> "can you look at a dateleg and look for that field, it should be field 148 -
> 'Reservation ID#' - can we get that on the poll and add it to the audit
> obejct?"

The date-leg poll (`getDateLegByRid`) selects field 148 ("Reservation ID#", a
lookup of the related reservation's record id through field 31) and puts it on
the audit's `record` as `ReservationId`, the same key package audits already
carry. A leg with no reservation reads 0 in QuickBase and becomes "".

Tests: `src/audit/domain/data/quickbase/test.ts` — "REQ-030 …" (int).

## REQ-031 — Package audits get their own email templates

> "A makes sense." (separate package templates per email type, picked in the
> webhook config next to the existing template)

Every email kind's webhook config takes an optional package template
(`packageEmailTemplateId`), and the judge kind a package dismissal template
(`packageDismissalTemplateId`). A package audit's email uses its package
template; a date-leg audit's uses the existing one. A package template left
unset falls back to the existing one, so nothing changes until it is picked.

Tests: `src/reporting/domain/business/webhook-handlers/res-id.test.ts` —
"REQ-031 …" (int); `e2e/webhook-templates/webhook-templates.e2e.test.ts` —
"REQ-031 …" (e2e).

## REQ-032 — Internal emails name the reservation ID, linked to QuickBase

> "1. Audit report — dateleg interal: Audit for {{reservation ID}}
> {{passedOrFailed}} / package partner: Audit for {{subjectGuest}}
> {{passedOrFailed}}. 2. Appeal decision — dateleg internal: Your Appeal for
> {{reservation ID}}: {{finalScore}} / package partner: Your Appeal Result:
> {{finalScore}}. 3. Appeal dismissal — dateleg interanl: Your Appeal for
> {{reservation ID}}: Dismissed / package partner: Your Appeal was Dismissed"
> "if no res id, fallback to guest." "no I didn't mean to drop that [the
> colon]. bare number. yes add it for the email body too, make it clickable
> with this link:
> https://monsterrg.quickbase.com/nav/app/bmhvhc7sk/table/bmhvhc72c/action/dr?rid={{resID}}"

Every email gets `{{resId}}` (the bare reservation number on a date leg; the
guest when the leg has none, and always the guest on a package), `{{resUrl}}`
(the QuickBase reservation link) and `{{resLink}}` (that number as a clickable
link for bodies, or the plain guest). `{{resNoun}}` reads "reservation" or
"guest" to match. The subjects themselves live in the prod templates.

Tests: `src/reporting/domain/business/webhook-handlers/res-id.test.ts` —
"REQ-032 …" (int).

## REQ-033 — No guest names in internal emails unless there is no res ID

> "no more guest names, just record numbers for internals unless the res ID
> isn't there. capiche??" — "record numbers" being the reservation ID.

Date-leg (internal) emails show the reservation ID wherever they showed the
guest name: the code-built pieces and the bundled default templates use
`{{resLink}}` / `{{resId}}`, not `{{guestName}}`. Package emails keep guest
names.

Tests: `src/reporting/domain/business/webhook-handlers/res-id.test.ts` —
"REQ-033 …" (int).

## REQ-034 — A VO login is tied to one department's failed audits

> "can we make a worktree so we can build a team member portal? similar to a
> manager portal, there is a queue of failed audits per department/shift."
> "anyone who logs in should be able to see the department's failed audits"
> "let's start with this for now: all audits marked with VBA PM get sent to the
> 'vbapmvo@monsterrg.com' login so a login is attached to a very specific set of
> audits." "this is a new type of dashboard, so it doesn't replace anything.
> it's just the vbapmvo login/dashboard for that specific user."

A new `vo` role. A VO login's audits are set the same way as a manager's
(Users → Scopes, departments + optional shifts); `vbapmvo@monsterrg.com` gets
`VBA PM`. It lands on `/vo`, which looks like the Manager Portal and lists that
department's failed audits. A VO with no department sees nothing.

Tests: `src/manager/domain/business/vo-portal/int.test.ts` — "REQ-034 …" (int);
`e2e/vo-portal/vo-portal.e2e.test.ts` — "REQ-034 …" (e2e).

## REQ-035 — Review with a write-up instead of Remediate; once reviewed, always reviewed

> "there is no button to remediate, there is a button to 'review' and write a
> portion about what the team member was able to review from the audit."
> "it leaves their queue and goes to the 'reviewed' side." "if a single audit is
> marked reviewed, it gets checked off for the whole department, meaning nobody
> else with that log in can 're-review' the audit or take it off the reviewed
> side. once reviewed, always reviewed."

One write-once `tm-review` record per audit (first review wins, never edited
or removed). A reviewed audit moves from To Review to Reviewed for everyone.
A manager remediating or skipping an audit does not take it off the VO queue.

Tests: `frontend/tests/lib/tm-review.test.ts`,
`frontend/tests/routes/vo-dashboard.test.tsx` — "REQ-035 …" (unit);
`src/manager/domain/business/vo-portal/int.test.ts` — "REQ-035 …" (int);
`e2e/vo-portal/vo-portal.e2e.test.ts` — "REQ-035 …" (e2e).

## REQ-036 — The Reviewed side shows whether the manager remediated

> "then a checkbox exists for if it was remediated or not." / "yes" (the box is
> display-only for the VO, ticked when the manager remediates).

Tests: `frontend/tests/routes/vo-dashboard.test.tsx` — "REQ-036 …" (unit);
`e2e/vo-portal/vo-portal.e2e.test.ts` — "REQ-036 …" (e2e).

## REQ-037 — Appeal / new recording from the VO side leaves both queues

> "can file appeal/send new recording/etc." "filing an appeal/sending new
> recording will take that audit off of the TM review queue and also the
> manager's remediation queue of course"

Tests: `frontend/tests/lib/tm-review.test.ts`,
`frontend/tests/routes/vo-dashboard.test.tsx` — "REQ-037 …" (unit);
`e2e/vo-portal/vo-portal.e2e.test.ts` — "REQ-037 …" (e2e).

## REQ-038 — The manager's queue shows "Reviewed by TM" and the write-up

> "a new column pops up for the manager on the audits, a checkbox for 'reviewed
> by TM' and allows a manager ot read the blurb the TM wrote. All this does is
> add info for the manager, it doesn't change aynthing about what the manager
> can do, meaning a manager can still file appeal/upload recording/remediate
> from there."

Tests: `frontend/tests/lib/tm-review.test.ts`,
`frontend/tests/routes/vo-dashboard.test.tsx` — "REQ-038 …" (unit);
`src/manager/domain/business/vo-portal/int.test.ts` — "REQ-038 …" (int);
`e2e/vo-portal/vo-portal.e2e.test.ts` — "REQ-038 …" (e2e).

## REQ-039 — Admins always reach the VO dashboards under "VO View"

> "anyone with a log in can enter it, but we can make it to where an admin has
> access always under the 'VO view'"

Tests: `e2e/vo-portal/vo-portal.e2e.test.ts` — "REQ-039 …" (e2e).

## REQ-040 — VO filters: dates, team member, WGS/MCC; dates default to the most recent Monday

> "also no audit history on the VO's side. just a datepicker and TM picker and
> WGS/MCC checkboxes. The date defaults to the msot recent monday. So if
> someone is opening the dash on tuesday, they're seeing monday to tuesday. if
> tehy're opening it on sunday, they're seeing m, t, w, th, f, s and sunday. On
> monday, the default is m-sunday from the previous week as well. they can
> still change this of course." / "A." (on a Monday: last week's Mon–Sun only)

Eastern time.

Tests: `frontend/tests/lib/tm-review.test.ts` — "REQ-040 …" (unit);
`e2e/vo-portal/vo-portal.e2e.test.ts` — "REQ-040 …" (e2e).

## REQ-041 — Never say "agent" in anything new

> "so agent = team member, we aren't supposed to use the term 'agent' at all...
> ever..." / "keep it out of everything new only"

Tests: `frontend/tests/routes/vo-dashboard.test.tsx` — "REQ-041 …" (unit);
`e2e/vo-portal/vo-portal.e2e.test.ts` — "REQ-041 …" (e2e).

## REQ-040 AMENDMENT — The VO filter bar spreads across the top

> "can we make this a bit more spread out across the top" (the Window presets,
> date range and WGS/MCC boxes, bunched up on the left)

The date presets and range share one row and fill the width; Sale sits at the
right edge.

Tests: `e2e/vo-portal/vo-portal.e2e.test.ts` — "REQ-040 AMENDMENT …" (e2e).

## REQ-035 AMENDMENT — The review box can't be stretched past the modal

> "also this, when I click on an audit and go to 'review', I can stretch the
> window out past the modal?"

The write-up box resizes downward only and never gets wider than the modal,
and letting go of a resize drag outside the modal no longer closes it (any
modal: the backdrop closes one only when the press starts on the backdrop).
On the dashboard a saved review now refreshes the two tables in place (filters
kept) instead of reloading the page.

Tests: `e2e/vo-portal/vo-portal.e2e.test.ts` — "REQ-035 AMENDMENT …" (e2e).

## REQ-042 — No judge comment box on Add Genie or Direct Upload

> "take the 'optional comment for judge' text fields off of the 'add genie' and
> 'direct upload' options on an audit report"

The Add Genie and Direct Upload modals have no comment field and submit no
comment. Appeal Decision keeps its comment box, and the admin "Re-run with
genies" tool keeps sending its own.

Tests: `e2e/appeal-modals/appeal-modals.e2e.test.ts` — "REQ-042: …" (e2e). Unit
and integration n/a — the modals render only after a click, and no server
behaviour changes.

## REQ-043 — The Add Genie modal's add button says "+ Add Genie"

> "can we change '+ Add Another' to '+ Add Genie' ?"

The button in the Add Genie modal reads "+ Add Genie", and the explainer line
that names the button says the same.

Tests: `e2e/appeal-modals/appeal-modals.e2e.test.ts` — "REQ-043: …" (e2e). Unit
and integration n/a — the modal renders only after a click, and this is copy.

## REQ-044 — The Genie list's label says the original is pre-filled and can be erased

> "Genie IDs for the new audit (this audit's are filled in) Change this to make
> sense? Say 'Original Genie is pre-filled below, erase if you want to remove
> the original genie': or osmething like that"

The label above the Genie rows in the Add Genie modal reads "The original Genie
is pre-filled below. Erase it if you don't want it in the new audit."

Tests: `e2e/appeal-modals/appeal-modals.e2e.test.ts` — "REQ-044: …" (e2e). Unit
and integration n/a — the modal renders only after a click, and this is copy.

## REQ-045 — A hidden audit is off the manager queue and its counts, without being deleted

> "can we remove it off ODR audits. don't delete the audit but remove it from
> department reports/department numbers. is this possible?" … "go ahead and do
> that then."

An audit in the hidden set (`audit-hidden`) no longer shows on a manager's
queue — stored or derived (`DERIVED_MANAGER_QUEUE`) — and is not counted in the
manager stats, scoped or org-wide. The reports and dashboards already skipped
hidden audits through `queryAuditDoneIndex`; the manager queue read the queue
and the index directly and did not. Nothing is deleted: the finding, its index
row and its manager-queue row stay, so un-hiding brings it back.

Tests: `src/manager/domain/data/manager-repository/int.test.ts` — "REQ-045: …"
(integration); `e2e/manager-hidden/manager-hidden.e2e.test.ts` — "REQ-045: …"
(e2e). Unit n/a — the filter is a read over stored rows; there is no pure
function worth testing apart from it.
## REQ-046 — No Appeal Decision button when there is nothing to appeal

> "why are we still displaying 'appeal decision' on invalid genie audits?" —
> "lets do that." (hide Appeal Decision when the audit has no failed questions)

An audit with no failed questions to appeal (an Invalid Genie audit has no
questions at all) shows only Add Genie and Direct Upload — on the audit report,
the manager remediation topbar and the VO audit page, which all use the same
buttons. The server already refuses such an appeal (file-appeal: "Invalid Genie
audits can only be re-audited, not appealed").

Tests: `frontend/tests/islands/appeal-trigger-variant.test.tsx` — "REQ-046: …"
(unit); `e2e/appeal-modals/appeal-modals.e2e.test.ts` — "REQ-046: …" (e2e).
Integration n/a — no server behaviour changes.
## REQ-047 — An overturned appeal waits for the team before it is final

> "if the appeal decision is to overturn, we actually have to sit there and
> review that as a team before the decision is final"
> "if the audits land in this queue, the appeal decision email isn't sent out.
> instead, the decision email awaits the final decision from this queue."
> "Mixed appeals that have ANY diff are still shelved, hold the whole appeal."

When a judge finishes an appeal and overturned ANY question (all-overturn or
mixed), the whole appeal goes to the Overturn Review queue instead of closing:
no appeal-result email, no score change, no payroll or manager-queue change, and
the appeal stays pending. An all-uphold appeal closes and emails as before. The
stuck-appeal backfill (REQ-011) never closes a held appeal.

Tests: `src/judge/domain/business/overturn-review/overturn-review.int.test.ts` —
"REQ-047: …" (integration); `e2e/overturn-review/overturn-review.e2e.test.ts` —
"REQ-047: …" (e2e); `frontend/tests/components/overturn-review-panel.test.tsx` —
"REQ-047: …" (unit).

## REQ-048 — An Overturn Review queue page, like the judge queue

> "I need a queue that is built, somewhere for me to view it, just like the
> review/judge queue view, that files only appeals that are overturned. so a
> reviewer fails it, and a judge passes it, I want to see those and be able to
> go over them with the reviewers."

Judges get an Overturn Review page (`/judge/overturn-review`, in the judge
sidebar) that shows the held appeals one at a time, oldest first, beside the
transcript: each overturned question with the bot's answer, the reviewer who
confirmed the fail, the judge who overturned it and why, and the auditor's
appeal comment. Upheld questions of a mixed appeal show as context.

Tests: `src/judge/domain/business/overturn-review/overturn-review.int.test.ts`,
`frontend/tests/components/overturn-review-panel.test.tsx`,
`e2e/overturn-review/overturn-review.e2e.test.ts` — "REQ-048: …".

## REQ-049 — Judges make the final call; reversing an overturn needs a note

> "Judges." (who finalizes) "If we reverse an overturn, that means we uphold the
> original fail, which means a note would be required yes."

On each overturned question a judge either confirms the overturn or reverses it
to an uphold; reversing requires a note, which becomes that question's uphold
reason (so it reads in the appeal-result email like any uphold). Once every
overturned question has a call, the appeal closes on the final decisions and the
appeal-result email goes out — once.

Tests: `src/judge/domain/business/overturn-review/overturn-review.int.test.ts`,
`frontend/tests/components/overturn-review-panel.test.tsx`,
`e2e/overturn-review/overturn-review.e2e.test.ts` — "REQ-049: …".

## REQ-050 — Only appeals going forward

> "only appeals going forward"

Nothing already closed is pulled into the queue; only appeals a judge finishes
after this ships can be held.

Tests: `src/judge/domain/business/overturn-review/overturn-review.int.test.ts` —
"REQ-050: …" (integration). Unit and e2e n/a — no screen shows an absence of
back-filled rows beyond what REQ-048's story already shows.

## REQ-051 — An admin off switch for the Overturn Review queue

> "sure." (to: an admin setting to bypass the queue if it backs up)

The queue is on by default. An admin can turn it off from the Overturn Review
page; while off, a judge's overturn closes the appeal and emails right away as
before. Appeals already held stay held until a judge decides them.

Tests: `src/judge/domain/business/overturn-review/overturn-review.int.test.ts`,
`e2e/overturn-review/overturn-review.e2e.test.ts` — "REQ-051: …".

## REQ-048 AMENDMENT — Overturned questions first, no judge reason, reviewer-queue look

> "IGNORE THE REASON GIVEN BY THE JUDGE, THIS IS IRRELEVANT FOR THE TIME BEING."
> "overturned questions should exist at the top."
> "also I hate this view, can we make this look more like the reviewer's queue please?"

The Overturn Review page is the reviewer queue's verdict panel: audit header
(guest, TM, record, type, overturned count), the question, defense and
accordions, an Appealed Questions list, meta chips (audit, reviewer, judge,
held), and pinned decision buttons, with the transcript on the right. The
Appealed Questions list puts overturned questions at the top, upheld after. The
judge's overturn reason is not shown anywhere on the page.

Tests: `frontend/tests/components/overturn-review-panel.test.tsx`,
`src/judge/domain/business/overturn-review/overturn-review.int.test.ts`,
`e2e/overturn-review/overturn-review.e2e.test.ts` — "REQ-048 AMENDMENT: …".

## REQ-049 AMENDMENT — Two options: Keep Overturn or Reverse Overturn (comment modal)

> "this should just be two options: keep the overturn or 'reverse overturn',
> when you hit reverse overturn the judge comment modal pops up."

Each open overturn shows exactly two buttons, Keep Overturn and Reverse
Overturn. Reverse Overturn opens the judge comment modal (same as the judge
queue's uphold modal); Submit stays disabled until a comment is typed.

Tests: `frontend/tests/components/overturn-review-panel.test.tsx`,
`e2e/overturn-review/overturn-review.e2e.test.ts` — "REQ-049 AMENDMENT: …".

## REQ-051 AMENDMENT — The on/off switch lives in Data Maintenance

> "this turn off button shouldn't exist here. You shouldn't have to open the
> queue and get into an audit for this to be an option. This button should
> exist under a tab in data maintenance."

The switch is an "Overturn Review" tab in the admin Data Maintenance modal,
showing the current state and how many appeals wait. The queue page has no
switch (it still shows a notice while the queue is off).

Tests: `frontend/tests/components/overturn-review-panel.test.tsx`,
`e2e/overturn-review/overturn-review.e2e.test.ts` — "REQ-051 AMENDMENT: …".

## REQ-048 AMENDMENT 2 — The waiting count sits above the record info

> "move the total count to somewhere above the record info?"

On the Overturn Review page, "N appeals waiting for the team" is the first line
of the panel, above the Guest / TM / Record block.

Tests: `frontend/tests/components/overturn-review-panel.test.tsx` — "REQ-048
AMENDMENT 2: …" (unit). Integration and e2e n/a — layout only, no data or flow
change; the panel's e2e stories still drive the page.

## REQ-048 AMENDMENT 3 — No "Bot No · Judge Overturned" badge

> "we do not need to know this info at all" (the BOT NO · JUDGE OVERTURNED badge)

The Overturn Review panel shows no verdict badge above the question.

Tests: `frontend/tests/components/overturn-review-panel.test.tsx` — "REQ-048
AMENDMENT 3: …" (unit). Integration and e2e n/a — layout only; the panel's e2e
stories still drive the page.

## REQ-049 AMENDMENT 2 — The appeal-sent confirmation is a bottom-right toast

> "the confirmation for the appeal we just sent out shouldn't exist on this page
> at all? ... have a pop up in the bottom right corner about it, not on the
> actual info panel"

When the team's last call closes an appeal, "Appeal <id> is final — appeal
result email sent." pops up as a toast in the bottom-right corner and fades
after a few seconds. The info panel never shows it.

Tests: `frontend/tests/components/overturn-review-panel.test.tsx` — "REQ-049
AMENDMENT 2: …" (unit); `e2e/overturn-review/overturn-review.e2e.test.ts` —
"REQ-049: …" and "REQ-049 AMENDMENT: …" assert the toast and its absence from
the panel (e2e). Integration n/a — no backend change.

## REQ-052 — The Overturn Review queue has the audio player every queue has

> "Why is there not an audio player on it?"
> "put the fucking audio player that is available on every fucking queue onto
> this queue"

The Overturn Review page carries the same bottom-bar audio player as the review
and judge queues: play/pause, ±5s skip, waveform scrubbing, speed, REC tabs for
multi-recording calls, and the queue's audio hotkeys (Space/P, ←/→, ↑/↓). It
plays the recording of the appeal on screen and switches to the next appeal's
recording when the queue moves on. The bar's decision hotkeys are not bound on
this page.

Tests: `frontend/tests/components/overturn-review-panel.test.tsx` — "REQ-052: …"
(unit); `e2e/overturn-review/overturn-review.e2e.test.ts` — "REQ-052: …" (e2e).
Integration n/a — no backend change; the page reads the existing
`/audit/recording` endpoint.

## REQ-053 — Managers configure their "worst fails" question order on a Configure tab

> "for the manager view, I want them to configure their own list of 'worst
> fails'." "I want the manager to have a 'configure' tab that lets them drag
> each question on the list." "Where the top of the list is the worst one.
> They can click and drag the question object box and move it up and down in
> the interactive list" "I want a gradient that runs for all 25 internal audit
> questions from dark red to orange to yellow to green" "Don't change anything
> other than adding this configure tab and how its behavior lists the
> remediation items."

The manager sidebar gains a Configure tab (`/manager/configure`) with a
"Configure question order" list of all 25 internal audit questions. Each
question is a box that can be dragged up or down, or moved with its ↑/↓
arrows; the top is the worst. Boxes are colored by position on one gradient —
dark red at the top, then orange, yellow, green at the bottom. The order saves
when a box is dropped; "Reset to default" restores the default order.
Questions are matched by name; one the list doesn't know yet sits at the
bottom.

Default order (1 = worst): Income; MCC Recurring Charges Disclosed?; MCC Not
Egregious?; Married/Cohab Qualifier Question; Single Qualifier Question;
Understand Reschedule Process; Major CC; US or Canadian Citizen?; Age;
Attending Presentation Together?; Matching IDs; Active Bankruptcy; 9% Service
Fee; Taxes; TimeShare Owner; No Group Travel; Preview 15 Months; # in Room;
Correct Location; Correct Days & Nights; No Pets; Credit Card Number is Not
Read on VO?; Confirmation Expectations; Phone Number; Guest Name.

Tests: `frontend/tests/lib/question-order.test.ts` — "REQ-053 …" (unit);
`src/manager/domain/business/question-order/int.test.ts` — "REQ-053 …" (int);
`e2e/question-order/question-order.e2e.test.ts` — "REQ-053 …" (e2e).

## REQ-054 — The remediation queue lists the worst failed questions first

> "this order that they configure, by default the audits with the worst failed
> questions go to the top" "the checkmark box for 'order by question failed'
> is checked, when they uncheck it, it orders by most recent" "[the sort
> dropdown] stay[s] and only applies when the box is unchecked (or if a user
> hits the drop down and clicks something, the checkbox releases)"

The Manager Portal's queue has an "Order by question failed" checkbox, checked
by default. Checked, an audit ranks by its worst failed question on its
department's list; ties go to the next-worst failed question, then the most
recent audit. Unchecked, the queue orders by most recent, and the existing
Sort dropdown applies; picking anything from the dropdown unchecks the box.

Tests: `frontend/tests/lib/question-order.test.ts` — "REQ-054 …" (unit);
`frontend/tests/routes/api/manager-queue.test.tsx` — "REQ-054 …" (unit);
`e2e/question-order/question-order.e2e.test.ts` — "REQ-054 …" (e2e).

## REQ-055 — The question order belongs to the department; VO dashboards follow it

> "the VO dashboard should follow the same, however the VOs cannot make their
> own order. Only a manager can. So a department needs to have a 'question
> order' list or something like that on the department object itself so any
> dashboard for that department has the ability to follow the master list
> created by the manager."

The order is stored per department, not per manager. Every audit is ranked by
its own department's list, so a queue spanning several departments mixes
lists correctly. A manager edits the list of any department in their scope
(a department picker shows when they have more than one); managers sharing a
department share its list, the last save wins, and the tab shows who changed
it last and when. An admin can edit any department's list, and edits a
manager's departments when viewing as that manager. The VO dashboard orders
its To Review side the same way, with the same checkbox, but a VO login can
never change the list.

Tests: `src/manager/domain/business/question-order/int.test.ts` — "REQ-055 …"
(int); `frontend/tests/routes/vo-dashboard.test.tsx` — "REQ-055 …" (unit);
`e2e/question-order/question-order.e2e.test.ts` — "REQ-055 …" (e2e).

## REQ-056 — Failed questions on a queue row show their severity color

> (agreed in discussion: "Colors belong to the position, not the question …
> The same colors appear on the failed-question chips in the queue, so a
> manager can see why an audit is near the top." — "Yes")

On the manager queue and the VO To Review side, a row's failed questions are
listed worst-first and each carries its color from the department's gradient.

Tests: `frontend/tests/routes/api/manager-queue.test.tsx` — "REQ-056 …"
(unit); `e2e/question-order/question-order.e2e.test.ts` — "REQ-056 …" (e2e).

## REQ-056 AMENDMENT — Questions match by their display label too

Queue rows carry each failed question's display label (`MCC Egregious` for
`MCC Not Egregious?`, `Pet Policy` for `No Pets`, … — see
`src/core/business/question-labels/mod.ts`), so the ranking and the colors
match a question by its header or its label, and the Configure list shows the
labels, with the full question on hover.

Tests: `frontend/tests/lib/question-order.test.ts` — "REQ-054: a queue row
that carries a question's display label …", "REQ-056: labels sort …", "REQ-056:
a label's position …" (unit); `e2e/question-order/question-order.e2e.test.ts` —
"REQ-056: …" and "REQ-053: …" (e2e).

## REQ-053 AMENDMENT — Cards move while you drag

> "when dragging, can't the top one move? … I have income dragged, but nothing
> is moving, just the line. Can we have the cards actually move."

While a question is being dragged the list re-sorts live: the other cards
slide out of the way and the carried card's slot follows the cursor, the top
card included. Letting go saves the order.

Tests: `e2e/question-order/question-order.e2e.test.ts` — "REQ-053 AMENDMENT: …"
(e2e). Unit/integration n/a — drag behavior in the browser only; the saved
order's storage is covered by REQ-053's integration tests.

## REQ-053 AMENDMENT 2 — Save button, "most severe" wording, ask before leaving unsaved

> "I change the order and it says it saved, then I go to the queue, and the MCC
> disclosed question failing audit should now be at the top but it isn't. I
> think it would be better if we force a user to hit 'save' on the config."
> "change the wording to 'top is the most severe'" "if someone tries to click
> off the config without saving, a modal pops asking."

Dragging, the arrows and Reset to default only change the list on screen; the
order is kept only when the manager clicks Save (this replaces REQ-053
AMENDMENT's save-on-drop). The page reads "Top is the most severe" and names
the department being edited. Clicking a link off the page with unsaved changes
opens a modal — Save and leave / Leave without saving / Stay; closing or
reloading the tab gets the browser's own warning.

(The reported queue miss: the save had gone to VBA AM — the first of the demo
login's two departments, which the page opened on — while the audit was in VBA
PM. Naming the department being edited addresses that.)

Tests: `e2e/question-order/question-order.e2e.test.ts` — "REQ-053 AMENDMENT 2:
…" (e2e). Unit/integration n/a — browser behavior only; the saved order's
storage is covered by REQ-053's integration tests.

## REQ-055 AMENDMENT — A manager's Save applies to all their departments

> "it's still not persisting to the queue … I went back and changed income back
> to 1, and saved, and the queue still has mcc disclosed at the top. this should
> instantly reflect." — asked what one Save should change for a manager with
> several departments: "All my departments".

(Cause of the report: the second save went to VBA AM — the Configure link
reopened on the first department — while the audits were in VBA PM.)

A manager edits ONE list: Save writes that order to every department in their
scope, so their whole queue follows it at once, and there is no department
picker. The page names the departments it applies to and that managers sharing
one of them share its list. Opened, it shows the most recently saved list among
those departments. Lists are still stored per department, so the VO dashboard
and other managers of those departments follow the same order. An admin
viewing as a manager edits that manager's list the same way; an admin with no
`?as=` still picks one department at a time.

Tests: `src/manager/domain/business/question-order/int.test.ts` — "REQ-055
AMENDMENT …" (int); `e2e/question-order/question-order.e2e.test.ts` — "REQ-055
AMENDMENT …" and "REQ-055: …" (e2e). Unit n/a — storage and page behavior.

## REQ-057 — Old open items come off the manager and VO queues without being deleted

> "go on prod and delete all unreviewed/unremediated items from the manager and
> VO team queues … Do not delete the audits, just hide them from the view. ONLY
> for audits prior to this week. So any audits that landed before monday
> November 9th, 2026 should be taken out of the queue. All audits that landed ON
> and AFTER November 9th, 2026 should still be there." — asked how: "New
> 'archived' flag".

One org-level queue archive (`manager-queue-archive`: a cutoff, who set it,
when). An OPEN queue item (not remediated, skipped or out for appeal) whose
audit landed (completedAt, else addedAt) before the cutoff is off the manager
queue, the VO dashboard, the Operations Portal and the queue counts/badge. Items
on or after the cutoff stay; closed items stay on the Completed side; reports,
dashboards, audit history and team-member pages are untouched; nothing is
deleted. An old audit that comes back to the queue from a denied appeal AFTER
the archive was set shows again — that is new work. Clearing the archive brings
everything back. Prod is set to Monday 2026-11-09 00:00 ET.

Tests: `frontend/tests/lib/queue-archive.test.ts` — "REQ-057 …" (unit);
`src/manager/domain/data/manager-repository/queue-archive.int.test.ts` —
"REQ-057 …" (int); `e2e/queue-archive/queue-archive.e2e.test.ts` — "REQ-057 …"
(e2e).

## REQ-058 — The daily reports' group cards show the appeal numbers

> "I need the daily reports across all departments to have info on appeal
> numbers" — "Appealed: 40 / Overturned: 3"; "Overturned over the number
> decided"; pending: "Pending works too and yes".

Every weekly-type digest report (the daily-sent department reports) shows, on
each group card in the email and on the full report:
`Appealed: 40 (5 pending) · Overturned: 3 / 35 decided`. Appealed = audits in
the report with an appeal; pending = still with a judge; decided = the rest;
overturned = decided appeals that overturned at least one question (a partial
overturn counts). No pending drops the bracket; no appeals reads `Appealed: 0`.

Tests: `src/reporting/domain/business/weekly-digest/test.ts` — "REQ-058 …"
(unit); `e2e/appeal-shift/appeal-shift.e2e.test.ts` — "REQ-058 …" (e2e). Int
n/a — pure aggregation over rows REQ-059's int test proves are populated.

## REQ-059 — Each failed audit on the full report shows its appeal decision

> "for individual audits … overturned appeals show the score change. obviously
> on overturned appeals, the new score should display under the 'score' column,
> but stakeholders want to see the shift." — partial: "its overturned with score
> shift, yes it would count towards it".

The full report's Failed Audits table gets an Appeal Decision column: NOT
APPEALED, PENDING, DENIED, or OVERTURNED with the score shift (`92 → 96`); the
Score column shows the current score. A partial overturn still failing lists
its overturned categories struck through after the ones still failing. Rows get
the outcome and shift from the appeal record, recovered from the judged finding
for appeals decided before outcomes were stamped.

Tests: `src/reporting/domain/business/weekly-digest/test.ts` — "REQ-059 …"
(unit); `src/reporting/domain/business/email-report-engine/test.ts` —
"REQ-059: queryReportData …" (int); `e2e/appeal-shift/appeal-shift.e2e.test.ts`
— "REQ-059 …" (e2e).

## REQ-060 — Audits overturned to 100% get their own list on the full report

> "When you click 'see full report', there is an appeal report that shows 100%
> audits that were appealed. But on the main email, only the failing audits
> still show." — where: "Each card"; categories struck through: "yes".

An audit an appeal brought to 100% counts as a pass and leaves Failed Audits.
On the full report, each team member's card lists them under "Overturned
Appeals (n)" with the score (100%), the overturned categories struck through
and `OVERTURNED 92 → 100`; the card's summary line adds "· n overturned". The
email does not itemise them.

Tests: `src/reporting/domain/business/weekly-digest/test.ts` — "REQ-060 …"
(unit); `src/reporting/domain/business/email-report-engine/test.ts` —
"REQ-059: queryReportData …" (int, overturned categories);
`e2e/appeal-shift/appeal-shift.e2e.test.ts` — "REQ-060 …" (e2e).

## REQ-061 — The plain table reports' Appeal column shows the score shift

> "Show shift."

In the classic table reports (and their CSV), a decided appeal reads
`Overturned 92 → 100` (full or partial) or `Denied`, instead of "Complete".

Tests: `src/reporting/domain/business/email-report-engine/test.ts` — "REQ-061
…" (unit + int). E2e n/a — the table reports are email/CSV only; no page
renders them.

## REQ-058 AMENDMENT — the appeal line is set smaller

> "can you make the font a bit smaller here" (on "Appealed: 5 (1 pending) ·
> Overturned: 2 / 4 decided").

The group card's appeal line is 13px (was 15px) in the email and the full
report, under the 16px Results headline.

Tests: `src/reporting/domain/business/weekly-digest/test.ts` — "REQ-058
AMENDMENT …" (unit). Int/e2e n/a — a style value; the REQ-058 story still
shows the line.

## REQ-060 AMENDMENT — Failed Audits and Overturned Appeals columns line up

> "these columns need to be aligned?" (Audit ID / Score / Categories / Appeal
> Decision drifting between the two tables in a card).

Both tables in a card use one fixed column layout (same widths, `table-layout:
fixed`), so every column starts at the same x in both.

Tests: `src/reporting/domain/business/weekly-digest/test.ts` — "REQ-060
AMENDMENT …" (unit); `e2e/appeal-shift/appeal-shift.e2e.test.ts` — "REQ-060
AMENDMENT …" (e2e). Int n/a — layout only.

## REQ-058 AMENDMENT 2 — the appeal numbers never run into "% Fail"

> "on the full report card, why the fuck is the text pressed against the other
> text here?" (the full report seen inside the mockup email: "5% FailAppealed: 6
> …").

The full report's Results/appeal row was a flex row spaced by `gap` /
`justify-content`, which the mail client didn't apply. It is now the same
two-cell table the email uses: Results in its own cell with 16px to its right,
the appeal numbers right-aligned — spaced in any browser or mail client.

Tests: `src/reporting/domain/business/weekly-digest/test.ts` — "REQ-058
AMENDMENT 2 …" (unit); `e2e/appeal-shift/appeal-shift.e2e.test.ts` — "REQ-058
AMENDMENT 2 …" (e2e, measured at 1100px and 640px). Int n/a — layout only.

## REQ-060 AMENDMENT 2 — the collapsed cards' summaries line up

> "please line these up man" (Aubri Long / Bryan Lopez summary lines: the
> score and "· n failed" start at different places).

Every card's summary line puts the name (200px), the score (120px) and the
failed count (100px) in fixed-width slots; "· n overturned" and "· n genie
invalid" follow. The score and counts start at the same x on every card,
whatever the name's length.

Tests: `src/reporting/domain/business/weekly-digest/test.ts` — "REQ-060
AMENDMENT 2 …" (unit); `e2e/appeal-shift/appeal-shift.e2e.test.ts` — "REQ-060
AMENDMENT 2 …" (e2e). Int n/a — layout only.

## REQ-040 REVISION — a window the VO picks has no Monday cut-off

> "On monday, the default is m-sunday from the previous week as well. they can
> still change this of course." (REQ-040)

The Monday cut-off (last week only, ending Sunday 23:59 ET) belongs to the
DEFAULT window. A window the VO picks with no end date — "All time" is
`since=0` — runs to now; before, on a Monday it still ended Sunday night and hid
every audit that landed that day. Found because the REQ-055 and REQ-057 stories
failed every Monday on develop; REQ-055's story now opens the VO dashboard on
"All time", since the window isn't what it tests.

Tests: `frontend/tests/routes/vo-dashboard.test.tsx` — "REQ-040: a window the
VO chose …" (unit); `e2e/queue-archive/queue-archive.e2e.test.ts` — "REQ-057 …"
(e2e, `/vo?since=0` on a Monday). Int n/a — query-string parsing only.
## REQ-062 — Going Back on a held appeal takes it out of Overturn Review

> "Why would an overview item exist in this queue that I can't even get past?
> We can't decide because the judge already decided" … "fix it now"

Prod `BFMtkgGdz22suzZbpgZDi`: the judge overturned the last question (the appeal
was held), pressed Back, decided it again as uphold, and the appeal closed as
upheld — but its Overturn Review row stayed, showing "Upheld by the judge —
nothing to decide here" with no way past it. Now: the judge's Back on a
question of a held appeal releases the hold (the row goes, the appeal loses
`overturnReviewHeldAt`, it is pending again until the judge decides again, which
holds or closes it afresh). An appeal that closes without any overturn removes
any leftover hold. The Overturn Review queue never lists an appeal with no
overturned question — it drops such a leftover row on sight — so the queue can
never show an item nobody can decide.

Tests: `src/judge/domain/business/overturn-review/overturn-review.int.test.ts` —
"REQ-062: …" (int); `e2e/overturn-review/overturn-review.e2e.test.ts` —
"REQ-062: …" (e2e). Unit n/a — the behavior is storage and queue state, no pure
logic.
## REQ-063 — Next Audit after YES opens the next audit, not "All caught up"

> "after I complete a package audit, I always get this screen … this is after I
> type 'yes' to submit and move forward. Yet, when I go back to the dashboard
> and hit the queue, I have more. So 'all caught up' isn't true."

Finishing an audit's last question with the Y/N keys swaps the panel (and the
hidden `#hx-email` in it) for "All questions decided"; typing YES then cleared
the held reviewer, so Next Audit asked `/api/review/next-fragment?reviewer=`
(blank), the API refused it, and the page drew "All caught up" while audits
were still queued. Reproduced locally on both package and internal audits. Now
Next Audit reads the reviewer from `#queue-content[data-reviewer]`, which no
swap replaces, and the fragment claims for the logged-in user whenever the
reviewer it is given is blank.

Tests: `frontend/tests/lib/review-next.test.ts` — "REQ-063: a blank reviewer
falls back to the logged-in user" (unit); `e2e/next-audit/next-audit.e2e.test.ts`
— "REQ-063: after YES on a package audit …" and "REQ-063: after YES on an
internal audit …" (e2e). Int n/a — no storage behavior changed.
## REQ-064 — A failed next-audit load is an error, never "All caught up"

> "So 'all caught up' isn't true."

When `/review/api/next` refuses a request (`{ error }`), the next-audit fragment
shows "Couldn't load the next audit" with the reason, a Retry and a Dashboard
link. Only a real empty claim shows "All caught up".

Tests: `frontend/tests/lib/review-next.test.ts` — "REQ-064: a server error is an
error, not an empty queue" (unit). Int n/a — no storage behavior; e2e n/a — after
REQ-063 the UI can no longer send the request the API refuses.
## REQ-065 — Deleting an audit nullifies it: out of every report, kept in Firestore

> "Let's make sure that when we delete an audit, it disappears from all
> reporting, however we can still see the audit in the firestore for research
> purposes. Other than that, the audit effectively disappears from all indexes,
> all reports, all views, nobody but admins can see it"

The admin dashboard's Find Audit → Delete no longer erases the audit. It
nullifies it (`nullifyFinding`, POST `/admin/nullify-finding`, admin session
only, which records who did it). The audit document and transcript stay in
Firestore, stamped `nullifiedAt` / `nullifiedBy`, plus an `audit-nullified`
marker. Everything that makes it count is removed: its audit-history row (audit
history, record search, email reports and weekly sheets read it), its
completed-audit stat, its chargeback and wire-deduction (payroll) entries, its
question-failure counts, its failed-audits rows, and every review, judge and
manager queue entry. It is hidden, so every hidden-filtered read drops it. The
marker stops any writer from indexing it again (re-review, flips, backfills,
index repair, the record-search self-heal, restore-from-duplicate), and appeals
and re-audits of it are refused.

The old delete looked up the audit-history row's key with a scan capped at 1000
rows. On an org with tens of thousands of rows it missed, so the row (and the
completed stat, the same way) stayed behind and the audit kept showing in
reports. Nullify sweeps both indexes with uncapped keys-only scans.

Tests: `src/audit/domain/business/nullify/nullify.int.test.ts` — "REQ-065: …"
(int); `e2e/nullify-audit/nullify-audit.e2e.test.ts` — "REQ-065: Delete on the
dashboard takes the audit out of record search" (e2e). Unit n/a — the behavior
is storage state and write guards, no pure logic.
## REQ-066 — A nullified audit's report link still opens, marked NULLIFIED

> "when the report is generated and an email is sent - that's fine, it can stay
> there and people will be able to click an email, but the report is marked with
> some big thing on the UI like "NULLIFIED""

`/audit/report?id=` for a nullified audit still renders the report for anyone
with the link, under a full-width red NULLIFIED banner. The banner shows the
date, says the audit counts toward no score, report or payroll, and names who
nullified it only to admins. The appeal buttons are gone.

Tests: `frontend/tests/components/audit-report.test.tsx` — "REQ-066: a
nullified audit's report carries a NULLIFIED banner and no appeal buttons"
(unit); `e2e/nullify-audit/nullify-audit.e2e.test.ts` — "REQ-066: the emailed
report link still opens a deleted audit, marked NULLIFIED" (e2e). Int n/a — the
storage side is REQ-065's.
## REQ-067 — A report link to an audit that no longer exists says so instead of crashing

> "So when I deleted the audit, this is what the link is?" (a 502
> OUT_OF_MEMORY page)

`GET /audit/finding` for an id it couldn't find ran a debug scan of up to
50,000 audit-finding documents, bodies included, across every org. That ran the
deployment out of memory on any report link to an audit the old delete had
erased. It now answers "not found" straight away, and the report page shows its
existing "No audit finding with id …" notice.

Tests: `e2e/nullify-audit/nullify-audit.e2e.test.ts` — "REQ-067: the report
link of an audit that no longer exists says so instead of crashing" (e2e).
Unit n/a — no logic left, the scan is deleted; int n/a — the emulator holds too
few audits for the scan to exhaust memory, so only the page outcome is testable.
## REQ-066 AMENDMENT — the NULLIFIED banner is smaller

> "okay lets make that a little smaller perhaps.."

The banner keeps its red border, NULLIFIED headline and explanation, but at
about half the size: a 26px headline (was 56px) and tighter padding, so it
stands no taller than 90px (it was 135px).

Tests: `e2e/nullify-audit/nullify-audit.e2e.test.ts` — "REQ-066 AMENDMENT: the
NULLIFIED banner is smaller — still a red alert, no taller than 90px" (e2e).
Unit n/a — a size is only measurable in a browser; int n/a — no storage change.
## REQ-068 — A destination question cache with no expiry is a miss, not forever

> "why don't we handle a destination without an expiry cache via code?"

The May 6 KV → Firestore migration wrote the question caches for destinations
66, 70 and 1302 without `_expiresAt`, so they never expired and step-prepare
served the May questions until 2026-12-02 (audit `Q3Bsog0LydvGYww6b79kr` was
asked "$150" while QuickBase said "$200"). `getCachedQuestions` now reads
through `getStoredChunkedExpiring`, which treats a cache entry with no expiry
as a miss: step-prepare asks QuickBase again and `cacheQuestions` rewrites the
entry with its 10-minute TTL. The last-known-good fallback keeps no expiry on
purpose and is unchanged.

Tests: `src/audit/domain/data/audit-repository/int.test.ts` — "REQ-068: a
destination's cached questions with no expiry are a cache miss…", "REQ-068:
questions cached by the app (10-minute expiry) are still served…", "REQ-068:
re-caching a destination that had no expiry leaves it expiring in 10 minutes…"
(int). Unit n/a — the rule is about what is stored in Firestore, proven against
the emulator. E2e n/a — no page shows the question cache.
## REQ-069 — Every Eastern midnight, freeze each reviewer's day into Firestore

> "The snapshot should save every midnight to a firestore so we can just read
> that snapshot on the retries" · "build the thing that accurately snapshots the
> reviewer's stats at midnight" · Average Time "per audit" · judges "no" ·
> "m:ss"

At Eastern midnight the app saves one `reviewer-daily-snapshot` document for
the Eastern calendar day that just ended (00:00:00.000 → 23:59:59.999
America/New_York, 23 or 25 hours on DST days). Each row is one Team Member:
**Count** = audits they reviewed that day; **Average Time** = mean gap between
their consecutive audit completions that day, gaps over 15 minutes dropped as
breaks — the Reviewer Leaderboard's Avg Handle math, now one shared function
(`reviewer-cadence`) — stored in ms and as `m:ss` (blank when the day gave no
gap). Only users with role `reviewer` count: judges never become `reviewedBy`,
and an admin pencil-flip that stamps an admin as `reviewedBy` is not a review.
Deleted (nullified) and duplicate-hidden audits are left out. The index is read
live, never from the dashboard's 30s cache.

The document is written once (`setStoredIfAbsent`) and kept forever: later
ticks, retries and racing isolates read back the first answer and never
recompute it. An hourly cron takes it at the first tick after Eastern midnight
and catches up an hour later if that tick is lost.

Tests: `frontend/tests/lib/reviewer-daily-snapshot.test.ts` — "REQ-069: …"
(unit: Eastern day window incl. DST, m:ss, per-audit count + mean gap, reviewer
filter, ordering, shared cadence); `src/cron/domain/business/reviewer-daily-snapshot/snapshot.int.test.ts`
— "REQ-069: …" (int: saved to Firestore, written once, fresh read, nullified
excluded, empty day). E2e n/a — no page shows the snapshot; the sheet that will
read it is the next requirement.

## REQ-070 — Post each night's reviewer snapshot to the `audits_completed` sheet

> "can you update a google sheet every morning? … the tab called
> 'audits_completed', there are these colmns: Date Team Member Count Average
> Time" · "can we run at 12 am, then have a normal re-run policy that lasts for
> 24 hours? … read that snapshot on the retries" · "No let's just autowrite to
> the sheet."

Every hourly tick, after freezing yesterday (REQ-069), the app appends that
day's frozen rows to the `audits_completed` tab of the spreadsheet in
`AUDITS_COMPLETED_SHEET_ID`, one row per Team Member: **Date** (YYYY-MM-DD,
Eastern) | **Team Member** | **Count** | **Average Time** (m:ss). It signs in
with the service account in `SHEETS_SA_S3_KEY` (the Firebase account,
`credentials/firebase-sa.json`, shared on the sheet as Editor).

Retries post the saved snapshot, never a fresh query. A day is posted at most
once: a permanent `posted` marker, a 10-minute lease against two isolates
posting together, and rows whose Date + Team Member are already on the tab are
skipped. A failed post is retried every hour for the rest of the Eastern day;
at the next midnight a still-unposted day is marked given up and logged once
(the snapshot stays in Firestore). A day nobody reviewed posts no rows.

Tests: `frontend/tests/lib/reviewer-snapshot-sheet.test.ts` — "REQ-070: …"
(unit: column order, empty day); `src/cron/domain/business/reviewer-daily-snapshot/sheet.int.test.ts`
— "REQ-070: …" (int, Sheets fake: posted at midnight, never twice, rows already
on the sheet skipped, retry posts the frozen numbers, given up after 24h).
E2e n/a — a cron writing to Google Sheets; no page shows it.

## REQ-071 — a multi-genie audit retries every genie it couldn't download

> "So when the pipeline initially asked for it, it came back as null, and we
> just kept moving on? Why the fuck would the code do that?" · "Retry any genie
> number? IT doesn't matter how many there are, retry all of them?" · "build
> the worktree that retries all fucking genies. Let's do that first."

Incident: appeal re-audit `p3Sc2R9vvJsM81xvDgezx` listed genies 27752151 and
27752441. The second download came back null once, step-init skipped it, and
the audit scored the original call alone (same 92, one audio on the report).

Step-init's multi-genie path now puts ANY missing (retryable) genie on the
10-minute retry ladder (4 attempts), not only "every genie missing". The
genies that did download stay in S3 under the job and are reused on the
retry; Genie is asked only for the ones still missing. Once all are in, the
audit goes on with every recording, stitched in genie order. Unchanged: when
the ladder runs out with a genie still missing, the audit goes on with what it
has (holding those audits is a later decision), and Bulk Genie Retry
(`skipGenieRetry`) never waits.

Tests: `src/audit/domain/business/step-init/partial-retry.int.test.ts` —
"REQ-071: …" (int: partial miss retries, retry re-asks only the missing genie,
all in → stitched, ladder exhausted → goes on, skipGenieRetry → no wait).
Unit n/a — the logic is the step handler against S3 + queue, covered at int.
E2e n/a — a background pipeline step; no page drives it.

## REQ-072 — a Genie recording is dead only under 15,000 bytes

> "the genie is 13 seconds?!" · "Why the fuck do we have two of these .." ·
> "get rid fo the 1024 bytes. get rid fo te 50k bytes. what if we put 15k?"

Incident: appeal re-audit `J_gB8Q8BVZIEjRB7xruPe`. Genie 27752441 was a real
13.3-second follow-up call (40,168 bytes) covering the two questions the
original audit failed ("No Pets", "Attending Presentation Together?"). The
downloader rejected it on all four tries as
`DEAD_URL: file is 40168 bytes (< 50000 min)`, and the audit ran on the
original call alone.

The downloader had two size floors: 1,024 bytes (from the first commit) and
50,000 bytes (added on top in March). The second made the first dead code and
cut every recording under ~16.7 s. Both are replaced by ONE floor: under
15,000 bytes (~5 s at Genie's 24 kbps) is a dead URL. The content-type and
magic-byte checks are unchanged.

Tests: `src/audit/domain/data/genie/min-bytes.int.test.ts` — "REQ-072: …"
(int, stubbed Genie: 40,168 bytes downloads, exactly 15,000 downloads, 14,999
rejected, 500 rejected).
Unit n/a — the floor lives inside the download call against Genie's HTTP API,
covered at int.
E2e n/a — a background download step; no page drives it.
