jest.mock('../../services/supabase', () => require('./helpers/fakeSupabase').createFakeSupabase());
jest.mock('../../services/firebaseAdmin', () => require('./helpers/fakeFirebase'));
// index.js also loads World & You's AI routes, which create a Groq client on load.
jest.mock('../../services/dailyTidbit', () => ({}));
jest.mock('../../services/world', () => ({}));

const crypto = require('crypto');
const request = require('supertest');
const app = require('../../index');
const supabase = require('../../services/supabase');
const { pickForStudent, studentSeed, gradeQuiz } = require('../../current-affairs/services/quiz');
const { freezeTime, questionRow, weekQuestions, auth } = require('./helpers/fixtures');

const EMAIL = 'kid@school.in';

// A full week's bank: 6 stories a day for 7 days, one question per story.
const bank = (overrides = {}) => Array.from({ length: 42 }, (_, i) =>
  questionRow({ position: i + 1, question: `Bank Q${i + 1}`, story_id: crypto.randomUUID(), ...overrides }));

beforeEach(() => {
  supabase.__reset();
  freezeTime('2026-11-09T06:00:00Z'); // Monday; this week's quiz was released Sunday 8 Nov
});
afterEach(() => jest.useRealTimers());

const countBy = (list, fn) => list.reduce((acc, x) => ({ ...acc, [fn(x)]: (acc[fn(x)] || 0) + 1 }), {});

// Answers every question; the first `correct` of them right.
function answersFor(rows, correct) {
  return rows.map((q, i) => ({ questionId: q.id, answer: i < correct ? q.correct_index : (q.correct_index + 1) % q.options.length }));
}

function submit(body, email = EMAIL) {
  return request(app).post('/current-affairs/quiz/submit').set(auth(email)).send({ studentEmail: email, ageGroup: '7-12', ...body });
}

describe('GET /current-affairs/quiz/week', () => {
  test('returns 10 questions without answers, and the due date', async () => {
    supabase.__seed('ca_quiz_questions', weekQuestions());
    const res = await request(app).get('/current-affairs/quiz/week?ageGroup=7-12');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ weekStart: '2026-11-08', ageGroup: '7-12', total: 10, attempt: null, progress: [] });
    // No time limit: the quiz is open until the Saturday, then next Sunday's quiz replaces it.
    expect(res.body.dueDate).toBe('2026-11-14');
    const qs = res.body.questions;
    expect(qs).toHaveLength(10);
    for (const q of qs) {
      expect(q).not.toHaveProperty('correct_index');
      expect(q).not.toHaveProperty('correctIndex');
      expect(q).not.toHaveProperty('explanation');
      expect(Object.keys(q).sort()).toEqual(['category', 'id', 'options', 'question', 'storyId', 'type']);
    }
  });

  test('from a 42-question week each student gets their own 10, the same on every refresh', async () => {
    const rows = bank();
    supabase.__seed('ca_quiz_questions', rows);
    const get = async (email) => (await request(app).get(`/current-affairs/quiz/week?ageGroup=7-12&studentEmail=${email}`).set(auth(email))).body;
    const a = await get(EMAIL);
    const b = await get('other@school.in');
    expect(a.total).toBe(10);
    expect(b.total).toBe(10);
    const ids = new Set(rows.map((r) => r.id));
    expect(a.questions.every((q) => ids.has(q.id))).toBe(true);
    expect(a.questions.map((q) => q.id)).not.toEqual(b.questions.map((q) => q.id));
    expect((await get(EMAIL)).questions.map((q) => q.id)).toEqual(a.questions.map((q) => q.id));
    // Mixed order, not the bank's story order.
    const positions = a.questions.map((q) => rows.find((r) => r.id === q.id).position);
    expect(positions).not.toEqual([...positions].sort((x, y) => x - y));
  });

  test("only this week's published questions for the age group", async () => {
    supabase.__seed('ca_quiz_questions', [
      ...weekQuestions(),
      ...weekQuestions({ age_group: '13-15' }),
      ...weekQuestions({ week_start: '2026-11-01' }),
      questionRow({ status: 'review', category: 'india' }),
    ]);
    const res = await request(app).get('/current-affairs/quiz/week?ageGroup=7-12');
    expect(res.body.questions).toHaveLength(10);
    const ids = new Set(supabase.__rows('ca_quiz_questions')
      .filter((q) => q.age_group === '7-12' && q.week_start === '2026-11-08' && q.status === 'published').map((q) => q.id));
    expect(res.body.questions.every((q) => ids.has(q.id))).toBe(true);
  });

  test('returns an empty quiz when none is published yet', async () => {
    const res = await request(app).get('/current-affairs/quiz/week?ageGroup=13-15');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 0, questions: [] });
  });

  test('old values: 8-12 and under-8 get the 7-12 quiz, 13+ the 13-15 quiz', async () => {
    supabase.__seed('ca_quiz_questions', [...weekQuestions(), ...weekQuestions({ age_group: '13-15' })]);
    for (const [sent, expected] of [['8-12', '7-12'], ['under-8', '7-12'], ['13%2B', '13-15']]) {
      const res = await request(app).get(`/current-affairs/quiz/week?ageGroup=${sent}`);
      expect(res.body).toMatchObject({ ageGroup: expected, total: 10 });
    }
  });

  test("with studentEmail, includes the student's attempt once they have taken it", async () => {
    const rows = weekQuestions();
    supabase.__seed('ca_quiz_questions', rows);
    await submit({ answers: answersFor(rows, 6) });
    const res = await request(app).get(`/current-affairs/quiz/week?ageGroup=7-12&studentEmail=${EMAIL}`).set(auth(EMAIL));
    expect(res.body.attempt).toMatchObject({ score: 6, total: 10, percentage: 60 });
    expect(res.body.attempt.results).toHaveLength(10);
  });

  test("a weekStart older than last week is rejected", async () => {
    expect((await request(app).get('/current-affairs/quiz/week?ageGroup=7-12&weekStart=2026-11-01')).status).toBe(200);
    expect((await request(app).get('/current-affairs/quiz/week?ageGroup=7-12&weekStart=2026-10-25')).status).toBe(400);
    expect((await request(app).get('/current-affairs/quiz/week?ageGroup=7-12&weekStart=nope')).status).toBe(400);
  });
});

describe('pickForStudent', () => {
  const ids = (list) => list.map((q) => q.id);

  test('10 of the bank, stable for a seed, different between students', () => {
    const rows = bank();
    const seed = studentSeed(EMAIL, '7-12', '2026-11-08');
    const mine = pickForStudent(rows, seed);
    expect(mine).toHaveLength(10);
    expect(new Set(ids(mine)).size).toBe(10);
    expect(ids(pickForStudent([...rows].reverse(), seed))).toEqual(ids(mine)); // bank order does not matter
    expect(ids(pickForStudent(rows, studentSeed(' KID@School.in ', '7-12', '2026-11-08')))).toEqual(ids(mine)); // email case/spaces
    const others = ['a@x.in', 'b@x.in', 'c@x.in'].map((e) => ids(pickForStudent(rows, studentSeed(e, '7-12', '2026-11-08'))));
    for (const o of others) expect(o).not.toEqual(ids(mine));
    expect(ids(pickForStudent(rows, studentSeed(EMAIL, '7-12', '2026-11-15')))).not.toEqual(ids(mine)); // another week
  });

  test('across many students every question gets used', () => {
    const rows = bank();
    const used = new Set();
    for (let i = 0; i < 60; i++) for (const q of pickForStudent(rows, studentSeed(`s${i}@x.in`, '7-12', '2026-11-08'))) used.add(q.id);
    expect(used.size).toBe(42);
  });

  test('a question taken down is replaced; the other 9 stay in the same order', () => {
    const rows = bank();
    const seed = studentSeed(EMAIL, '7-12', '2026-11-08');
    const before = ids(pickForStudent(rows, seed));
    const after = ids(pickForStudent(rows.filter((r) => r.id !== before[3]), seed));
    expect(after).toHaveLength(10);
    expect(after.filter((id) => before.includes(id))).toEqual(before.filter((id) => id !== before[3]));
    expect(after.filter((id) => !before.includes(id))).toHaveLength(1);
  });

  test('answered questions are always kept, even when no longer published', () => {
    const rows = bank();
    const seed = studentSeed(EMAIL, '7-12', '2026-11-08');
    const outside = rows.find((r) => !ids(pickForStudent(rows, seed)).includes(r.id));
    const archived = { ...outside, status: 'archived' };
    const picked = pickForStudent([...rows.filter((r) => r.id !== outside.id), archived], seed, [outside.id]);
    expect(picked).toHaveLength(10);
    expect(ids(picked)).toContain(outside.id);
    // Not answered and not published: never picked.
    expect(ids(pickForStudent([...rows.filter((r) => r.id !== outside.id), archived], seed))).not.toContain(outside.id);
  });

  test('a bank of 10 or fewer: everyone gets all of it', () => {
    const rows = weekQuestions().slice(0, 7);
    expect(pickForStudent(rows, 'x')).toHaveLength(7);
    expect(pickForStudent([], 'x')).toEqual([]);
  });
});

describe('gradeQuiz', () => {
  test('scores, percentage and per-question review with the correct answer', () => {
    const rows = weekQuestions();
    const graded = gradeQuiz(rows, answersFor(rows, 7));
    expect(graded).toMatchObject({ score: 7, total: 10, percentage: 70 });
    expect(graded.results[0]).toMatchObject({ correct: true, selected: rows[0].correct_index, correctIndex: 1, explanation: 'Because.', extraFact: 'Extra fact.' });
    expect(graded.results[9].correct).toBe(false);
  });

  test('missing, non-integer and out-of-range answers count as wrong', () => {
    const rows = weekQuestions().slice(0, 3);
    const graded = gradeQuiz(rows, [
      { questionId: rows[0].id, answer: 7 },
      { questionId: rows[1].id, answer: '1' },
    ]);
    expect(graded.score).toBe(0);
    expect(graded.results.map((r) => r.selected)).toEqual([null, null, null]);
    expect(gradeQuiz(rows.slice(0, 3), [{ questionId: rows[0].id, answer: 1 }]).percentage).toBe(33);
  });
});

function checkAnswer(questionId, answer, email = EMAIL, extra = {}) {
  return request(app).post('/current-affairs/quiz/check').set(auth(email))
    .send({ studentEmail: email, ageGroup: '7-12', questionId, answer, ...extra });
}

describe('POST /current-affairs/quiz/check', () => {
  test('reveals the answer, explanation and extra fact for the chosen option', async () => {
    const [q] = weekQuestions();
    supabase.__seed('ca_quiz_questions', [q]);
    const right = await checkAnswer(q.id, 1);
    expect(right.status).toBe(200);
    expect(right.body).toMatchObject({ selected: 1, correct: true, correctIndex: 1, explanation: 'Because.', extraFact: 'Extra fact.' });
    expect((await checkAnswer(q.id, 9)).status).toBe(400);
  });

  test('the first answer is final: checking other options cannot probe the answer key', async () => {
    const [q] = weekQuestions();
    supabase.__seed('ca_quiz_questions', [q]);
    const first = await checkAnswer(q.id, 0);
    expect(first.body).toMatchObject({ selected: 0, correct: false });
    const probe = await checkAnswer(q.id, 1); // the right answer, now that it was revealed
    expect(probe.body).toMatchObject({ selected: 0, correct: false });
    const [attempt] = supabase.__rows('ca_quiz_attempts');
    expect(attempt).toMatchObject({ student_email: EMAIL, total: 0, answers: [{ questionId: q.id, selected: 0 }] });
  });

  test("needs the student's own sign-in and their age group", async () => {
    const [q] = weekQuestions();
    supabase.__seed('ca_quiz_questions', [q]);
    expect((await request(app).post('/current-affairs/quiz/check').send({ ageGroup: '7-12', questionId: q.id, answer: 1 })).status).toBe(400);
    expect((await request(app).post('/current-affairs/quiz/check').send({ studentEmail: EMAIL, ageGroup: '7-12', questionId: q.id, answer: 1 })).status).toBe(401);
    expect((await checkAnswer(q.id, 1, EMAIL, { studentEmail: 'other@school.in' })).status).toBe(403);
    expect((await checkAnswer(q.id, 1, EMAIL, { ageGroup: '13-15' })).status).toBe(404); // another age group's question
    expect(supabase.__rows('ca_quiz_attempts')).toHaveLength(0);
  });

  test("another student's questions cannot be checked", async () => {
    const rows = bank();
    supabase.__seed('ca_quiz_questions', rows);
    const mine = new Set((await request(app).get(`/current-affairs/quiz/week?ageGroup=7-12&studentEmail=${EMAIL}`).set(auth(EMAIL))).body.questions.map((q) => q.id));
    const notMine = rows.find((r) => !mine.has(r.id));
    expect((await checkAnswer(notMine.id, 1)).status).toBe(404);
    expect((await checkAnswer([...mine][0], 1)).status).toBe(200);
  });

  test('unpublished and old questions stay hidden', async () => {
    const draft = questionRow({ status: 'review' });
    const old = questionRow({ week_start: '2026-10-25' });
    supabase.__seed('ca_quiz_questions', [draft, old]);
    expect((await checkAnswer(draft.id, 1)).status).toBe(404);
    expect((await checkAnswer(old.id, 1)).status).toBe(404);
  });
});

describe('checked answers and the submitted quiz', () => {
  test('a question taken down after the student answered it stays in their quiz (still out of 10)', async () => {
    const rows = bank();
    supabase.__seed('ca_quiz_questions', rows);
    const url = `/current-affairs/quiz/week?ageGroup=7-12&studentEmail=${EMAIL}`;
    const before = (await request(app).get(url).set(auth(EMAIL))).body.questions.map((q) => q.id);
    await checkAnswer(before[0], 1);
    supabase.__rows('ca_quiz_questions').find((r) => r.id === before[0]).status = 'archived';
    const after = (await request(app).get(url).set(auth(EMAIL))).body;
    expect(after.questions.map((q) => q.id)).toEqual(before);
    expect(after.progress).toHaveLength(1);
    const res = await submit({ answers: [] });
    expect(res.body).toMatchObject({ total: 10, score: 1 });
  });

  test('submit uses the checked answers, not changed ones sent later', async () => {
    const rows = weekQuestions();
    supabase.__seed('ca_quiz_questions', rows);
    await checkAnswer(rows[0].id, (rows[0].correct_index + 1) % rows[0].options.length); // wrong, then "fixed" below
    const res = await submit({ answers: answersFor(rows, 10) });
    expect(res.body).toMatchObject({ score: 9, total: 10, alreadySubmitted: false });
    expect(res.body.results.find((r) => r.questionId === rows[0].id).correct).toBe(false);
    expect(supabase.__rows('ca_quiz_attempts')).toHaveLength(1);
  });

  test('a quiz only being answered is not a result: no attempt shown, no points', async () => {
    const rows = weekQuestions();
    supabase.__seed('ca_quiz_questions', rows);
    await checkAnswer(rows[0].id, rows[0].correct_index);
    const week = await request(app).get(`/current-affairs/quiz/week?ageGroup=7-12&studentEmail=${EMAIL}`).set(auth(EMAIL));
    expect(week.body.attempt).toBeNull();
    const points = await request(app).post('/current-affairs/progress/quiz-complete').set(auth(EMAIL)).send({ studentEmail: EMAIL, ageGroup: '7-12' });
    expect(points.status).toBe(404);
    expect(supabase.__rows('ca_quiz_attempts')[0].points_awarded).toBe(false);
  });

  test('answers are saved one by one: leaving and coming back resumes with them', async () => {
    const rows = weekQuestions();
    supabase.__seed('ca_quiz_questions', rows);
    const quiz = await request(app).get(`/current-affairs/quiz/week?ageGroup=7-12&studentEmail=${EMAIL}`).set(auth(EMAIL));
    const [first, second] = quiz.body.questions;
    const firstRow = rows.find((r) => r.id === first.id);
    const secondRow = rows.find((r) => r.id === second.id);
    await checkAnswer(first.id, firstRow.correct_index);
    await checkAnswer(second.id, (secondRow.correct_index + 1) % secondRow.options.length);

    // The student goes back and opens the quiz again (another day, another device).
    const again = await request(app).get(`/current-affairs/quiz/week?ageGroup=7-12&studentEmail=${EMAIL}`).set(auth(EMAIL));
    expect(again.body.attempt).toBeNull();
    expect(again.body.progress).toEqual([
      { questionId: first.id, selected: firstRow.correct_index, correct: true, correctIndex: firstRow.correct_index,
        explanation: firstRow.explanation, extraFact: firstRow.extra_fact || null, storyId: firstRow.story_id || null },
      expect.objectContaining({ questionId: second.id, correct: false, correctIndex: secondRow.correct_index }),
    ]);
    // Without the student's email nothing private is returned.
    const anonymous = await request(app).get('/current-affairs/quiz/week?ageGroup=7-12');
    expect(anonymous.body.progress).toEqual([]);

    // Finishing later: the saved answers count, the rest are sent at submit.
    const done = await submit({ answers: answersFor(rows, 10).filter((a) => a.questionId !== first.id && a.questionId !== second.id) });
    expect(done.body).toMatchObject({ score: 9, total: 10, alreadySubmitted: false });
    const after = await request(app).get(`/current-affairs/quiz/week?ageGroup=7-12&studentEmail=${EMAIL}`).set(auth(EMAIL));
    expect(after.body.progress).toEqual([]);
    expect(after.body.attempt).toMatchObject({ score: 9 });
  });

  test('after submitting, checking again changes nothing', async () => {
    const rows = weekQuestions();
    supabase.__seed('ca_quiz_questions', rows);
    await submit({ answers: answersFor(rows, 5) });
    await checkAnswer(rows[9].id, rows[9].correct_index);
    const again = await submit({ answers: answersFor(rows, 10) });
    expect(again.body).toMatchObject({ score: 5, alreadySubmitted: true });
  });
});

describe('POST /current-affairs/quiz/submit', () => {
  test('grades on the server and stores the attempt', async () => {
    const rows = weekQuestions();
    supabase.__seed('ca_quiz_questions', rows);
    const res = await submit({ answers: answersFor(rows, 8) });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ score: 8, total: 10, percentage: 80, excellence: true, alreadySubmitted: false, weekStart: '2026-11-08' });
    expect(res.body.results).toHaveLength(10);
    expect(res.body.results.find((r) => r.questionId === rows[9].id)).toMatchObject({ correct: false, correctIndex: rows[9].correct_index, explanation: 'Because.' });

    const [stored] = supabase.__rows('ca_quiz_attempts');
    expect(stored).toMatchObject({ student_email: EMAIL, age_group: '7-12', week_start: '2026-11-08', score: 8, percentage: 80 });
    expect(stored.answers).toHaveLength(10);
  });

  test('one attempt per week: a second submit returns the first result', async () => {
    const rows = weekQuestions();
    supabase.__seed('ca_quiz_questions', rows);
    await submit({ answers: answersFor(rows, 4) });
    const again = await submit({ answers: answersFor(rows, 10) });
    expect(again.body).toMatchObject({ score: 4, percentage: 40, alreadySubmitted: true });
    expect(supabase.__rows('ca_quiz_attempts')).toHaveLength(1);
  });

  test('below 80% is not excellent', async () => {
    const rows = weekQuestions();
    supabase.__seed('ca_quiz_questions', rows);
    const res = await submit({ answers: answersFor(rows, 7) });
    expect(res.body).toMatchObject({ percentage: 70, excellence: false });
  });

  test("a quiz started last week can still be submitted against last week's questions", async () => {
    const rows = weekQuestions({ week_start: '2026-11-01' });
    supabase.__seed('ca_quiz_questions', rows);
    const res = await submit({ weekStart: '2026-11-01', answers: answersFor(rows, 10) });
    expect(res.body).toMatchObject({ weekStart: '2026-11-01', score: 10 });
  });

  test("with a 42-question week, the quiz is graded out of the student's own 10", async () => {
    const rows = bank();
    supabase.__seed('ca_quiz_questions', rows);
    const week = (await request(app).get(`/current-affairs/quiz/week?ageGroup=7-12&studentEmail=${EMAIL}`).set(auth(EMAIL))).body;
    const mine = week.questions.map((q) => rows.find((r) => r.id === q.id));
    // Answers to every question in the bank: only the student's 10 count.
    const res = await submit({ answers: answersFor([...mine.slice(0, 7), ...rows.filter((r) => !mine.includes(r))], 7) });
    expect(res.body).toMatchObject({ score: 7, total: 10, percentage: 70 });
    expect(res.body.results.map((r) => r.questionId)).toEqual(week.questions.map((q) => q.id));
  });

  test('validation, missing quiz and sign-in checks', async () => {
    expect((await submit({ answers: 'x' })).status).toBe(400);
    expect((await submit({ answers: [] })).status).toBe(404); // no quiz this week
    expect((await request(app).post('/current-affairs/quiz/submit').send({ ageGroup: '7-12', answers: [] })).status).toBe(400);
    const other = await request(app).post('/current-affairs/quiz/submit').set(auth('someone@else.in'))
      .send({ studentEmail: EMAIL, ageGroup: '7-12', answers: [] });
    expect(other.status).toBe(403);
  });
});
