// The daily Current Affairs pipeline: collect, select, verify, write, publish.
// Publishes up to 6 stories a day (STORIES_PER_DAY) with no approval step:
// status 'published', reviewed_by 'auto'. is_true_fact stays false (no person
// checked it); review_notes keeps the automatic check. An Aivorah admin can
// still edit or take down a live story in the admin tool.
//
// Stories the source CONTRADICTS are dropped (verify.js). VERIFIED stories
// are used before UNCLEAR ones. A day with fewer good items publishes fewer
// stories (never padded). A second run on the same day only fills what is
// missing up to 6.
//
// It prepares the NEXT day's digest (publish_date = tomorrow, India time), so
// students have a full digest from midnight. CA_DIGEST_DAYS_AHEAD (0-3,
// default 1) changes how far ahead; 0 publishes for the same day.
const crypto = require('crypto');
const { localDate, addDays } = require('../services/content');
const audit = require('../services/audit');
const { collect } = require('./collect');
const { select, STORIES_PER_DAY } = require('./select');
const { verify } = require('./verify');
const { write } = require('./write');
const { createLlm } = require('./llm');

const PUBLISHED = 'published';

// One ca_stories row from a written story.
function toRow(story, { publishDate, rank, now = new Date() }) {
  const w = story.written;
  const [w1, w2, w3] = w.words;
  const v = story.verification;
  return {
    category: story.category,
    publish_date: publishDate,
    priority: Math.round(story.score * 10) + Math.max(0, 7 - rank), // higher = more important
    status: PUBLISHED,
    is_true_fact: false,
    reviewed_by: 'auto',
    reviewed_at: now.toISOString(),
    title_kid: w.kid.title, summary_kid: w.kid.summary, what_happened_kid: w.kid.what_happened, why_important_kid: w.kid.why_important,
    title_teen: w.teen.title, summary_teen: w.teen.summary, what_happened_teen: w.teen.what_happened, why_important_teen: w.teen.why_important,
    did_you_know: w.did_you_know,
    new_word_1: w1?.word || null, def_1: w1?.definition || null,
    new_word_2: w2?.word || null, def_2: w2?.definition || null,
    new_word_3: w3?.word || null, def_3: w3?.definition || null,
    think_about_it: w.think_about_it,
    age_extras: {},
    source: story.source,
    source_url: story.link,
    source_url_hash: story.hash,
    review_notes: reviewNotes(v, story.alsoReportedBy),
  };
}

// The check result first (the admin tool reads 'AUTO: VERIFIED' / 'AUTO: CHECK'),
// then other outlets that reported the same event, for the editor to compare.
function reviewNotes(verification, alsoReportedBy = []) {
  const head = verification.result === 'VERIFIED' ? 'AUTO: VERIFIED' : `AUTO: CHECK - ${verification.note}`;
  const others = (alsoReportedBy || []).map((o) => `${o.source}: ${o.title} (${o.link})`);
  return others.length ? `${head}\nPossibly the same story elsewhere (check before relying on it): ${others.join('; ')}` : head;
}

// VERIFIED first, then UNCLEAR; within each, the AI's ranking (best first).
function verifiedFirst(kept) {
  return [...kept].sort((a, b) => Number(b.verification.result === 'VERIFIED') - Number(a.verification.result === 'VERIFIED'));
}

// How many more stories the day can take (6 minus those already published for it).
async function openSlots(supabase, publishDate) {
  const { data, error } = await supabase.from('ca_stories').select('id')
    .eq('status', PUBLISHED).eq('publish_date', publishDate);
  if (error) throw new Error(`Could not count the day's stories: ${error.message}`);
  return Math.max(0, STORIES_PER_DAY - (data || []).length);
}

// Stories the old approval flow left waiting (status 'review', saved by the
// pipeline) for today or a later day are published now, best first, up to 6
// a day. Nobody can approve them any more, so without this they would never
// be shown. Rewrites an admin asked for (AUTO: REGENERATED) are left alone.
async function publishPending(supabase, today, now, report) {
  const { data, error } = await supabase.from('ca_stories').select('id, publish_date, priority, review_notes, source')
    .eq('status', 'review').gte('publish_date', today)
    .order('publish_date', { ascending: true }).order('priority', { ascending: false });
  if (error) throw new Error(`Could not read the stories waiting for approval: ${error.message}`);
  const pending = (data || []).filter((r) => !String(r.review_notes || '').startsWith('AUTO: REGENERATED'));
  const dates = [...new Set(pending.map((r) => r.publish_date))];
  for (const date of dates) {
    const ids = pending.filter((r) => r.publish_date === date).slice(0, await openSlots(supabase, date)).map((r) => r.id);
    if (!ids.length) continue;
    const { data: done, error: err } = await supabase.from('ca_stories')
      .update({ status: PUBLISHED, reviewed_by: 'auto', reviewed_at: now.toISOString() })
      .in('id', ids).eq('status', 'review').select('id, publish_date');
    if (err) throw new Error(`Could not publish the waiting stories for ${date}: ${err.message}`);
    report.pendingPublished += (done || []).length;
    await audit.record((done || []).map((r) => ({
      actor: 'pipeline', action: 'story.published', entityType: 'story', entityId: r.id,
      before: { status: 'review' }, after: { status: PUBLISHED, publish_date: r.publish_date },
      detail: 'Published automatically (it was waiting for approval under the old flow)',
    })), { client: supabase });
  }
}

async function saveRows(supabase, rows, report) {
  for (const row of rows) {
    if (row.status !== PUBLISHED || row.is_true_fact !== false || row.reviewed_by !== 'auto') throw new Error('The pipeline saves only its own automatically published stories');
    const { data, error } = await supabase.from('ca_stories').insert(row).select('id');
    if (!error) {
      report.saved++;
      const id = Array.isArray(data) ? data[0]?.id : data?.id;
      // Published with no approval step; the history says so.
      await audit.record({
        actor: 'pipeline', action: 'story.published', entityType: 'story', entityId: id,
        after: { status: row.status, publish_date: row.publish_date },
        detail: `Published automatically from ${row.source} for ${row.publish_date}: ${row.review_notes}`,
      }, { client: supabase });
      continue;
    }
    if (error.code === '23505') report.skipped.push({ title: row.title_kid, reason: 'already saved (same source link)' });
    else report.skipped.push({ title: row.title_kid, reason: `save failed: ${error.message}` });
  }
}

/**
 * Runs the pipeline once. Writes only when dryRun is false AND
 * CA_PIPELINE_ENABLED=true; otherwise the report lists the rows it would save.
 */
async function runDailyPipeline({ supabase, fetchImpl, llm = createLlm(), now = new Date(), dryRun = false, env = process.env } = {}) {
  const runId = crypto.randomUUID();
  const today = localDate(now);
  const publishDate = addDays(today, daysAhead(env));
  const writesEnabled = !dryRun && String(env.CA_PIPELINE_ENABLED || '').toLowerCase() === 'true';
  const report = {
    runId, date: publishDate, runDate: today, startedAt: now.toISOString(), mode: writesEnabled ? 'write' : 'dry-run',
    ...(dryRun || writesEnabled ? {} : { note: 'CA_PIPELINE_ENABLED is not "true": nothing was saved.' }),
    target: STORIES_PER_DAY, slots: STORIES_PER_DAY, pendingPublished: 0,
    feeds: {}, collected: {}, selected: {}, verification: {}, written: 0, saved: 0, skipped: [], rows: [],
  };

  if (writesEnabled) {
    await publishPending(supabase, today, now, report);
    report.slots = await openSlots(supabase, publishDate);
    if (!report.slots) {
      report.note = `${publishDate} already has ${STORIES_PER_DAY} published stories: nothing to do.`;
      report.finishedAt = new Date().toISOString();
      return report;
    }
  }

  const collected = await collect({ supabase, fetchImpl, now });
  report.feeds = { read: collected.report.feedsRead.length, failed: collected.report.feedsFailed };
  report.collected = collected.report;

  const chosen = await select(collected.items, llm);
  report.selected = chosen.report;

  const checked = await verify(chosen.picks, llm, { fetchImpl });
  report.verification = { verified: checked.report.verified, unclear: checked.report.unclear, dropped: checked.report.dropped };

  const written = await write(verifiedFirst(checked.kept), llm, { limit: report.slots });
  report.written = written.report.written;
  report.skipped.push(...written.report.skipped);

  const rows = written.stories.map((s, rank) => toRow(s, { publishDate, rank, now }));
  if (rows.length < report.slots) report.short = `Only ${rows.length} of ${report.slots} stories could be published for ${publishDate}.`;
  if (writesEnabled) await saveRows(supabase, rows, report);
  else report.rows = rows;
  report.aiCalls = { ...llm.used };
  report.finishedAt = new Date().toISOString();
  return report;
}

// A short, safe summary for the server console (no page text, no secrets).
function summarize(report) {
  const waiting = report.pendingPublished ? `; published ${report.pendingPublished} that were waiting for approval` : '';
  if (report.slots === 0) return `[ca-pipeline] ${report.runId} ${report.date} ${report.mode}: ${report.note}${waiting}`;
  const failed = (report.feeds.failed || []).map((f) => `${f.source} (${f.reason})`).join('; ') || 'none';
  return `[ca-pipeline] ${report.runId} ${report.date} ${report.mode}: feeds read ${report.feeds.read}, failed ${failed}; `
    + `items ${report.collected.collected} -> kept ${report.collected.kept}; selected ${report.selected.selected}${report.selected.error ? ` (${report.selected.error})` : ''}; `
    + `verified ${report.verification.verified}, unclear ${report.verification.unclear}, dropped ${report.verification.dropped.length}; `
    + `written ${report.written}; published ${report.saved} of ${report.slots}; skipped ${report.skipped.length}${waiting}`;
}

// How many days ahead the digest is prepared: CA_DIGEST_DAYS_AHEAD, 0 to 3, default 1 (tomorrow).
function daysAhead(env = process.env) {
  const raw = env.CA_DIGEST_DAYS_AHEAD;
  if (raw === undefined || raw === '') return 1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 3 ? n : 1;
}

module.exports = { runDailyPipeline, publishPending, toRow, reviewNotes, summarize, daysAhead, verifiedFirst, PUBLISHED };
