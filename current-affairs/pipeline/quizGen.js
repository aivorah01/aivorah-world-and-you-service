// Weekly quiz question bank. Runs early every Sunday. For the quiz of
// week_start S (a Sunday) it takes the PUBLISHED stories with publish_date
// S-7 to S-1 (the week that just ended: 6 a day, so up to 42) and writes
// exactly ONE question per story for each age group, from that story only.
// The questions are published at once (no approval step); an Aivorah admin
// can still edit or take one down in the admin tool.
//
// Each student then plays 10 of the week's questions, chosen per student
// (services/quiz.js pickForStudent), so the bank is the whole week.
//
// Running it again only fills in stories that have no question yet (a story
// added later, or one the AI could not do the first time); force replaces
// the week's questions.
const crypto = require('crypto');
const { AGE_GROUPS, CATEGORIES, localDate, addDays, quizWeekStart, quizStoryWindow } = require('../services/content');
const { QUIZ_SIZE } = require('../services/quiz');
const { check } = require('../services/db');
const { createLlm } = require('./llm');

const STORIES_PER_CALL = 7;
const MAX_STORIES = 60;
const TYPES = ['mcq', 'true_false', 'reasoning'];
const LIVE = ['draft', 'review', 'published'];

const PROMPT_D = 'You write quiz questions for children in India from news stories published this week. Write exactly ONE question for EACH story given, answerable from that story alone; never use outside knowledge. Age group: {AGE}. For 7-12 write simple, basic-knowledge questions in simple English (mostly multiple choice, a few true/false). For 13-15 write a mix of knowledge and reasoning questions in intermediate English. Question types: "mcq" (4 options), "true_false" (options exactly ["True","False"]), "reasoning" (4 options, asking why or how something applies). Return only JSON: {"questions":[{"story_index":number,"question_type":"mcq|true_false|reasoning","question":"","options":[],"correct_index":number,"explanation":"why the answer is correct, 1-2 sentences","extra_fact":"one short extra fact stated in the story"}]} with one entry for every story_index.';

// The quiz to generate: the upcoming Sunday, or today when today is a Sunday.
function defaultWeekStart(now = new Date()) {
  const today = localDate(now);
  const sunday = quizWeekStart(today);
  return sunday === today ? today : addDays(sunday, 7);
}

const str = (v) => String(v ?? '').trim();

// Returns { question } (a ca_quiz_questions row without week/age/position) or
// { error }. The category is always the story's own.
function checkQuestion(q, stories) {
  const story = stories[Number(q?.story_index)];
  if (!story) return { error: 'story_index does not match a story' };
  if (!CATEGORIES.includes(story.category)) return { error: `unknown category ${story.category}` };
  if (!TYPES.includes(q.question_type)) return { error: `unknown question_type ${q.question_type}` };
  const question = str(q.question);
  if (question.length < 10 || question.length > 300) return { error: 'question length is not sensible' };
  const options = (Array.isArray(q.options) ? q.options : []).map(str);
  if (q.question_type === 'true_false') {
    if (options.length !== 2 || options[0] !== 'True' || options[1] !== 'False') return { error: 'true_false needs options exactly ["True","False"]' };
  } else if (options.length !== 4) return { error: `${q.question_type} needs 4 options` };
  if (options.some((o) => !o || o.length > 160)) return { error: 'an option is empty or too long' };
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) return { error: 'options are not distinct' };
  const correct = Number(q.correct_index);
  if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) return { error: 'correct_index is not one of the options' };
  const explanation = str(q.explanation);
  if (!explanation) return { error: 'explanation is empty' };
  return {
    question: {
      category: story.category, question_type: q.question_type, question, options, correct_index: correct,
      explanation, extra_fact: str(q.extra_fact) || null, story_id: story.id,
    },
  };
}

function storyBlock(stories, ageGroup) {
  const col = AGE_GROUPS[ageGroup].column;
  return stories.map((s, i) => [
    `STORY ${i} [${s.category}] ${s[`title_${col}`]}`,
    `What happened: ${s[`what_happened_${col}`]}`,
    `Why it matters: ${s[`why_important_${col}`]}`,
    s.did_you_know ? `Did you know: ${s.did_you_know}` : '',
  ].filter(Boolean).join('\n')).join('\n\n');
}

// One AI call for a batch of stories; keeps the first valid question per story.
async function askBatch(batch, ageGroup, llm, kept, dropped) {
  const prompt = `${PROMPT_D.replace('{AGE}', ageGroup)}\n\nSTORIES:\n${storyBlock(batch, ageGroup)}`;
  let answer;
  try {
    answer = await llm.json('quiz', prompt, { maxTokens: 3500 });
  } catch (err) {
    dropped.push({ error: err.budget ? err.message : `not valid JSON: ${err.message}` });
    return;
  }
  for (const q of Array.isArray(answer?.questions) ? answer.questions : []) {
    const checked = checkQuestion(q, batch);
    if (!checked.question) { dropped.push({ error: checked.error, question: str(q?.question).slice(0, 80) }); continue; }
    if (!kept.has(checked.question.story_id)) kept.set(checked.question.story_id, checked.question);
  }
}

// One question per story: batches of up to 7 stories, then one retry call for
// the stories still without a usable question. Whatever is still missing is
// reported (that story is simply not in the quiz).
async function generateForStories(stories, ageGroup, llm) {
  const kept = new Map();
  const dropped = [];
  for (let i = 0; i < stories.length; i += STORIES_PER_CALL) {
    const batch = stories.slice(i, i + STORIES_PER_CALL);
    await askBatch(batch, ageGroup, llm, kept, dropped);
    const missing = batch.filter((s) => !kept.has(s.id));
    if (missing.length) await askBatch(missing, ageGroup, llm, kept, dropped);
  }
  return {
    questions: stories.filter((s) => kept.has(s.id)).map((s) => kept.get(s.id)),
    missing: stories.filter((s) => !kept.has(s.id)),
    dropped,
  };
}

/**
 * Writes the week's question bank for both age groups: one question per
 * published story. Writes only when dryRun is false AND CA_PIPELINE_ENABLED=true.
 */
async function generateWeeklyQuiz({ supabase, llm = createLlm(), weekStart, force = false, dryRun = false, env = process.env, now = new Date() } = {}) {
  const runId = crypto.randomUUID();
  const week = weekStart || defaultWeekStart(now);
  if (quizWeekStart(week) !== week) throw new Error('weekStart must be a Sunday (YYYY-MM-DD)');
  const { from, to } = quizStoryWindow(week);
  const writesEnabled = !dryRun && String(env.CA_PIPELINE_ENABLED || '').toLowerCase() === 'true';
  const report = {
    runId, weekStart: week, storiesFrom: from, storiesTo: to, mode: writesEnabled ? 'write' : 'dry-run',
    rule: `One question per published story with publish_date ${from} to ${to}; each student plays ${QUIZ_SIZE} of them.`,
    stories: 0, ageGroups: {}, rows: [],
  };

  const stories = check(await supabase.from('ca_stories')
    .select('id, category, publish_date, title_kid, what_happened_kid, why_important_kid, title_teen, what_happened_teen, why_important_teen, did_you_know')
    .eq('status', 'published').gte('publish_date', from).lte('publish_date', to)
    .order('publish_date', { ascending: true }).order('priority', { ascending: false }).limit(MAX_STORIES)) || [];
  report.stories = stories.length;
  if (stories.length < QUIZ_SIZE) report.note = `Only ${stories.length} published stories this week: every student gets the same ${stories.length} question(s).`;
  const order = new Map(stories.map((s, i) => [s.id, i + 1]));

  for (const ageGroup of Object.keys(AGE_GROUPS)) {
    const existing = check(await supabase.from('ca_quiz_questions').select('id, status, story_id')
      .eq('week_start', week).eq('age_group', ageGroup)) || [];
    let live = existing.filter((q) => LIVE.includes(q.status));
    // Questions the old approval flow left waiting (review/draft) are
    // published, one per story; a second one for the same story is archived.
    const waiting = force ? [] : live.filter((q) => q.status !== 'published');
    if (waiting.length && writesEnabled) {
      const seen = new Set(live.filter((q) => q.status === 'published').map((q) => q.story_id).filter(Boolean));
      const publish = [];
      const extra = [];
      for (const q of waiting) {
        if (q.story_id && seen.has(q.story_id)) { extra.push(q.id); continue; }
        if (q.story_id) seen.add(q.story_id);
        publish.push(q.id);
      }
      if (publish.length) check(await supabase.from('ca_quiz_questions').update({ status: 'published', reviewed_by: 'auto', reviewed_at: new Date().toISOString() }).in('id', publish).select('id'));
      if (extra.length) check(await supabase.from('ca_quiz_questions').update({ status: 'archived' }).in('id', extra).select('id'));
      live = live.filter((q) => !extra.includes(q.id));
      report.ageGroups[ageGroup] = { waitingPublished: publish.length, duplicatesArchived: extra.length };
    }
    const covered = new Set(force ? [] : live.map((q) => q.story_id).filter(Boolean));
    const todo = stories.filter((s) => !covered.has(s.id));
    const age = { ...(report.ageGroups[ageGroup] || {}), alreadyHad: covered.size, produced: 0, missing: [], dropped: [] };
    report.ageGroups[ageGroup] = age;
    if (!todo.length) continue;

    const { questions, missing, dropped } = await generateForStories(todo, ageGroup, llm);
    const stamp = new Date().toISOString();
    const rows = questions.map((q) => ({
      ...q, week_start: week, age_group: ageGroup, status: 'published', reviewed_by: 'auto', reviewed_at: stamp, position: order.get(q.story_id) || 0,
    }));
    Object.assign(age, {
      produced: rows.length,
      types: rows.reduce((t, r) => ({ ...t, [r.question_type]: (t[r.question_type] || 0) + 1 }), {}),
      missing: missing.map((s) => s.title_kid),
      dropped,
    });
    if (writesEnabled) {
      // force: the old questions leave the quiz (answers already given to them still count).
      if (force && live.length) {
        check(await supabase.from('ca_quiz_questions').update({ status: 'archived' }).in('id', live.map((q) => q.id)).select('id'));
        age.archived = live.length;
      }
      if (rows.length) check(await supabase.from('ca_quiz_questions').insert(rows).select('id'));
      age.saved = rows.length;
    } else {
      report.rows.push(...rows);
    }
  }
  report.aiCalls = { quiz: llm.used.quiz };
  return report;
}

function summarizeQuiz(report) {
  const ages = Object.entries(report.ageGroups).map(([age, r]) => `${age}: ${r.produced} new question(s)`
    + `${r.alreadyHad ? `, ${r.alreadyHad} already there` : ''}`
    + `${r.waitingPublished ? ` (${r.waitingPublished} were waiting for approval, now published)` : ''}`
    + `${r.missing.length ? `, no question for ${r.missing.length} stor${r.missing.length === 1 ? 'y' : 'ies'}` : ''}`
    + `${r.dropped.length ? `, dropped ${r.dropped.length}` : ''}`).join('; ');
  return `[ca-quiz] ${report.runId} week ${report.weekStart} ${report.mode}: ${report.stories} published stories (${report.storiesFrom} to ${report.storiesTo}); ${ages}`;
}

module.exports = { generateWeeklyQuiz, generateForStories, summarizeQuiz, checkQuestion, defaultWeekStart, PROMPT_D, STORIES_PER_CALL };
