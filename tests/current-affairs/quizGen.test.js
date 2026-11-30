// Weekly question bank (one question per story) with a fake Supabase and a mocked AI: no network.
jest.mock('../../services/supabase', () => require('./helpers/fakeSupabase').createFakeSupabase());
jest.mock('../../services/firebaseAdmin', () => require('./helpers/fakeFirebase'));
jest.mock('../../services/dailyTidbit', () => ({}));
jest.mock('../../services/world', () => ({}));

const request = require('supertest');
const supabase = require('../../services/supabase');
const { generateWeeklyQuiz, checkQuestion, defaultWeekStart, STORIES_PER_CALL } = require('../../current-affairs/pipeline/quizGen');
const { createLlm } = require('../../current-affairs/pipeline/llm');
const { storyRow, auth } = require('./helpers/fixtures');

const WEEK = '2026-11-15'; // a Sunday: stories 8-14 Nov (the 7 days before it)
const ENABLED = { CA_PIPELINE_ENABLED: 'true' };
const CATS = ['india', 'india', 'world', 'world', 'science', 'economy'];
const DAYS = ['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14'];

// 6 published stories a day for the week (42), plus ones the quiz must ignore.
function seedWeek() {
  const stories = DAYS.flatMap((publish_date, d) => CATS.map((category, i) =>
    storyRow({ n: d * 6 + i, category, status: 'published', publish_date, priority: 10 - i })));
  supabase.__seed('ca_stories', [
    ...stories,
    storyRow({ n: 90, status: 'review', publish_date: '2026-11-12' }),     // not published
    storyRow({ n: 91, status: 'rejected', publish_date: '2026-11-12' }),   // taken down
    storyRow({ n: 92, status: 'published', publish_date: '2026-11-07' }),  // the week before
    storyRow({ n: 93, status: 'published', publish_date: '2026-11-15' }),  // the quiz's own Sunday: next week's quiz
  ]);
  return stories;
}

function question(i, over = {}) {
  const type = ['mcq', 'mcq', 'true_false', 'reasoning'][i % 4];
  return {
    story_index: i, question_type: type, question: `What happened in story number ${i}?`,
    options: type === 'true_false' ? ['True', 'False'] : ['Option A', 'Option B', 'Option C', 'Option D'],
    correct_index: 1, explanation: 'The story says so.', extra_fact: 'A fact from the story.', ...over,
  };
}

// The AI: answers from the queue first, then one good question for every story in the prompt.
const storiesIn = (prompt) => (prompt.match(/^STORY \d+/gm) || []).length;
function fakeAi(answers = []) {
  const queue = [...answers];
  const ask = jest.fn(async (prompt) => {
    const next = queue.length ? queue.shift() : { questions: Array.from({ length: storiesIn(prompt) }, (_, i) => question(i)) };
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(prompt) : next;
  });
  return { llm: createLlm({ ask }), ask };
}

beforeEach(() => supabase.__reset());

test('the default week is the upcoming Sunday, or today on a Sunday', () => {
  expect(defaultWeekStart(new Date('2026-11-14T19:00:00Z'))).toBe('2026-11-15'); // the job: Sunday 00:30 in India
  expect(defaultWeekStart(new Date('2026-11-14T14:30:00Z'))).toBe('2026-11-15'); // Saturday 8 PM in India
  expect(defaultWeekStart(new Date('2026-11-15T05:00:00Z'))).toBe('2026-11-15'); // Sunday
  expect(defaultWeekStart(new Date('2026-11-16T05:00:00Z'))).toBe('2026-11-22'); // Monday
});

test('one question per published story of the week (42), for each age group, published at once', async () => {
  const stories = seedWeek();
  const { llm, ask } = fakeAi();
  const report = await generateWeeklyQuiz({ supabase, llm, weekStart: WEEK, env: ENABLED });
  expect(report).toMatchObject({ storiesFrom: '2026-11-08', storiesTo: '2026-11-14', stories: 42, mode: 'write' });
  expect(report.note).toBeUndefined();
  // Batches of up to 7 stories: 6 calls per age group.
  expect(STORIES_PER_CALL).toBe(7);
  expect(ask).toHaveBeenCalledTimes(12);
  for (const [prompt] of ask.mock.calls) expect(storiesIn(prompt)).toBeLessThanOrEqual(7);
  const rows = supabase.__rows('ca_quiz_questions');
  for (const age of ['7-12', '13-15']) {
    const qs = rows.filter((r) => r.age_group === age).sort((a, b) => a.position - b.position);
    expect(qs).toHaveLength(42);
    expect(report.ageGroups[age]).toMatchObject({ produced: 42, saved: 42, alreadyHad: 0, missing: [] });
    // Each story exactly once, in the week's story order, with the story's own category.
    expect(qs.map((q) => q.story_id)).toEqual(stories.map((st) => st.id));
    expect(qs.map((q) => q.position)).toEqual(stories.map((_, i) => i + 1));
    expect(qs.map((q) => q.category)).toEqual(stories.map((st) => st.category));
    for (const q of qs) expect(q).toMatchObject({ week_start: WEEK, status: 'published', reviewed_by: 'auto' });
  }
  // The prompt names the age group and gives that age's text.
  expect(ask.mock.calls[0][0]).toMatch(/Age group: 7-12/);
  expect(ask.mock.calls[0][0]).toMatch(/Kid title 0/);
  expect(ask.mock.calls[0][0]).toMatch(/exactly ONE question for EACH story/);
  expect(ask.mock.calls[6][0]).toMatch(/Age group: 13-15/);
  expect(ask.mock.calls[6][0]).toMatch(/Teen title 0/);
});

test('running again only fills stories without a question; force replaces the week', async () => {
  const stories = seedWeek();
  supabase.__seed('ca_quiz_questions', [
    { id: 'q1', week_start: WEEK, age_group: '7-12', status: 'published', story_id: stories[0].id },
    { id: 'q2', week_start: WEEK, age_group: '13-15', status: 'rejected', story_id: stories[0].id }, // taken down: does not count
  ]);
  const first = fakeAi();
  const report = await generateWeeklyQuiz({ supabase, llm: first.llm, weekStart: WEEK, env: ENABLED });
  expect(report.ageGroups['7-12']).toMatchObject({ alreadyHad: 1, produced: 41 });
  expect(report.ageGroups['13-15']).toMatchObject({ alreadyHad: 0, produced: 42 });
  expect(first.ask.mock.calls[0][0]).not.toMatch(/Kid title 0\n/);

  const again = fakeAi();
  const second = await generateWeeklyQuiz({ supabase, llm: again.llm, weekStart: WEEK, env: ENABLED });
  expect(again.ask).not.toHaveBeenCalled();
  expect(second.ageGroups['7-12']).toMatchObject({ alreadyHad: 42, produced: 0 });

  const forced = await generateWeeklyQuiz({ supabase, llm: fakeAi().llm, weekStart: WEEK, env: ENABLED, force: true });
  expect(forced.ageGroups['7-12']).toMatchObject({ produced: 42, archived: 42 });
  const live = supabase.__rows('ca_quiz_questions').filter((q) => q.age_group === '7-12' && q.status === 'published');
  expect(live).toHaveLength(42);
  expect(live.map((q) => q.id)).not.toContain('q1');
});

test('invalid questions: one retry for just those stories, then the story is reported as missing', async () => {
  supabase.__seed('ca_stories', CATS.map((category, i) => storyRow({ n: i, category, status: 'published', publish_date: DAYS[0] })));
  const broken = Array.from({ length: 6 }, (_, i) => question(i));
  broken[1] = question(1, { correct_index: 7 });
  broken[2] = question(2, { options: ['Yes', 'No'] });
  broken[4] = question(4, { explanation: '' });
  const retryPrompts = [];
  const { llm, ask } = fakeAi([
    { questions: broken },
    // The retry holds only the 3 stories still missing (re-numbered 0-2): one fixed, one still bad, one left out.
    (prompt) => { retryPrompts.push(prompt); return { questions: [question(0), question(1, { options: ['True', 'True'] })] }; },
  ]);
  const report = await generateWeeklyQuiz({ supabase, llm, weekStart: WEEK, dryRun: true });
  expect(storiesIn(retryPrompts[0])).toBe(3);
  expect(ask.mock.calls[1][0]).toMatch(/Kid title 1/);
  const kid = report.ageGroups['7-12'];
  expect(kid.produced).toBe(4);
  expect(kid.missing).toEqual(['Kid title 2', 'Kid title 4']);
  expect(kid.dropped.map((d) => d.error)).toEqual([
    'correct_index is not one of the options',
    'true_false needs options exactly ["True","False"]',
    'explanation is empty',
    'mcq needs 4 options',
  ]);
  expect(report.ageGroups['13-15'].produced).toBe(6);
});

test('fewer than 10 stories: a question for each, and the report says every student gets them all', async () => {
  supabase.__seed('ca_stories', [
    storyRow({ n: 1, category: 'india', status: 'published', publish_date: '2026-11-10' }),
    storyRow({ n: 2, category: 'science', status: 'published', publish_date: '2026-11-11' }),
  ]);
  const { llm } = fakeAi([{ questions: [question(0), question(1), question(5, { story_index: 5 })] }]);
  const report = await generateWeeklyQuiz({ supabase, llm, weekStart: WEEK, dryRun: true });
  expect(report.note).toMatch(/Only 2 published stories this week: every student gets the same 2/);
  expect(report.ageGroups['7-12'].produced).toBe(2); // story_index 5 does not exist: dropped
  expect(report.ageGroups['7-12'].dropped[0].error).toBe('story_index does not match a story');
  expect(report.rows.every((r) => r.status === 'published')).toBe(true);
});

test('no stories: no AI call, nothing saved', async () => {
  const { llm, ask } = fakeAi();
  const report = await generateWeeklyQuiz({ supabase, llm, weekStart: WEEK, env: ENABLED });
  expect(ask).not.toHaveBeenCalled();
  expect(report.ageGroups['7-12']).toMatchObject({ produced: 0 });
  expect(supabase.__rows('ca_quiz_questions')).toHaveLength(0);
});

test('a dry run (or no CA_PIPELINE_ENABLED) saves nothing', async () => {
  seedWeek();
  const dry = await generateWeeklyQuiz({ supabase, llm: fakeAi().llm, weekStart: WEEK, dryRun: true, env: ENABLED });
  expect(dry.rows).toHaveLength(84);
  const off = await generateWeeklyQuiz({ supabase, llm: fakeAi().llm, weekStart: WEEK, env: {} });
  expect(off.mode).toBe('dry-run');
  expect(supabase.__rows('ca_quiz_questions')).toHaveLength(0);
});

test('the AI call budget covers a full week with every retry, and no more', async () => {
  seedWeek();
  const { llm, ask } = fakeAi(Array.from({ length: 40 }, () => new Error('No JSON in the AI reply')));
  const report = await generateWeeklyQuiz({ supabase, llm, weekStart: WEEK, dryRun: true });
  // 6 batches x 2 tries x 2 age groups: every story is missing, nothing invented.
  expect(ask).toHaveBeenCalledTimes(24);
  expect(report.ageGroups['7-12'].missing).toHaveLength(42);
  expect(report.ageGroups['13-15'].missing).toHaveLength(42);
  await expect(llm.json('quiz', 'one more')).rejects.toThrow(/AI call limit for quiz reached \(24\)/);
});

test("checkQuestion: the category is always the story's own", () => {
  const stories = [{ id: 's0', category: 'science' }];
  expect(checkQuestion(question(0, { category: 'india' }), stories).question).toMatchObject({ story_id: 's0', correct_index: 1, category: 'science' });
  expect(checkQuestion(question(0, { options: ['A', 'A', 'B', 'C'] }), stories).error).toBe('options are not distinct');
  expect(checkQuestion(question(0, { question: 'Short?' }), stories).error).toBe('question length is not sensible');
  expect(checkQuestion(question(0, { story_index: 3 }), stories).error).toBe('story_index does not match a story');
  expect(checkQuestion(question(0, { question_type: 'essay' }), stories).error).toBe('unknown question_type essay');
});

test('the admin quiz tool shows the story title next to each question', async () => {
  const [story] = seedWeek();
  supabase.__seed('ca_quiz_questions', [{ id: 'q1', week_start: WEEK, age_group: '7-12', status: 'published', position: 1, story_id: story.id, options: ['True', 'False'], correct_index: 0 }]);
  const app = require('../../index');
  const res = await request(app).get(`/current-affairs/admin/quiz?weekStart=${WEEK}&ageGroup=7-12`).set(auth('admin@aivorah.ai'));
  expect(res.body.questions[0].story_title).toBe('Kid title 0');
});

describe('POST /current-affairs/pipeline/quiz', () => {
  const app = require('../../index');
  afterEach(() => { delete process.env.CA_PIPELINE_SECRET; });

  test('refused without the secret set, with a missing or a wrong header', async () => {
    expect((await request(app).post('/current-affairs/pipeline/quiz').set('x-pipeline-secret', 'x')).status).toBe(401);
    process.env.CA_PIPELINE_SECRET = 'right-secret';
    expect((await request(app).post('/current-affairs/pipeline/quiz')).status).toBe(401);
    expect((await request(app).post('/current-affairs/pipeline/quiz').set('x-pipeline-secret', 'wrong')).status).toBe(401);
  });

  test('a week that is not a Sunday is refused; otherwise it starts in the background', async () => {
    process.env.CA_PIPELINE_SECRET = 'right-secret';
    const quizGen = require('../../current-affairs/pipeline/quizGen');
    const spy = jest.spyOn(quizGen, 'generateWeeklyQuiz').mockResolvedValue({ runId: 'r', weekStart: WEEK, mode: 'dry-run', stories: 0, storiesFrom: '', storiesTo: '', ageGroups: {} });
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const send = (body) => request(app).post('/current-affairs/pipeline/quiz').set('x-pipeline-secret', 'right-secret').send(body);
    expect((await send({ weekStart: '2026-11-16' })).status).toBe(400);
    const res = await send({ weekStart: WEEK, force: true });
    expect(res.status).toBe(202);
    await new Promise((r) => setImmediate(r));
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ weekStart: WEEK, force: true }));
    spy.mockRestore();
    log.mockRestore();
  });
});

test('questions the old approval flow left waiting are published (one per story); stories without one get one', async () => {
  const stories = seedWeek();
  supabase.__seed('ca_quiz_questions', [
    { id: 'w1', week_start: WEEK, age_group: '7-12', status: 'review', story_id: stories[0].id, position: 1 },
    { id: 'w2', week_start: WEEK, age_group: '7-12', status: 'review', story_id: stories[0].id, position: 2 }, // same story: archived
    { id: 'w3', week_start: WEEK, age_group: '7-12', status: 'review', story_id: stories[1].id, position: 3 },
  ]);
  const report = await generateWeeklyQuiz({ supabase, llm: fakeAi().llm, weekStart: WEEK, env: ENABLED });
  expect(report.ageGroups['7-12']).toMatchObject({ waitingPublished: 2, duplicatesArchived: 1, alreadyHad: 2, produced: 40 });
  const rows = supabase.__rows('ca_quiz_questions').filter((q) => q.age_group === '7-12');
  const byId = (id) => rows.find((q) => q.id === id);
  expect(byId('w1')).toMatchObject({ status: 'published', reviewed_by: 'auto' });
  expect(byId('w3').status).toBe('published');
  expect(byId('w2').status).toBe('archived');
  expect(rows.filter((q) => q.status === 'published')).toHaveLength(42);
  // A dry run would not have changed them.
});

test('a dry run leaves waiting questions as they are', async () => {
  const stories = seedWeek();
  supabase.__seed('ca_quiz_questions', [{ id: 'w1', week_start: WEEK, age_group: '7-12', status: 'review', story_id: stories[0].id, position: 1 }]);
  await generateWeeklyQuiz({ supabase, llm: fakeAi().llm, weekStart: WEEK, dryRun: true, env: ENABLED });
  expect(supabase.__rows('ca_quiz_questions')[0].status).toBe('review');
});
