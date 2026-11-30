# Aivorah World & You Service

Standalone microservice for "The World & You" — GK Fact, On This Day, Fun
Challenge, Current Affairs, and the comprehension quiz — extracted from
`ai-mentor/server`.

## Structure

```
routes/
  daily-tidbit.js   — thin route handlers: GET /, POST /quiz, POST /quiz-complete
  world.js          — thin route handler: GET /daily
services/
  dailyTidbit.js    — GK Fact generation, Current Affairs fetch/fallback,
                       quiz generation + option normalization, XP leveling
  world.js          — On This Day + GK Fact + Fun Challenge generation,
                       Current Affairs fetch/fallback (separate cache/prompt
                       set from dailyTidbit.js — both currently generate
                       overlapping content independently, not yet unified)
  supabase.js       — Supabase client
```

## Setup

```bash
npm install
cp .env.example .env   # fill in real keys
npm run dev             # nodemon, or `npm start` for a plain run
```

Runs on `PORT` (default `3010`).

## Endpoints

- `GET /daily-tidbit?grade=&bust=&currentAffairs=1` — today's GK Fact (grade-specific, cached per day); `currentAffairs=1` also adds the old current-affairs item. Answers within ~2 s: if the AI is slow a checked fact is returned with `partial: true`
- `POST /daily-tidbit/quiz` — generate 2 MCQ comprehension questions from a current-affairs article
- `POST /daily-tidbit/quiz-complete` — award XP for quiz results
- `GET /world/daily?grade=` — On This Day (3 real events from Wikipedia's feed, child-safe filter), Fun Challenge (AI; a ready-made puzzle with `partial: true` if the AI is slow). Every grade is prepared at start-up and when the date changes (`PREWARM=off` disables)
- `GET /health`

## Current Affairs (`/current-affairs`)

The daily news digest and the weekly quiz shown in the app's
The World & You → Current Affairs tab. **This service is the source of truth**
(moved here from aivorah-attendance-service, which now only forwards old app
versions' `/current-affairs` calls to this service).

```
current-affairs/
  routes/       digest, story, quiz, progress, admin (content tool)
  services/     content (age groups, stories), quiz, progress, rewards, analytics
  middleware/   auth.js (student = token email), adminAuth.js (editor allowlist)
services/firebaseAdmin.js   — verifies Firebase ID tokens
tests/current-affairs/      — supertest + an in-memory Supabase fake
```

- Tables `ca_*` and the `ca_apply_progress()` function: aivorah-db migrations
  (`0023_current_affairs.sql` and later).
- **No approval step.** The pipeline below publishes 6 stories a day and one
  quiz question per story automatically (`status 'published'`,
  `reviewed_by 'auto'`; stories keep `is_true_fact = false`, since no person
  checked them). An Aivorah admin can still edit a live story or question, or
  take it down, in the admin content tool; taking a story down also removes
  its quiz questions.
- Environment: see the Current Affairs block in `.env.example`
  (`FIREBASE_SERVICE_ACCOUNT_B64`, `AUTH_ENFORCE` — never `monitor` in production).

Endpoints: `GET /current-affairs/digest/today`, `GET /current-affairs/digest/list`,
`GET /current-affairs/story/:id`, `GET /current-affairs/quiz/week`,
`POST /current-affairs/quiz/check`, `POST /current-affairs/quiz/submit`,
`GET /current-affairs/progress/:studentEmail`,
`POST /current-affairs/progress/{digest-complete,story-read,quiz-complete}`,
`/current-affairs/admin/*` (editors only), `/current-affairs/pipeline/*` (scheduler only, below).

### GK Facts — important days calendar (`/current-affairs/gk`)

Public (no sign-in), no database: 390 events across the year from the
"Important Days of India & World" GK book, bundled as
`current-affairs/data/gk-events.json` and served by `services/gk-facts.js`.

`GET /current-affairs/gk/today` (India date), `/gk/date?date=MM-DD|YYYY-MM-DD`,
`/gk/event?name=…`, `/gk/search?q=…&top_k=5` (TF-IDF), `/gk/quiz?date=MM-DD&num=3`,
`/gk/upcoming?days=7`, `/gk/calendar?month=1-12`.

To rebuild the data from the PDF:
`pdftotext -enc UTF-8 Important_Days_India_GK_Expanded.pdf gk.txt` then
`python current-affairs/scripts/build-gk-events.py gk.txt current-affairs/data/gk-events.json`.

### Daily news pipeline (`current-affairs/pipeline/`)

1. **Collect** (`feeds.js`, `collect.js`): the approved feeds only (The Hindu,
   RBI, UN News, Sportstar; PIB from its RSS page). 15 s timeout, one retry; a
   failing feed is skipped and reported. Keeps the last 24 hours, strips HTML,
   drops duplicate links and near-identical titles, and anything already in
   `ca_stories` in any status (same `source_url_hash` as the admin tool).
2. **Select** (`select.js`): a child-safety filter, then one AI call ranks up
   to 8 stories (India up to 3, World 2, Science 1, Economy 1, one of
   sports/environment/society): 6 to publish and 2 reserves. Never padded.
3. **Verify** (`verify.js`): reads each source page and asks the AI whether the
   key facts are supported. CONTRADICTED is dropped; an unreadable page is UNCLEAR.
4. **Write** (`write.js`): both versions (7-12: 50-80 words, 13-15: 100-150),
   a fact, three words (the first for age 7) and a question; length-checked,
   one retry.
5. **Publish** (`run.js`): VERIFIED stories first, then UNCLEAR ones, until
   6 are written (reserves fill in for stories that could not be written).
   One `ca_stories` row each, `status 'published'`, `reviewed_by 'auto'`,
   `is_true_fact false`, `review_notes` = `AUTO: VERIFIED` or
   `AUTO: CHECK - <what to check>`. A day with fewer good items publishes
   fewer stories. A second run for the same day only fills what is missing up
   to 6 (e.g. after an admin took one down).

AI calls per run are capped (selection 1, checks 8, writing 12; quiz 24 a week).

**Weekly quiz** (`quizGen.js`): the quiz of week_start S (a Sunday) uses the
**published** stories dated S-7 to S-1 (6 a day, up to 42). For each age group
(7-12, 13-15) the AI writes **exactly one question per story** from that story
only (batches of 7 stories, one retry for stories without a usable question),
published at once. Running it again only fills in stories that have no
question yet; `force` replaces the week's questions.

**Each student's 10** (`services/quiz.js` `pickForStudent`): every student
plays 10 of the week's questions in a mixed order. The choice is a stable
hash of student email + age group + week and each question id, so it differs
between students, stays the same on refresh or resume, and barely moves if an
admin takes a question down (only that one is replaced). Questions a student
already answered always stay in their quiz, so it is always scored out of 10.
`/quiz/check` only accepts the student's own 10. A week with 10 or fewer
questions gives everyone all of them.

**Run it**

```bash
node scripts/runDailyPipeline.js --dry-run          # report + rows it would save; writes nothing
node scripts/generateWeeklyQuiz.js --dry-run [--week=2026-11-22] [--force]
```

Writes happen only when `CA_PIPELINE_ENABLED=true`. The scheduler calls:

```bash
curl -X POST https://aivorah-world-and-you-service.onrender.com/current-affairs/pipeline/run \
  -H "x-pipeline-secret: $CA_PIPELINE_SECRET"
curl -X POST https://aivorah-world-and-you-service.onrender.com/current-affairs/pipeline/quiz \
  -H "x-pipeline-secret: $CA_PIPELINE_SECRET" -H "Content-Type: application/json" -d '{}'
```

Both answer `202 { runId, started: true }` at once and run in the background;
the report is printed to the service log (`[ca-pipeline]` / `[ca-quiz]`). A
missing or wrong header (or no `CA_PIPELINE_SECRET` on the service) is `401`.

**Schedule** (cron times are UTC):

| Job | When (India) | Cron (UTC) |
|---|---|---|
| Daily news | 6:00 AM every day | `30 0 * * *` |
| Weekly quiz | Sunday 12:30 AM (that Sunday's quiz, from the 7 days before it) | `0 19 * * 6` |

These run as scheduled GitHub Actions in this repo
(`.github/workflows/daily-digest.yml`, `weekly-quiz.yml`), which run the
scripts above directly (not the `curl`), so they need these **repository
secrets**, under exactly these names (Settings → Secrets and variables →
Actions): `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `GROQ_API_KEY`. Without them
the job fails at once with `missing settings: …` naming each one. A run whose
AI step fails also fails the job, rather than passing with no stories. Both
workflows can also be started by hand from the Actions tab.

**Admin (no approval)**

Nothing needs approving. Admin → Current Affairs shows the live stories and
the week's questions; open one to fix it, or take it down (a story taken down
also takes down its quiz questions). The top line shows the last automatic run.

## Known gaps (carried over from the monolith, not introduced here)

- `POST /daily-tidbit/quiz-complete` has no server-side "already awarded
  today" check — XP can be awarded more than once per day if the client's
  local completion flag is bypassed (cleared storage, different device/
  browser context).
- `routes/daily-tidbit.js` and `routes/world.js` both independently
  generate a GK fact for the same day via separate prompts/caches — not
  reconciled into one source of truth.

## Branching

`main` is protected by convention — no direct pushes. Work on a feature
branch and open a PR.
