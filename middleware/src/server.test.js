process.env.DB_PATH = ':memory:';
import test from 'node:test';
import assert from 'node:assert/strict';
const { server } = await import('./server.js');
const { usHolidays: interviewersHolidays } = await import('./interviewers.js');

let base;
test.before(() => new Promise((r) => server.listen(0, () => { base = `http://localhost:${server.address().port}`; r(); })));
test.after(() => server.close());

const call = (path, method = 'GET', body) =>
  fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });

const valid = { title: 'Backend Engineer', skill_desc: 'Node, SQL', role_family: 'Engineering', level: 'Senior (L4–L5)', target_close_days: 45 };

test('create defaults status to New and generates req_id', async () => {
  const res = await call('/api/requisitions', 'POST', { ...valid, status: 'Fulfilled', req_id: 'X' });
  assert.equal(res.status, 201);
  const r = await res.json();
  assert.equal(r.status, 'New');
  assert.match(r.req_id, /^REQ-\d{4}$/);
  assert.ok(r.opened_at);
});

test('validation rejects bad input', async () => {
  const res = await call('/api/requisitions', 'POST', { ...valid, level: 'Intern', target_close_days: 0, title: '' });
  assert.equal(res.status, 400);
  const { details } = await res.json();
  assert.ok(details.level && details.target_close_days && details.title);
});

test('jd_quality is optional, validated and stored', async () => {
  assert.equal((await (await call('/api/requisitions', 'POST', valid)).json()).jd_quality, null);
  const ok = await (await call('/api/requisitions', 'POST', { ...valid, jd_quality: 'High' })).json();
  assert.equal(ok.jd_quality, 'High');
  assert.equal((await (await call(`/api/requisitions/${ok.req_id}`)).json()).jd_quality, 'High');
  assert.equal((await call('/api/requisitions', 'POST', { ...valid, jd_quality: 'Great' })).status, 400);
});

test('list and get', async () => {
  const list = await (await call('/api/requisitions')).json();
  assert.ok(list.length >= 1);
  assert.equal((await call(`/api/requisitions/${list[0].req_id}`)).status, 200);
  assert.equal((await call('/api/requisitions/REQ-9999')).status, 404);
});

test('only cancel is allowed on edit', async () => {
  const { req_id } = await (await call('/api/requisitions', 'POST', valid)).json();
  assert.equal((await call(`/api/requisitions/${req_id}`, 'PUT', { title: 'x' })).status, 400);
  assert.equal((await call(`/api/requisitions/${req_id}`, 'PUT', { status: 'Fulfilled' })).status, 400);
  const res = await call(`/api/requisitions/${req_id}`, 'PUT', { status: 'Canceled' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, 'Canceled');
  assert.equal((await call(`/api/requisitions/${req_id}`)).status, 404); // fully deleted
});

test('generate-jd: prompts, validation, missing key, and LLM call', async () => {
  const p = await (await call('/api/requisitions/jd-prompts')).json();
  assert.deepEqual(p.qualities, ['High Quality', 'Medium Quality', 'Low Quality']);
  assert.match(p.prompts['High Quality'], /1 to 10/);

  const body = { title: 'SRE', role_family: 'Engineering', level: 'Manager (EM)', quality: 'High Quality' };
  assert.equal((await call('/api/requisitions/generate-jd', 'POST', { ...body, quality: 'Best' })).status, 400);
  assert.equal((await call('/api/requisitions/generate-jd', 'POST', { ...body, role_family: '' })).status, 400);
  assert.equal((await call('/api/requisitions/generate-jd', 'POST', { ...body, level: '' })).status, 400);
  assert.equal((await call('/api/requisitions/generate-jd', 'POST', { ...body, title: ' ' })).status, 400);

  delete process.env.OPENAI_API_KEY;
  assert.equal((await call('/api/requisitions/generate-jd', 'POST', body)).status, 503);

  process.env.OPENAI_API_KEY = 'test-key';
  const realFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.openai.com')) {
      sent = { url, opts };
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Generated JD' } }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  try {
    const res = await call('/api/requisitions/generate-jd', 'POST', { ...body, prompt: 'Custom for {{title}} at {{level}}' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).skill_desc, 'Generated JD');
    assert.equal(sent.opts.headers.Authorization, 'Bearer test-key');
    assert.equal(JSON.parse(sent.opts.body).messages[0].content, 'Custom for SRE at Manager (EM)');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.OPENAI_API_KEY;
  }
});

test('sla-targets: empty, replace with substeps and order, validation, replace again', async () => {
  assert.deepEqual(await (await call('/api/sla-targets')).json(), { steps: [] });
  const res = await call('/api/sla-targets', 'PUT', { steps: [
    { name: 'Screen', sla_days: 3, substeps: [{ name: 'Phone', sla_days: 1 }, { name: 'Assessment', sla_days: 2 }] },
    { name: 'Onsite', sla_days: 7 },
  ] });
  assert.equal(res.status, 200);
  const { steps } = await res.json();
  assert.deepEqual(steps.map((s) => s.name), ['Screen', 'Onsite']);
  assert.deepEqual(steps[0].substeps.map((s) => s.name), ['Phone', 'Assessment']);
  assert.deepEqual(steps[1].substeps, []);

  const bad = await call('/api/sla-targets', 'PUT', { steps: [{ name: '', sla_days: 0, substeps: [{ name: 'x', sla_days: 1.5 }] }] });
  assert.equal(bad.status, 400);
  const { details } = await bad.json();
  assert.ok(details['steps[0].name'] && details['steps[0].sla_days'] && details['steps[0].substeps[0].sla_days']);
  assert.equal((await call('/api/sla-targets', 'PUT', {})).status, 400);

  // failed validation must not have changed stored data; reorder persists
  await call('/api/sla-targets', 'PUT', { steps: [{ name: 'Onsite', sla_days: 7 }, { name: 'Screen', sla_days: 3 }] });
  const after = await (await call('/api/sla-targets')).json();
  assert.deepEqual(after.steps.map((s) => s.name), ['Onsite', 'Screen']);
});

test('num_roles defaults to 1, is stored, and must be a positive integer', async () => {
  const d = await (await call('/api/requisitions', 'POST', valid)).json();
  assert.equal(d.num_roles, 1);
  const c = await (await call('/api/requisitions', 'POST', { ...valid, num_roles: 3 })).json();
  assert.equal(c.num_roles, 3);
  assert.equal((await (await call(`/api/requisitions/${c.req_id}`)).json()).num_roles, 3);
  for (const bad of [0, -1, 1.5, '2', null]) {
    const res = await call('/api/requisitions', 'POST', { ...valid, num_roles: bad });
    assert.equal(res.status, 400, `num_roles=${bad}`);
    assert.ok((await res.json()).details.num_roles);
  }
});

test('sourcing-channels: seeded, create, validation, duplicate, update, delete', async () => {
  const { channels, options } = await (await call('/api/sourcing-channels')).json();
  assert.ok(channels.some((c) => c.name === 'Dice' && c.role_family === 'Engineering'));
  assert.deepEqual(options.role_families, ['Engineering', 'Non-Engineering', 'Both']);

  const lvl = options.levels[0].value;
  const body = { name: 'Test Board', category: 'Job Board', role_family: 'Both', levels: [lvl], description: ' x ' };
  const res = await call('/api/sourcing-channels', 'POST', body);
  assert.equal(res.status, 201);
  const c = await res.json();
  assert.deepEqual([c.levels, c.description], [[lvl], 'x']);

  assert.equal((await call('/api/sourcing-channels', 'POST', { ...body, name: 'test board' })).status, 400); // case-insensitive dup
  const bad = await call('/api/sourcing-channels', 'POST', { name: '', category: 'X', role_family: 'Y', levels: [] });
  assert.equal(bad.status, 400);
  const { details } = await bad.json();
  assert.ok(details.name && details.category && details.role_family && details.levels);
  assert.equal((await call('/api/sourcing-channels', 'POST', { ...body, name: 'Other', levels: ['Intern'] })).status, 400);

  const up = await call(`/api/sourcing-channels/${c.id}`, 'PUT', { ...body, role_family: 'Engineering', levels: options.levels.map((l) => l.value) });
  assert.equal((await up.json()).levels.length, options.levels.length);
  assert.equal((await call('/api/sourcing-channels/99999', 'PUT', body)).status, 404);

  assert.equal((await call(`/api/sourcing-channels/${c.id}`, 'DELETE')).status, 204);
  assert.equal((await call(`/api/sourcing-channels/${c.id}`, 'DELETE')).status, 404);
});

test('candidates: need SLA stage, create sets first stage and moves requisition to In-Progress', async () => {
  const req = await (await call('/api/requisitions', 'POST', valid)).json();
  const body = { req_id: req.req_id, source_channel: 'dice', name: ' Ada Lovelace ', skill_desc: 'Compilers' };

  await call('/api/sla-targets', 'PUT', { steps: [] });
  const none = await call('/api/candidates', 'POST', body);
  assert.equal(none.status, 400);
  assert.match((await none.json()).error, /SLA/);
  assert.equal((await (await call(`/api/requisitions/${req.req_id}`)).json()).status, 'New');

  await call('/api/sla-targets', 'PUT', { steps: [{ name: 'Screen', sla_days: 3 }, { name: 'Onsite', sla_days: 7 }] });
  const res = await call('/api/candidates', 'POST', body);
  assert.equal(res.status, 201);
  const c = await res.json();
  assert.match(c.candidate_id, /^CAND-\d{4}$/);
  assert.deepEqual([c.name, c.source_channel, c.stage, c.req_id], ['Ada Lovelace', 'Dice', 'Screen', req.req_id]);
  assert.ok(c.applied_at && c.stage_entered_at);
  assert.equal((await (await call(`/api/requisitions/${req.req_id}`)).json()).status, 'In-Progress');

  const listed = await (await call(`/api/candidates?req_id=${req.req_id}`)).json();
  assert.equal(listed.length, 1);
  assert.equal((await (await call('/api/candidates?req_id=REQ-9999')).json()).length, 0);
});

test('candidates: validation, unknown channel, inactive requisition', async () => {
  await call('/api/sla-targets', 'PUT', { steps: [{ name: 'Screen', sla_days: 3 }] });
  const req = await (await call('/api/requisitions', 'POST', valid)).json();
  const bad = await call('/api/candidates', 'POST', { req_id: req.req_id, source_channel: 'Nope', name: '', skill_desc: '' });
  assert.equal(bad.status, 400);
  const { details } = await bad.json();
  assert.ok(details.source_channel && details.name && details.skill_desc);
  assert.equal((await call('/api/candidates', 'POST', { req_id: 'REQ-9999', source_channel: 'Dice', name: 'x', skill_desc: 'y' })).status, 400);

  await call(`/api/requisitions/${req.req_id}`, 'PUT', { status: 'Canceled' });
  const res = await call('/api/candidates', 'POST', { req_id: req.req_id, source_channel: 'Dice', name: 'x', skill_desc: 'y' });
  assert.equal(res.status, 400);
  assert.ok((await res.json()).details.req_id);
});

test('generate-skillset: prompts, validation, missing key, and LLM call uses the requisition JD', async () => {
  const p = await (await call('/api/candidates/skillset-prompts')).json();
  assert.deepEqual(p.qualities, ['High Quality', 'Medium Quality', 'Low Quality']);
  assert.match(p.prompts['High Quality'], /80%/);
  assert.match(p.prompts['Medium Quality'], /50% and 80%/);
  assert.match(p.prompts['Low Quality'], /less than 50%/);
  for (const q of p.qualities) assert.match(p.prompts[q], /\{\{job_description\}\}/);

  const req = await (await call('/api/requisitions', 'POST', valid)).json();
  const gen = (b) => call('/api/candidates/generate-skillset', 'POST', b);
  assert.equal((await gen({ req_id: 'REQ-9999', quality: 'High Quality' })).status, 400);
  assert.equal((await gen({ req_id: req.req_id, quality: 'Best' })).status, 400);

  delete process.env.OPENAI_API_KEY;
  assert.equal((await gen({ req_id: req.req_id, quality: 'High Quality' })).status, 503);

  process.env.OPENAI_API_KEY = 'test-key';
  const realFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.openai.com')) {
      sent = JSON.parse(opts.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Generated skillset' } }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  try {
    const res = await gen({ req_id: req.req_id, quality: 'Low Quality', prompt: 'JD says: {{job_description}} for {{title}}' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).skill_desc, 'Generated skillset');
    assert.equal(sent.messages[0].content, `JD says: ${valid.skill_desc} for ${valid.title}`);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.OPENAI_API_KEY;
  }
});

test('candidate actions: advance through sub-steps, feedback required, reject, final stage', async () => {
  await call('/api/sla-targets', 'PUT', { steps: [
    { name: 'Screen', sla_days: 3, substeps: [{ name: 'Phone', sla_days: 1 }] },
    { name: 'Onsite', sla_days: 7 },
  ] });
  const req = await (await call('/api/requisitions', 'POST', valid)).json();
  const add = async (name) => (await call('/api/candidates', 'POST', { req_id: req.req_id, source_channel: 'Dice', name, skill_desc: 's' })).json();
  const a = await add('Ada');
  const act = (c, what, feedback) => call(`/api/candidates/${c.candidate_id}/${what}`, 'POST', feedback === undefined ? {} : { feedback });

  assert.equal((await act(a, 'advance')).status, 400);          // feedback mandatory
  assert.equal((await act(a, 'advance', '   ')).status, 400);
  assert.equal((await act(a, 'reject')).status, 400);
  assert.equal((await act({ candidate_id: 'CAND-9999' }, 'advance', 'x')).status, 404);

  // Default move skips the optional sub-step and goes to the next MAIN step (KAN-14 defect fix).
  let d = await (await act(a, 'advance', 'Good screen')).json();   // Screen -> Onsite
  assert.equal(d.stage, 'Onsite');
  assert.equal(d.history.length, 2);
  assert.deepEqual([d.history[0].outcome, d.history[0].feedback], ['Approved', 'Good screen']);
  assert.ok(d.history[0].exited_at);
  assert.deepEqual([d.history[1].stage, d.history[1].exited_at, d.history[1].outcome], ['Onsite', null, null]);

  const last = await act(a, 'advance', 'x');                       // Onsite is final
  assert.equal(last.status, 400);
  assert.match((await last.json()).error, /final stage/);

  const b = await add('Bob');
  const r = await (await act(b, 'reject', 'Lacks depth')).json();
  assert.equal(r.status, 'Rejected');
  assert.equal(r.stage, 'Phone');                                   // lands in the rejection sub-step; process ends
  assert.deepEqual([r.history[0].outcome, r.history[0].feedback], ['Rejected', 'Lacks depth']);
  assert.equal(r.history[1].stage, 'Phone');
  assert.ok(r.history[1].exited_at);
  assert.equal(r.rejection.stage, 'Screen');
  assert.equal(r.rejection.reason_code, 'Lacks depth');
  assert.equal((await act(b, 'advance', 'x')).status, 400);        // rejected candidates cannot move
  assert.equal((await act(b, 'reject', 'x')).status, 400);

  const got = await (await call(`/api/candidates/${b.candidate_id}`)).json();
  assert.equal(got.status, 'Rejected');
  assert.equal((await (await call(`/api/candidates?req_id=${req.req_id}`)).json()).filter((c) => c.status === 'Active').length, 1);

  await call(`/api/requisitions/${req.req_id}`, 'PUT', { status: 'Canceled' });
  const c2 = await act(a, 'advance', 'x');
  assert.equal(c2.status, 404); // cancelling deletes the requisition's candidates
  assert.equal((await call(`/api/candidates?req_id=${req.req_id}`)).status === 200 ? (await (await call(`/api/candidates?req_id=${req.req_id}`)).json()).length : 0, 0);
});

test('AI sourcing: validation, mix split, quality/data class saved, channel weighting', async () => {
  await call('/api/sla-targets', 'PUT', { steps: [{ name: 'Screen', sla_days: 3, substeps: [] }] });
  const req = await (await call('/api/requisitions', 'POST', valid)).json();
  const src = (b) => call('/api/candidates/source', 'POST', { req_id: req.req_id, ...b });
  const p = await (await call('/api/candidates/source-prompt')).json();
  assert.equal(p.max_count, 50);
  assert.match(p.prompt, /at least 80%/);
  assert.match(p.prompt, /between 50% and 80%/);
  assert.match(p.prompt, /less than 50%/);
  assert.match(p.prompt, /\{\{job_description\}\}/);

  assert.equal((await src({ count: 0, mix: { High: 100, Medium: 0, Low: 0 } })).status, 400);
  assert.equal((await src({ count: 51, mix: { High: 100, Medium: 0, Low: 0 } })).status, 400);
  assert.equal((await src({ count: 5, mix: { High: 50, Medium: 20, Low: 20 } })).status, 400);
  assert.equal((await call('/api/candidates/source', 'POST', { req_id: 'REQ-9999', count: 1, mix: { High: 100, Medium: 0, Low: 0 } })).status, 400);

  delete process.env.OPENAI_API_KEY;
  assert.equal((await src({ count: 1, mix: { High: 100, Medium: 0, Low: 0 } })).status, 503);

  process.env.OPENAI_API_KEY = 'test-key';
  const realFetch = globalThis.fetch;
  let n = 0;
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.openai.com')) {
      n += 1;
      const prompt = JSON.parse(opts.body).messages.map((m) => m.content).join('\n');
      const long = Array(80).fill('word').join(' ');
      const stageCount = (/Stages, in order:\n([\s\S]*?)\n\nWrite one note/.exec(prompt)?.[1] ?? '').split('\n').length;
      const content = prompt.includes('Stages, in order:')
        ? JSON.stringify({ notes: Array(stageCount).fill(long) })
        : JSON.stringify({ name: `Person ${n}`, skill_desc: 'Skills', data_class: long });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  try {
    const res = await src({ count: 10, mix: { High: 50, Medium: 30, Low: 20 } });
    assert.equal(res.status, 201);
    const { candidates } = await res.json();
    assert.equal(candidates.length, 20); // 2x the requested number
    const by = (q) => candidates.filter((c) => c.data_quality === q);
    assert.deepEqual([by('High').length, by('Medium').length, by('Low').length], [10, 6, 4]);
    assert.ok(candidates.every((c) => c.data_class.split(' ').length <= 50 && c.stage === 'Screen'));
    // High quality candidates only come from channels that suit an Engineering Manager role.
    const channels = (await (await call('/api/sourcing-channels')).json()).channels;
    const suits = (name) => { const c = channels.find((x) => x.name === name); return c.role_family !== 'Non-Engineering' && c.levels.includes(req.level); };
    assert.ok(by('High').every((c) => suits(c.source_channel)));
    const listed = await (await call(`/api/candidates?req_id=${req.req_id}`)).json();
    assert.equal(listed.length, 20);
    assert.equal((await (await call(`/api/requisitions/${req.req_id}`)).json()).status, 'In-Progress');

    // KAN-21: with a full flow the candidates are spread over every stage, with notes and rejections.
    const mk = (name, sla_days, rej) => ({ name, sla_days, substeps: rej ? [{ name: rej, sla_days: 1 }] : [] });
    await call('/api/sla-targets', 'PUT', { steps: [mk('Profile Received', 2, 'Profile Rejected'), mk('L1 TA Screening', 3, 'L1 Rejected'),
      mk('Core L1 screening', 4, 'Core L1 Rejected'), mk('Offer Extended', 5, 'Offer Rejected')] });
    const req2 = await (await call('/api/requisitions', 'POST', valid)).json();
    const r2 = await call('/api/candidates/source', 'POST', { req_id: req2.req_id, count: 10, mix: { High: 40, Medium: 30, Low: 30 } });
    assert.equal(r2.status, 201);
    const cs = (await r2.json()).candidates;
    assert.equal(cs.length, 20);
    const stages = new Set(cs.map((c) => c.stage));
    for (const st of ['Profile Received', 'L1 TA Screening', 'Core L1 screening', 'Offer Extended', 'Profile Rejected', 'Offer Rejected']) assert.ok(stages.has(st), st);
    assert.ok(cs.some((c) => c.status === 'Rejected') && cs.some((c) => c.status === 'Active'));
    let slaMissed = 0, slaMet = 0;
    for (const c of cs) {
      const d = await (await call(`/api/candidates/${c.candidate_id}`)).json();
      assert.ok(d.history.every((h) => h.feedback === null || h.feedback.split(' ').length <= 50));
      assert.ok(d.history.slice(0, -1).every((h) => h.exited_at && h.feedback), 'closed stages have notes');
      if (d.status === 'Rejected') { assert.ok(d.rejection.reason_code); assert.equal(d.history.at(-1).feedback, d.rejection.reason_code); }
      for (const h of d.history.filter((x) => x.exited_at && x.stage !== d.stage)) {
        const step = (await (await call('/api/sla-targets')).json()).steps.find((x) => x.name === h.stage);
        if (step) (Date.parse(h.exited_at) - Date.parse(h.entered_at) > step.sla_days * 86400000 ? slaMissed++ : slaMet++);
      }
    }
    assert.ok(slaMissed > 0 && slaMet > 0);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.OPENAI_API_KEY;
  }
});

test('KAN-22: rejection reasons fit the step, and nobody is placed in Offer Accepted', async () => {
  const ai = await import('./aisourcing.js');
  const mk = (name, rej) => ({ name, sla_days: 2, substeps: rej ? [{ name: rej, sla_days: 1 }] : [] });
  const steps = [mk('Profile Received', 'TA Screening Rejection'), mk('Level 1 Screening (TA)', 'X1'), mk('Core Skill Interview [L1]', 'Core L1 Rejection'),
    mk('Core Skill Interview [L2]', 'Core L2 Rejection'), mk('Leadership / Soft skills', 'Soft Skills Rejection'), mk('Offer Extended', 'Offer Rejected [Candidate]'),
    mk('Offer Accepted [Candidate]')];
  assert.deepEqual(['technical', 'technical', 'technical', 'technical', 'soft', 'offer', 'accepted'], steps.map((s) => ai.kindOf(s.name)));
  const all = ai.assignSlots(60, steps);
  assert.ok(all.every((s) => s.index !== 6), 'no Offer Accepted candidates');
  assert.ok(all.some((s) => s.index === 5 && !s.rejected) && all.some((s) => s.index === 5 && s.rejected));
  for (const slot of ai.slots(steps).filter((s) => s.rejected)) {
    for (let i = 0; i < 20; i++) {
      const why = ai.buildJourney(slot, steps, 'Dice', Date.now(), Math.random, ['High', 'Low', null][i % 3], 'Manager (EM)').stages.at(-1).why;
      if (slot.index === 4) assert.match(why, /^Soft-skill rejection only/);
      else if (slot.index === 5) assert.match(why, /declined|counter-offer|accepted a counter|chose a competing/);
      else assert.match(why, /^Technical-skills rejection only/);
    }
  }
});

test('KAN-23: history generation honours the accepted-offer rules and stays out of the live views', async () => {
  const mk = (name, rej) => ({ name, sla_days: 2, substeps: rej ? [{ name: rej, sla_days: 1 }] : [] });
  await call('/api/sla-targets', 'PUT', { steps: [mk('Profile Received', 'TA Screening Rejection'), mk('Core Skill Interview [L1]', 'Core L1 Rejection'),
    mk('Leadership / Soft skills', 'Soft Skills Rejection'), mk('Offer Extended', 'Offer Rejected [Candidate]'), mk('Offer Accepted [Candidate]')] });
  const liveBefore = (await (await call('/api/requisitions')).json()).length;

  assert.equal((await call('/api/history/requisitions', 'POST', { total: 0 })).status, 400);
  assert.equal((await call('/api/history/requisitions', 'POST', { min_profiles: 5 })).status, 400);
  assert.equal((await call('/api/history/requisitions', 'POST', { mix: { High: 50, Medium: 20, Low: 20 } })).status, 400);
  const cfg = await (await call('/api/history/requisitions/config')).json();
  assert.equal(cfg.defaults.total, 1000);
  assert.equal(cfg.defaults.min_profiles, 15);

  const res = await call('/api/history/requisitions', 'POST', { total: 60, mix: { High: 50, Medium: 20, Low: 30 }, right_channel_pct: 60 });
  assert.equal(res.status, 201);
  const stats = await res.json();
  assert.equal(stats.requisitions, 60);
  assert.ok(stats.candidates >= 60 * 15);

  const list = await (await call('/api/history/requisitions')).json();
  assert.equal(list.length, 60);
  assert.deepEqual(['High', 'Medium', 'Low'].map((q) => list.filter((r) => r.jd_quality === q).length), [30, 12, 18]);
  assert.ok(list.every((r) => r.candidate_count >= 15));
  assert.ok(list.filter((r) => r.jd_quality !== 'Low').every((r) => r.accepted_count >= 1), 'medium/high requisitions have an accepted offer');
  assert.ok(list.every((r) => r.accepted_count <= r.num_roles));
  assert.equal((await (await call('/api/requisitions')).json()).length, liveBefore, 'history is hidden from live requisitions');
  assert.equal((await (await call('/api/candidates')).json()).filter((c) => list.some((r) => r.req_id === c.req_id)).length, 0);

  // Low quality requisition: nobody from a wrong channel is in the accepted step.
  const channels = (await (await call('/api/sourcing-channels')).json()).channels;
  const right = (ch, fam) => { const c = channels.find((x) => x.name === ch); return c.role_family === 'Both' || c.role_family === fam; };
  let notes = 0;
  for (const r of list.filter((x) => x.jd_quality === 'Low').slice(0, 8)) {
    for (const c of await (await call(`/api/candidates?req_id=${r.req_id}`)).json()) {
      if (c.stage.startsWith('Offer Accepted')) assert.ok(right(c.source_channel, r.role_family));
    }
  }
  const first = (await (await call(`/api/candidates?req_id=${list[0].req_id}`)).json())[0];
  const d = await (await call(`/api/candidates/${first.candidate_id}`)).json();
  assert.ok(d.history.length >= 1 && d.history.every((h) => h.feedback && h.feedback.split(' ').length <= 50));
  notes += d.history.length;
  assert.ok(notes > 0);
  assert.equal((await call(`/api/requisitions/${list[0].req_id}`)).status, 200);

  assert.equal((await call('/api/history/requisitions', 'DELETE')).status, 204);
  assert.equal((await (await call('/api/history/requisitions')).json()).length, 0);
});

test('KAN-24: baseline SLA, current SLA and delay are saved on transitions and backfilled for history', async () => {
  const { db } = await import('./db.js');
  const sla = await import('./sla.js');
  const mk = (name, days, rej) => ({ name, sla_days: days, substeps: rej ? [{ name: rej, sla_days: 1 }] : [] });
  await call('/api/sla-targets', 'PUT', { steps: [mk('Screen', 3, 'Screen Rejected'), mk('Interview', 5, 'Interview Rejected'), mk('Offer Extended', 2, 'Offer Rejected'), mk('Offer Accepted', 1)] });

  // Live transitions: an on-time advance, then a reject.
  const req = await (await call('/api/requisitions', 'POST', valid)).json();
  const [cand] = (await (await call('/api/candidates/source', 'POST', { req_id: req.req_id, count: 1, mix: { High: 100, Medium: 0, Low: 0 } })).json().catch(() => ({ candidates: [] }))).candidates ?? [];
  const created = cand ?? await (await call('/api/candidates', 'POST', { req_id: req.req_id, source_channel: 'Dice', name: 'Pat', skill_desc: 'x' })).json();
  const id = created.candidate_id;
  await call(`/api/candidates/${id}/advance`, 'POST', { feedback: 'ok' });
  // Pretend the Interview stage started 7 days ago (SLA 5), then reject: 2 days late.
  db.prepare("UPDATE stage_events SET entered_at = ? WHERE id = (SELECT MAX(id) FROM stage_events WHERE candidate_id = ?)")
    .run(new Date(Date.now() - 7 * 86400000).toISOString(), Number(id.replace('CAND-', '')));
  await call(`/api/candidates/${id}/reject`, 'POST', { feedback: 'no' });
  const d = await (await call(`/api/candidates/${id}`)).json();
  const [screen, interview, rej] = d.history;
  assert.equal(screen.baseline_sla_days, 3);
  assert.ok(screen.current_sla_days >= 0 && screen.current_sla_days < 0.1);
  assert.equal(screen.sla_delay_days, 0);
  assert.equal(interview.baseline_sla_days, 5);
  assert.ok(Math.abs(interview.current_sla_days - 7) < 0.1);
  assert.ok(Math.abs(interview.sla_delay_days - 2) < 0.1);
  assert.equal(rej.baseline_sla_days, null); // rejection steps have no SLA

  // History: every closed main-step stage has the figures, consistent with each other; backfill restores wiped values.
  await call('/api/history/requisitions', 'POST', { total: 5 });
  const closed = () => db.prepare(`SELECT * FROM stage_events e WHERE exited_at IS NOT NULL AND candidate_id IN
    (SELECT id FROM candidates WHERE req_id IN (SELECT id FROM requisitions WHERE is_history = 1)) AND stage IN ('Screen','Interview','Offer Extended')`).all();
  const check = () => closed().forEach((e) => {
    assert.ok(e.baseline_sla_days > 0 && e.current_sla_days >= 0);
    assert.ok(Math.abs(e.sla_delay_days - Math.max(0, e.current_sla_days - e.baseline_sla_days)) < 0.011);
  });
  check();
  const before = closed().map((e) => [e.id, e.current_sla_days, e.sla_delay_days]);
  assert.ok(before.some(([, , dl]) => dl > 0) && before.some(([, , dl]) => dl === 0), 'mix of delayed and on-time stages');
  db.exec('UPDATE stage_events SET baseline_sla_days = NULL, current_sla_days = NULL, sla_delay_days = NULL');
  assert.ok(sla.backfill() >= before.length);
  check();
  const after = new Map(closed().map((e) => [e.id, [e.current_sla_days, e.sla_delay_days]]));
  for (const [i, cur, dl] of before) { assert.ok(Math.abs(after.get(i)[0] - cur) < 0.011); assert.ok(Math.abs(after.get(i)[1] - dl) < 0.011); }
});

test('KAN-29: LLM pricing CRUD and per-agent model configuration', async () => {
  const { models, providers } = await (await call('/api/llm-pricing')).json();
  assert.deepEqual(providers, ['Anthropic', 'OpenAI']);
  const sonnet = models.find((m) => m.model === 'Claude Sonnet 5.5');
  assert.deepEqual([sonnet.input_cost, sonnet.cached_input_cost, sonnet.output_cost, sonnet.model_id], [2, 0.2, 10, 'claude-sonnet-5-5']);
  assert.equal(models.length >= 5, true);

  const bad = await call('/api/llm-pricing', 'POST', { provider: 'Nope', model: '', input_cost: -1, cached_input_cost: 'x', output_cost: 1 });
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys((await bad.json()).details).sort(), ['cached_input_cost', 'input_cost', 'model', 'provider']);
  const body = { provider: 'OpenAI', model: 'gpt-test', input_cost: 1.5, cached_input_cost: 0.1, output_cost: 6 };
  const made = await (await call('/api/llm-pricing', 'POST', body)).json();
  assert.equal(made.model_id, 'gpt-test'); // defaults to the model name
  assert.equal((await call('/api/llm-pricing', 'POST', body)).status, 400); // duplicate
  assert.equal((await (await call(`/api/llm-pricing/${made.id}`, 'PUT', { ...body, output_cost: 7 })).json()).output_cost, 7);
  assert.equal((await call('/api/llm-pricing/9999', 'PUT', body)).status, 404);

  // Tier defaults: Haiku is small, Sonnet is medium; tagging another model moves the tag (one model per tier).
  const tierOf = async () => Object.fromEntries((await (await call('/api/llm-pricing')).json()).models.filter((m) => m.default_tier).map((m) => [m.default_tier, m.model]));
  assert.deepEqual(await tierOf(), { small: 'Claude Haiku 5.5', medium: 'Claude Sonnet 5.5' });
  assert.equal((await call(`/api/llm-pricing/${made.id}`, 'PUT', { ...body, default_tier: 'huge' })).status, 400);
  await call(`/api/llm-pricing/${made.id}`, 'PUT', { ...body, output_cost: 7, default_tier: 'small' });
  assert.deepEqual(await tierOf(), { small: 'gpt-test', medium: 'Claude Sonnet 5.5' });
  await call(`/api/llm-pricing/${made.id}`, 'PUT', { ...body, output_cost: 7, default_tier: 'large' });
  assert.deepEqual(await tierOf(), { large: 'gpt-test', medium: 'Claude Sonnet 5.5' }); // small is now untagged
  await call(`/api/llm-pricing/${made.id}`, 'PUT', { ...body, output_cost: 7 });
  assert.deepEqual(await tierOf(), { medium: 'Claude Sonnet 5.5' });
  const haiku = models.find((m) => m.model === 'Claude Haiku 5.5');
  await call(`/api/llm-pricing/${haiku.id}`, 'PUT', { ...haiku, default_tier: 'small' }); // restore

  const cfg = await (await call('/api/agent-config')).json();
  assert.deepEqual(cfg.agents.map((a) => a.agent), ['orchestrator', 'offer_insights', 'panel_load', 'pipeline_health', 'rejection_pattern', 'sourcing']);
  assert.ok(cfg.agents.every((a) => a.execution_model_id === null && a.description));
  const set = await call('/api/agent-config/sourcing', 'PUT', { execution_model_id: made.id, validation_model_id: sonnet.id });
  assert.equal(set.status, 200);
  assert.equal((await set.json()).execution_model_id, made.id);
  assert.equal((await call('/api/agent-config/sourcing', 'PUT', { execution_model_id: 9999 })).status, 400);
  assert.equal((await call('/api/agent-config/nope', 'PUT', {})).status, 404);
  assert.equal((await call(`/api/llm-pricing/${made.id}`, 'DELETE')).status, 400); // in use
  await call('/api/agent-config/sourcing', 'PUT', { execution_model_id: null, validation_model_id: null });
  assert.equal((await call(`/api/llm-pricing/${made.id}`, 'DELETE')).status, 204);
});

test('KAN-30: prompt versions per agent: base prompt, copies, default, delete', async () => {
  const list = await (await call('/api/agent-config/sourcing/prompts')).json();
  assert.equal(list.length, 1);
  assert.ok(list[0].is_base && list[0].is_default && list[0].prompt.includes('Sourcing agent')); // migrated from the agent
  const base = list[0];

  assert.equal((await call(`/api/agent-config/sourcing/prompts/${base.id}`, 'DELETE')).status, 400);
  assert.equal((await call(`/api/agent-config/sourcing/prompts/${base.id}`, 'PUT', { prompt: 'x' })).status, 400);
  assert.equal((await call('/api/agent-config/nope/prompts')).status, 404);

  const copy = await (await call('/api/agent-config/sourcing/prompts', 'POST', { name: 'Shorter', copy_from: base.id })).json();
  assert.equal(copy.prompt, base.prompt);
  assert.ok(!copy.is_base && !copy.is_default);
  assert.equal((await call('/api/agent-config/sourcing/prompts', 'POST', { name: 'shorter' })).status, 400); // duplicate name
  assert.equal((await call('/api/agent-config/sourcing/prompts', 'POST', { name: '' })).status, 400);

  const edited = await (await call(`/api/agent-config/sourcing/prompts/${copy.id}`, 'PUT', { name: 'Shorter v2', prompt: 'Be brief.', is_default: true })).json();
  assert.deepEqual([edited.name, edited.prompt, edited.is_default], ['Shorter v2', 'Be brief.', true]);
  const after = await (await call('/api/agent-config/sourcing/prompts')).json();
  assert.deepEqual(after.map((p) => p.is_default), [false, true]); // only one default

  assert.equal((await call(`/api/agent-config/sourcing/prompts/${copy.id}`, 'DELETE')).status, 204);
  const reset = await (await call('/api/agent-config/sourcing/prompts')).json();
  assert.equal(reset.length, 1);
  assert.ok(reset[0].is_base && reset[0].is_default); // deleting the default falls back to the base prompt
});

test('KAN-31: dashboard view, tracked actions and review decisions', async () => {
  const { db } = await import('./db.js');
  const r = await (await call('/api/requisitions', 'POST', valid)).json();
  const id = Number(r.req_id.slice(4));
  db.prepare("UPDATE requisitions SET status = 'In-Progress' WHERE id = ?").run(id);
  db.prepare("INSERT INTO sla_steps (parent_id, position, name, sla_days) VALUES (NULL, 90, 'Dash Interview', 2)").run();
  db.prepare("INSERT INTO sla_steps (parent_id, position, name, sla_days) VALUES (NULL, 91, 'Dash Done', 5)").run(); // the last step is the terminal one
  const ago = (d) => new Date(Date.now() - d * 86400000).toISOString();
  for (const days of [6, 5, 1]) {
    const c = db.prepare("INSERT INTO candidates (req_id, source_channel, name, skill_desc) VALUES (?, 'LinkedIn', 'N', 'S')").run(id);
    db.prepare("INSERT INTO stage_events (candidate_id, stage, entered_at) VALUES (?, 'Dash Interview', ?)").run(c.lastInsertRowid, ago(days));
  }
  const c2 = db.prepare("INSERT INTO candidates (req_id, source_channel, name, skill_desc) VALUES (?, 'LinkedIn', 'N', 'S')").run(id);
  db.prepare("INSERT INTO stage_events (candidate_id, stage, entered_at) VALUES (?, 'Dash Interview', ?)").run(c2.lastInsertRowid, ago(3));
  db.prepare("INSERT INTO rejections (candidate_id, stage, reason_code, rejected_at) VALUES (?, 'Dash Interview', 'Rejected: weak system design and coding', ?)").run(c2.lastInsertRowid, ago(2));
  db.prepare("INSERT INTO rejections (candidate_id, stage, reason_code, rejected_at) VALUES (?, 'Dash Interview', 'zzz', ?)").run(c2.lastInsertRowid, ago(2));

  const v = await (await call(`/api/dashboard?req_id=${r.req_id}`)).json();
  const stage = v.pipeline.find((s) => s.stage === 'Dash Interview');
  assert.equal(stage.candidates, 4);
  assert.equal(stage.past_target, 3);
  assert.equal(stage.status, 'Past target');
  assert.equal(v.findings[0].stage, 'Dash Interview'); // ranked by impact
  assert.match(v.findings[0].title, /slowing 3 candidates/);
  assert.ok(v.findings[0].owner && v.findings[0].action && v.findings[0].confidence);
  assert.equal(v.trust.level, 'Not checked'); // no agent insight yet
  assert.equal(v.requisition_health, null);
  assert.equal(v.rejections.total, 2);
  assert.equal(v.rejections.unclassified.count, 1);
  assert.ok(v.rejections.unclassified.flagged);
  assert.ok(v.validation.flagged.some((q) => q.kind === 'Rejection not categorised'));
  assert.ok(v.requisitions.some((x) => x.req_id === r.req_id));

  // a finding becomes a tracked action, once
  const f = v.findings[0];
  const body = { req_id: r.req_id, finding_key: f.key, title: f.title, owner: 'Engineering lead', due_date: '2026-12-31' };
  assert.equal((await call('/api/dashboard/actions', 'POST', { ...body, owner: 'Nobody' })).status, 400);
  const made = await call('/api/dashboard/actions', 'POST', body);
  assert.equal(made.status, 201);
  const act = await made.json();
  assert.equal((await call('/api/dashboard/actions', 'POST', body)).status, 400);
  assert.equal((await call(`/api/dashboard/actions/${act.id}`, 'PATCH', { status: 'Bogus' })).status, 400);
  assert.equal((await (await call(`/api/dashboard/actions/${act.id}`, 'PATCH', { status: 'Done' })).json()).status, 'Done');
  assert.equal((await call('/api/dashboard/actions/9999', 'PATCH', { status: 'Done' })).status, 404);
  const v2 = await (await call(`/api/dashboard?req_id=${r.req_id}`)).json();
  assert.equal(v2.findings[0].tracked.status, 'Done');
  assert.equal(v2.totals.open_actions, 0);

  // reviewer decisions
  const item = v2.validation.flagged[0];
  assert.equal((await call('/api/dashboard/review', 'POST', { req_id: r.req_id, item_key: item.key, decision: 'correct' })).status, 400); // note needed
  assert.equal((await call('/api/dashboard/review', 'POST', { req_id: r.req_id, item_key: item.key, decision: 'dismiss' })).status, 200);
  const v3 = await (await call(`/api/dashboard?req_id=${r.req_id}`)).json();
  assert.equal(v3.validation.flagged.find((q) => q.key === item.key).decision, 'dismiss');

  // KAN-47: the Pipeline Health agent's insight is the requisition's health, shown above the tabs, and is not one of the agent recommendations
  db.prepare("INSERT INTO agent_runs (run_id, started_at, finished_at, status, tiers, requisition_count) VALUES ('health-run', '2026-12-05T01:00:00Z', '2026-12-05T01:01:00Z', 'completed', '{}', 1)").run();
  const hi = db.prepare("INSERT INTO agent_insights (run_id, agent, recommendation, evidence, confidence, cost_of_insight, alternative, extensions) VALUES ('health-run', ?, ?, '[]', 0.8, '{}', '{}', ?)");
  hi.run('pipeline_health', '62% risk of missing target close.\n• Add an interviewer\n• Chase offers\n• Source more', JSON.stringify({ req_id: r.req_id, actions: ['Add an interviewer', 'Chase offers', 'Source more'],
    probability_of_missing_pct: 62, risk_level: 'high', risk: { days_remaining: 12, target_close_date: '2026-12-31', overdue: false, still_needed: 1, steps_ahead_of_the_leading_candidates: [{ candidate_id: 'CAND-0004' }] },
    validation: { supported: true, issues: [], model: 'm' } }));
  hi.run('sourcing', 'Fix the JD.', JSON.stringify({ req_id: r.req_id }));
  const v4 = await (await call(`/api/dashboard?req_id=${r.req_id}`)).json();
  assert.deepEqual([v4.requisition_health.probability_of_missing_pct, v4.requisition_health.risk_level, v4.requisition_health.days_remaining, v4.requisition_health.actions.length], [62, 'high', 12, 3]);
  assert.equal(v4.requisition_health.trust.level, 'High');
  assert.equal(v4.requisition_health.leading_candidates[0].candidate_id, 'CAND-0004');
  assert.deepEqual(v4.agent_insights.map((i) => i.agent), ['sourcing']);
  db.prepare("DELETE FROM agent_insights WHERE run_id = 'health-run'").run();
  db.prepare("DELETE FROM agent_runs WHERE run_id = 'health-run'").run();

  assert.equal((await call('/api/dashboard?req_id=REQ-9999')).status, 404);
});

test('history title suggestions: contains-match, any level, A-Z, wildcards escaped', async () => {
  const { db } = await import('./db.js');
  const ins = db.prepare("INSERT INTO requisitions (title, skill_desc, role_family, level, target_close_days, is_history) VALUES (?, 'x', ?, ?, 30, 1)");
  ins.run('Senior Java Engineer', 'Engineering', 'Senior (L4–L5)');
  ins.run('Java Architect', 'Engineering', 'Staff / Principal (L6–L8)');
  ins.run('Java Architect', 'Engineering', 'Staff / Principal (L6–L8)');
  ins.run('Marketing 100% Lead', 'Non-Engineering', 'Manager (EM)');
  const get = async (q) => (await call(`/api/history/requisitions/titles?q=${encodeURIComponent(q)}`)).json();
  const java = await get('java');
  assert.deepEqual(java.map((t) => t.title), ['Java Architect', 'Senior Java Engineer']);
  assert.equal(java[0].requisitions, 2);
  assert.equal(java[0].role_family, 'Engineering');
  assert.equal((await get('')).length, 0);
  assert.equal((await get('%')).length, 1); // matches the literal % only
});

test('agent settings: trace mode defaults to full, can be set to compact, rejects anything else', async () => {
  assert.equal((await (await call('/api/agent-config')).json()).settings.trace_mode, 'full');
  assert.equal((await call('/api/agent-config/settings', 'PUT', { trace_mode: 'tiny' })).status, 400);
  assert.equal((await call('/api/agent-config/settings', 'PUT', {})).status, 400);
  assert.equal((await (await call('/api/agent-config/settings', 'PUT', { trace_mode: 'compact' })).json()).trace_mode, 'compact');
  assert.equal((await (await call('/api/agent-config')).json()).settings.trace_mode, 'compact');
  await call('/api/agent-config/settings', 'PUT', { trace_mode: 'full' });
});

test('KAN-34: every built agent has a versioned prompt; the base follows prompt.md even if it was created empty', async () => {
  const { db } = await import('./db.js');
  for (const agent of ['rejection_pattern', 'offer_insights', 'pipeline_health']) {
    const list = await (await call(`/api/agent-config/${agent}/prompts`)).json();
    assert.equal(list.length, 1);
    assert.ok(list[0].is_base && list[0].is_default && list[0].prompt.length > 500, agent);
  }
  // a base created back when the agent was a placeholder is empty; listing it again refreshes it from prompt.md
  db.prepare("UPDATE agent_prompts SET prompt = '' WHERE agent = 'offer_insights' AND is_base = 1").run();
  const [base] = await (await call('/api/agent-config/offer_insights/prompts')).json();
  assert.match(base.prompt, /Offer Insights agent/);
  // copies are versions of their own and are not overwritten
  const copy = await (await call('/api/agent-config/offer_insights/prompts', 'POST', { name: 'Brief', copy_from: base.id })).json();
  await call(`/api/agent-config/offer_insights/prompts/${copy.id}`, 'PUT', { prompt: 'Be brief.', is_default: true });
  const after = await (await call('/api/agent-config/offer_insights/prompts')).json();
  assert.deepEqual(after.map((p) => [p.name, p.is_default]), [['Base prompt', false], ['Brief', true]]);
  assert.equal(after[1].prompt, 'Be brief.');
  await call(`/api/agent-config/offer_insights/prompts/${copy.id}`, 'DELETE');
});

test('KAN-35: the orchestrator is configured like an agent, and run-level analysis consolidates insights with the judge verdicts', async () => {
  const { db } = await import('./db.js');
  // Agent Configuration: an Orchestrator line with a validation (judge) LLM and versioned prompts
  const cfg = await (await call('/api/agent-config')).json();
  const orch = cfg.agents.find((a) => a.agent === 'orchestrator');
  assert.equal(orch.kind, 'orchestrator');
  assert.equal(cfg.agents.find((a) => a.agent === 'sourcing').kind, 'agent');
  const model = cfg.models[0];
  const saved = await (await call('/api/agent-config/orchestrator', 'PUT', { execution_model_id: model.id, validation_model_id: model.id })).json();
  assert.deepEqual([saved.execution_model_id, saved.validation_model_id], [null, model.id]); // only the validation LLM applies
  const prompts = await (await call('/api/agent-config/orchestrator/prompts')).json();
  assert.ok(prompts[0].is_base && prompts[0].is_default && /Orchestrator judge/.test(prompts[0].prompt));

  // a run with two agents' insights, one judged
  assert.equal((await call('/api/dashboard/runs/latest')).status, 404); // no runs yet
  db.prepare("INSERT INTO agent_runs (run_id, started_at, finished_at, status, tiers, requisition_count) VALUES ('run-A', '2026-12-05T01:00:00Z', '2026-12-05T01:01:00Z', 'completed', '{}', 1)").run();
  const ins = db.prepare("INSERT INTO agent_insights (run_id, agent, recommendation, evidence, confidence, cost_of_insight, alternative, extensions) VALUES ('run-A', ?, ?, '[]', ?, ?, '{}', ?)");
  const a = ins.run('sourcing', 'Fix the JD.', 0.8, JSON.stringify({ usd_estimate: 0.01, latency_ms: 5 }), JSON.stringify({ req_id: 'REQ-0001', validation: { supported: true, issues: [], model: 'm', usd_estimate: 0.001 } })).lastInsertRowid;
  const b = ins.run('rejection_pattern', 'Source elsewhere.', 0.5, JSON.stringify({ usd_estimate: 0.02 }), JSON.stringify({ req_id: 'REQ-0001', validation: { supported: false, issues: ['x', 'y'] } })).lastInsertRowid;
  const analysis = { overall_trust: 'Medium', overall_summary: 'One insight is weak.', cross_agent_issues: ['The agents disagree about channels.'], top_actions: ['Fix the JD.'],
    insights: [{ insight_id: Number(a), actionable: true, actionable_reason: 'Names the JD.', grounded: true, grounded_reason: 'ok', unsupported_claims: [] },
      { insight_id: Number(b), actionable: false, actionable_reason: 'Vague.', grounded: false, grounded_reason: 'No evidence.', unsupported_claims: ['60% delayed'] }],
    unjudged_insight_ids: [], agents: [{ agent: 'sourcing', summary: 'Reliable.', concerns: [] }],
    rates: { overall: { judged: 2, actionable_pct: 50, grounded_pct: 50, claims_free_pct: 50, unsupported_claims: 1, fully_sound_pct: 50 }, by_agent: { sourcing: { judged: 1, actionable_pct: 100, grounded_pct: 100, claims_free_pct: 100, unsupported_claims: 0, fully_sound_pct: 100 }, rejection_pattern: { judged: 1, actionable_pct: 0, grounded_pct: 0, claims_free_pct: 0, unsupported_claims: 1, fully_sound_pct: 0 } } },
    cost: { usd_estimate: 0.005 } };
  db.prepare("INSERT INTO run_analysis (run_id, status, model, analysis) VALUES ('run-A', 'complete', 'judge-1', ?)").run(JSON.stringify(analysis));

  const v = await (await call('/api/dashboard/runs/latest')).json();
  assert.equal(v.run.run_id, 'run-A');
  assert.deepEqual([v.judgment.trust.level, v.judgment.status, v.judgment.model], ['Medium', 'complete', 'judge-1']);
  assert.deepEqual([v.totals.insights, v.totals.agents, v.totals.requisitions], [2, 2, 1]);
  assert.equal(v.totals.rates.fully_sound_pct, 50);
  assert.equal(v.totals.own_check_supported_pct, 50); // the agents' own validators: one of two
  assert.equal(v.totals.cost_usd, 0.036); // 0.01 + 0.001 + 0.02 + 0.005
  const weak = v.insights.find((i) => i.agent === 'rejection_pattern');
  assert.deepEqual([weak.judgment.actionable, weak.judgment.grounded, weak.judgment.unsupported_claims], [false, false, ['60% delayed']]);
  assert.equal(weak.agent_check.supported, false);
  assert.equal(v.agents.find((x) => x.agent === 'sourcing').rates.actionable_pct, 100);
  assert.deepEqual(v.cross_agent_issues, ['The agents disagree about channels.']);
  assert.equal(v.trend.length, 1);
  assert.equal((await (await call('/api/dashboard/runs')).json())[0].trust, 'Medium');

  // a run made before judgment existed still shows the agents' own checks
  db.prepare("INSERT INTO agent_runs (run_id, started_at, status, tiers) VALUES ('run-old', '2026-12-01T00:00:00Z', 'completed', '{}')").run();
  const old = await (await call('/api/dashboard/runs/run-old')).json();
  assert.equal(old.judgment.trust.level, 'Not judged');
  assert.ok(old.gaps.some((g) => /before run-level judgment/.test(g)));
  assert.equal((await call('/api/dashboard/runs/nope')).status, 404);
});

test('reject reason codes: table, API, stage filtering, coding of notes, and a code chosen when rejecting', async () => {
  const { db } = await import('./db.js');
  const all = await (await call('/api/reject-reasons')).json();
  assert.equal(all.reasons.length, 22);
  assert.ok(all.groups.includes('Offer'));
  const codes = (r) => r.reasons.map((x) => x.code);
  assert.deepEqual(codes(await (await call('/api/reject-reasons?stage=Offer%20Extended')).json()).filter((c) => !c.startsWith('OFR-')), ['OTH-OTHER']);
  assert.ok(codes(await (await call('/api/reject-reasons?stage=Leadership%20%2F%20Soft%20skills')).json()).includes('SOFT-COLLAB'));
  assert.ok(!codes(await (await call('/api/reject-reasons?stage=Core%20Skill%20Interview%20%5BL1%5D')).json()).includes('OFR-COMP'));

  // management: add, edit, switch off; bad input is rejected
  assert.equal((await call('/api/reject-reasons', 'POST', { code: 'bad', label: 'x', group: 'Technical' })).status, 400);
  assert.equal((await call('/api/reject-reasons', 'POST', { code: 'TECH-DEPTH', label: 'dup', group: 'Technical' })).status, 400);
  assert.equal((await call('/api/reject-reasons', 'POST', { code: 'CAND-WITHDREW', label: 'Candidate withdrew', group: 'Nope' })).status, 400);
  assert.equal((await call('/api/reject-reasons', 'POST', { code: 'CAND-WITHDREW', label: 'Candidate withdrew', group: 'Other', pattern: '(' })).status, 400);
  const made = await call('/api/reject-reasons', 'POST', { code: 'cand-withdrew', label: 'Candidate withdrew', group: 'Other', pattern: 'withdrew|withdrawn' });
  assert.equal(made.status, 201);
  assert.equal((await made.json()).code, 'CAND-WITHDREW');
  assert.equal((await (await call('/api/reject-reasons/CAND-WITHDREW', 'PUT', { label: 'Candidate withdrew from the process' })).json()).label, 'Candidate withdrew from the process');
  assert.equal((await call('/api/reject-reasons/NOPE', 'PUT', { label: 'x' })).status, 404);

  // rejecting records the chosen code; without one the note is coded by the patterns; an inactive or unknown code is refused
  await call('/api/sla-targets', 'PUT', { steps: [{ name: 'Screen', sla_days: 3, substeps: [{ name: 'Phone', sla_days: 1 }] }, { name: 'Onsite', sla_days: 7 }] });
  const r = await (await call('/api/requisitions', 'POST', valid)).json();
  const mk = async () => (await call('/api/candidates', 'POST', { req_id: r.req_id, source_channel: 'Dice', name: 'Rea Son', skill_desc: 'x' })).json();
  const c1 = await mk();
  const id1 = c1.candidate_id;
  assert.equal((await call(`/api/candidates/${id1}/reject`, 'POST', { feedback: 'weak', reason_cd: 'NOPE-CODE' })).status, 400);
  const done = await (await call(`/api/candidates/${id1}/reject`, 'POST', { feedback: 'Weak system design again', reason_cd: 'TECH-CODE' })).json();
  assert.deepEqual([done.rejection.reason_cd, done.rejection.reason_label], ['TECH-CODE', 'Poor code quality or limited core concepts in the coding exercise']);
  const c2 = await mk();
  const id2 = c2.candidate_id;
  const auto = await (await call(`/api/candidates/${id2}/reject`, 'POST', { feedback: 'Candidate struggled with system design questions' })).json();
  assert.equal(auto.rejection.reason_cd, 'TECH-DESIGN');
  await call('/api/reject-reasons/CAND-WITHDREW', 'PUT', { is_active: false });
  const c3 = await mk();
  const id3 = c3.candidate_id;
  assert.equal((await call(`/api/candidates/${id3}/reject`, 'POST', { feedback: 'x', reason_cd: 'CAND-WITHDREW' })).status, 400);
});

test('reject reason screen support: usage counts, uncoded count, recode and reordering', async () => {
  const { db } = await import('./db.js');
  const list = async () => (await call('/api/reject-reasons?all=1')).json();
  await call('/api/reject-reasons/recode', 'POST'); // earlier tests insert rejections without a code; start from a coded state
  const before = await list();
  assert.ok(before.reasons.every((r) => Number.isInteger(r.uses) && r.uses >= 0)); // generated history in earlier tests is random, so no code is assumed unused
  const uncodedBefore = before.uncoded;
  // a rejection whose note matches nothing is uncoded until a pattern for it exists
  const rq = await (await call('/api/requisitions', 'POST', valid)).json();
  const cid = db.prepare("INSERT INTO candidates (req_id, source_channel, name, skill_desc) VALUES (?, 'Dice', 'Zed', 'x')").run(Number(rq.req_id.slice(4))).lastInsertRowid;
  db.prepare("INSERT INTO rejections (candidate_id, stage, reason_code) VALUES (?, 'Screen', 'Candidate ghosted us after the call')").run(cid);
  assert.equal((await list()).uncoded, uncodedBefore + 1);
  assert.equal((await (await call('/api/reject-reasons/recode', 'POST')).json()).coded, 0);
  await call('/api/reject-reasons', 'POST', { code: 'CAND-GHOST', label: 'Candidate stopped responding', group: 'Other', pattern: 'ghost' });
  const re = await (await call('/api/reject-reasons/recode', 'POST')).json();
  assert.deepEqual([re.coded, re.uncoded], [1, uncodedBefore]);
  assert.equal((await list()).reasons.find((r) => r.code === 'CAND-GHOST').uses, 1);

  // order is the matching order: move a code up and down; the ends stay put; a bad direction is refused
  const order = async () => (await list()).reasons.map((r) => r.code);
  const o1 = await order();
  const moved = await (await call('/api/reject-reasons/OFR-COMP/move', 'POST', { direction: 'up' })).json();
  const o2 = moved.reasons.map((r) => r.code);
  assert.deepEqual([o2[o1.indexOf('OFR-COMP') - 1], o2[o1.indexOf('OFR-COMP')]], ['OFR-COMP', o1[o1.indexOf('OFR-COMP') - 1]]);
  await call('/api/reject-reasons/OFR-COMP/move', 'POST', { direction: 'down' });
  assert.deepEqual(await order(), o1);
  await call(`/api/reject-reasons/${o1[0]}/move`, 'POST', { direction: 'up' });
  assert.deepEqual(await order(), o1);
  assert.equal((await call('/api/reject-reasons/OFR-COMP/move', 'POST', { direction: 'sideways' })).status, 400);
  assert.equal((await call('/api/reject-reasons/NOPE/move', 'POST', { direction: 'up' })).status, 404);
});

test('Run Analysis: every run is listed; a run can be named with notes and deleted with everything it produced', async () => {
  const { db } = await import('./db.js');
  const ins = db.prepare("INSERT INTO agent_runs (run_id, started_at, status, tiers) VALUES (?, ?, ?, '{}')");
  for (let i = 1; i <= 8; i++) ins.run(`pick-${i}`, `2027-01-0${i}T00:00:00Z`, 'completed');
  ins.run('still-going', '2027-02-01T00:00:00Z', 'running');
  const latest = await (await call('/api/dashboard/runs/pick-8')).json();
  const ids = latest.runs.map((r) => r.run_id);
  assert.ok(ids.length >= 9 && ['pick-1', 'pick-8', 'still-going'].every((x) => ids.includes(x))); // all of them, not only the latest few
  assert.equal(ids[0], 'still-going'); // newest first

  // name and notes
  const named = await (await call('/api/dashboard/runs/pick-3', 'PATCH', { name: '  After JD fix  ', notes: 'Rewrote the JD for REQ-0007 before this run.' })).json();
  assert.deepEqual([named.name, named.notes], ['After JD fix', 'Rewrote the JD for REQ-0007 before this run.']);
  const again = await (await call('/api/dashboard/runs/pick-3')).json();
  assert.deepEqual([again.run.name, again.run.notes], ['After JD fix', 'Rewrote the JD for REQ-0007 before this run.']);
  assert.equal(again.runs.find((r) => r.run_id === 'pick-3').name, 'After JD fix');
  assert.equal((await (await call('/api/dashboard/runs/pick-3', 'PATCH', { name: '' })).json()).name, null); // empty clears the name only
  assert.equal((await (await call('/api/dashboard/runs/pick-3')).json()).run.notes, 'Rewrote the JD for REQ-0007 before this run.');
  assert.equal((await call('/api/dashboard/runs/pick-3', 'PATCH', { name: 'x'.repeat(81) })).status, 400);
  assert.equal((await call('/api/dashboard/runs/pick-3', 'PATCH', {})).status, 400);
  assert.equal((await call('/api/dashboard/runs/nope', 'PATCH', { name: 'x' })).status, 404);

  // delete: the run, its insights, judgment and snapshots go; a running run is refused; unknown is 404
  db.prepare("INSERT INTO agent_insights (run_id, agent, recommendation, evidence, confidence, cost_of_insight, alternative, extensions) VALUES ('pick-4', 'sourcing', 'r', '[]', 0.5, '{}', '{}', '{}')").run();
  db.prepare("INSERT INTO run_analysis (run_id, status) VALUES ('pick-4', 'skipped')").run();
  db.prepare("INSERT INTO dashboard_snapshots (req_id, run_id, stage, candidates) VALUES (1, 'pick-4', 'S', 1)").run();
  assert.equal((await call('/api/dashboard/runs/still-going', 'DELETE')).status, 400);
  assert.equal((await call('/api/dashboard/runs/pick-4', 'DELETE')).status, 204);
  const count = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE run_id = 'pick-4'`).get().n;
  assert.deepEqual(['agent_runs', 'agent_insights', 'run_analysis', 'dashboard_snapshots'].map(count), [0, 0, 0, 0]);
  assert.equal((await call('/api/dashboard/runs/pick-4')).status, 404);
  assert.equal((await call('/api/dashboard/runs/pick-4', 'DELETE')).status, 404);
  assert.ok(!(await (await call('/api/dashboard/runs')).json()).some((r) => r.run_id === 'pick-4'));
});

test('KAN-36: run summary lists every run newest first with LLMs, cost, status, name and notes', async () => {
  const { db } = await import('./db.js');
  const tiers = JSON.stringify({ sourcing: { execution: 'gpt-6-luna', validation: 'claude-haiku-5-5', source: 'config' }, rejection_pattern: { execution: 'gpt-6.1-terra', validation: null, source: 'tier' },
    orchestrator: { execution: null, validation: 'claude-sonnet-5-5', source: 'tier' } });
  db.prepare("INSERT INTO agent_runs (run_id, started_at, finished_at, status, tiers, requisition_count, name, notes) VALUES ('sum-new', '2028-01-02T10:00:00Z', '2028-01-02T10:01:00Z', 'partial', ?, 2, 'After JD fix', 'Rewrote the JD.')").run(tiers);
  db.prepare("INSERT INTO agent_runs (run_id, started_at, status, tiers) VALUES ('sum-old', '2028-01-01T10:00:00Z', 'completed', '{}')").run();
  const ins = db.prepare("INSERT INTO agent_insights (run_id, agent, recommendation, evidence, confidence, cost_of_insight, alternative, extensions) VALUES ('sum-new', ?, 'r', '[]', 0.5, ?, '{}', ?)");
  ins.run('sourcing', JSON.stringify({ usd_estimate: 0.01 }), JSON.stringify({ validation: { supported: true, issues: [], usd_estimate: 0.002 } }));
  ins.run('rejection_pattern', JSON.stringify({ usd_estimate: 0.02 }), JSON.stringify({ validation: { supported: false, issues: ['x'] } }));
  ins.run('offer_insights', JSON.stringify({ usd_estimate: 0 }), JSON.stringify({ validation: { error: 'check could not run' } })); // a check that did not run is not counted
  db.prepare("INSERT INTO run_analysis (run_id, status, analysis) VALUES ('sum-new', 'complete', ?)").run(JSON.stringify({ cost: { usd_estimate: 0.005 }, rates: { overall: { judged: 3, actionable_pct: 66.7, grounded_pct: 33.3 } } }));

  const rows = await (await call('/api/dashboard/runs/summary')).json();
  const ids = rows.map((r) => r.run_id);
  assert.ok(ids.indexOf('sum-new') < ids.indexOf('sum-old')); // newest first
  const n = rows.find((r) => r.run_id === 'sum-new');
  assert.deepEqual([n.name, n.notes, n.status, n.status_label, n.requisitions, n.insights], ['After JD fix', 'Rewrote the JD.', 'partial', 'Partial', 2, 3]);
  assert.deepEqual([n.actionable_pct, n.grounded_pct, n.judged, n.agent_checks_pct, n.agent_checks_n], [66.7, 33.3, 3, 50, 2]); // own checks: 1 of the 2 that ran
  assert.equal(n.cost_usd, 0.037); // 0.01 + 0.002 + 0.02 + 0.005 (judge)
  assert.deepEqual(n.llms, [
    { agent: 'rejection_pattern', kind: 'agent', execution: 'gpt-6.1-terra', validation: null },
    { agent: 'sourcing', kind: 'agent', execution: 'gpt-6-luna', validation: 'claude-haiku-5-5' },
    { agent: 'orchestrator', kind: 'judge', execution: null, validation: 'claude-sonnet-5-5' }]); // agents A-Z, the judge last
  const o = rows.find((r) => r.run_id === 'sum-old');
  assert.deepEqual([o.llms, o.cost_usd, o.status_label, o.actionable_pct, o.grounded_pct, o.agent_checks_pct], [[], null, 'Complete', null, null, null]); // an old run: no LLM record, nothing priced
});

test('KAN-38: US holidays (with observed dates)', async () => {
  const names = (year) => Object.fromEntries((interviewersHolidays(year)).map((h) => [h.date, h.name]));
  const y2026 = names(2026);
  assert.equal(Object.keys(y2026).length, 11);
  assert.deepEqual([y2026['2026-01-01'], y2026['2026-01-19'], y2026['2026-02-16'], y2026['2026-05-25']], ["New Year's Day", 'Martin Luther King Jr. Day', "Presidents' Day", 'Memorial Day']);
  assert.deepEqual([y2026['2026-06-19'], y2026['2026-09-07'], y2026['2026-10-12'], y2026['2026-11-26'], y2026['2026-12-25']], ['Juneteenth', 'Labor Day', 'Columbus Day', 'Thanksgiving Day', 'Christmas Day']);
  assert.equal(y2026['2026-07-03'], 'Independence Day (observed)'); // July 4, 2026 is a Saturday
  assert.equal(y2026['2026-11-11'], 'Veterans Day');
  assert.equal(names(2027)['2027-12-24'], 'Christmas Day (observed)'); // Dec 25, 2027 is a Saturday
  assert.equal(names(2027)['2027-12-31'], "New Year's Day (observed)"); // Jan 1, 2028 is a Saturday
  const api = await (await call('/api/us-holidays?year=2026')).json();
  assert.equal(api.holidays.length, 11);
});

test('KAN-38: interviewers CRUD, search and type filter', async () => {
  assert.equal((await call('/api/interviewers', 'POST', { name: '', interview_type: 'Nope' })).status, 400);
  const made = await call('/api/interviewers', 'POST', { name: '  Dana Whitfield ', interview_type: 'Engineering' });
  assert.equal(made.status, 201);
  const dana = await made.json();
  assert.match(dana.interviewer_id, /^INT-\d{4}$/);
  assert.equal(dana.name, 'Dana Whitfield');
  const sam = await (await call('/api/interviewers', 'POST', { name: 'Sam Ortiz', interview_type: 'Non-Engineering' })).json();
  assert.notEqual(dana.interviewer_id, sam.interviewer_id); // ids are generated

  const ids = async (qs) => (await (await call(`/api/interviewers${qs}`)).json()).map((i) => i.interviewer_id);
  assert.deepEqual((await ids('?type=Non-Engineering')).includes(sam.interviewer_id) && !(await ids('?type=Non-Engineering')).includes(dana.interviewer_id), true);
  assert.ok((await ids('?q=whitf')).includes(dana.interviewer_id));        // by name
  assert.deepEqual(await ids(`?q=${sam.interviewer_id}`), [sam.interviewer_id]); // by id
  assert.equal((await (await call(`/api/interviewers/${dana.interviewer_id}`, 'PUT', { interview_type: 'Non-Engineering' })).json()).interview_type, 'Non-Engineering');
  assert.equal((await call(`/api/interviewers/${dana.interviewer_id}`, 'PUT', { name: '' })).status, 400);
  assert.equal((await call('/api/interviewers/INT-9999')).status, 404);
  assert.equal((await call(`/api/interviewers/${sam.interviewer_id}`, 'DELETE')).status, 204);
  assert.equal((await call(`/api/interviewers/${sam.interviewer_id}`, 'DELETE')).status, 404);
});

test('KAN-38: unavailability windows and the weekend / holiday rules', async () => {
  const lee = await (await call('/api/interviewers', 'POST', { name: 'Lee Park', interview_type: 'Engineering' })).json();
  const base = `/api/interviewers/${lee.interviewer_id}/availability`;
  // validation
  assert.equal((await call(base, 'POST', { unavailable_from: 'soon', unavailable_to: '2026-12-22T17:00' })).status, 400);
  assert.equal((await call(base, 'POST', { unavailable_from: '2026-12-22T17:00', unavailable_to: '2026-12-22T09:00' })).status, 400); // ends before it starts
  assert.equal((await call(base, 'POST', { unavailable_from: '2026-02-30T09:00', unavailable_to: '2026-03-01T09:00' })).status, 400); // not a real date
  assert.equal((await call('/api/interviewers/INT-9999/availability', 'POST', { unavailable_from: '2026-12-22T09:00', unavailable_to: '2026-12-22T17:00' })).status, 404);

  const w1 = await (await call(base, 'POST', { unavailable_from: '2026-12-22T09:00', unavailable_to: '2026-12-23T17:00' })).json(); // Tue 9:00 - Wed 17:00
  assert.deepEqual([w1.unavailable_from, w1.unavailable_to], ['2026-12-22T09:00', '2026-12-23T17:00']);
  assert.equal((await call(base, 'POST', { unavailable_from: '2026-12-23T12:00', unavailable_to: '2026-12-24T12:00' })).status, 400); // overlaps
  await call(base, 'POST', { unavailable_from: '2026-12-28T00:00', unavailable_to: '2026-12-31T00:00' }); // Mon - Wed, whole days
  await call(base, 'POST', { unavailable_from: '2027-01-04T08:00', unavailable_to: '2027-01-04T17:00' }); // Mon 8:00 AM - 5:00 PM: the whole working day
  await call(base, 'POST', { unavailable_from: '2027-01-05T08:00', unavailable_to: '2027-01-05T16:30' }); // Tue 8:00 AM - 4:30 PM: not quite

  const cal = await (await call(`/api/interviewers/${lee.interviewer_id}/calendar?from=2026-12-19&days=14`)).json();
  const at = (d) => cal.find((x) => x.date === d);
  assert.equal(cal.length, 14);
  assert.equal(at('2026-12-19').status, 'weekend');                      // Saturday
  assert.equal(at('2026-12-20').status, 'weekend');                      // Sunday
  assert.equal(at('2026-12-21').status, 'available');                    // Monday
  assert.equal(at('2026-12-22').status, 'partly');                       // from 9:00
  assert.equal(at('2026-12-23').status, 'unavailable');                  // until 17:00 covers the whole 8-5 working day
  assert.equal(at('2026-12-22').windows.length, 1);
  assert.equal(at('2026-12-24').status, 'available');
  assert.deepEqual([at('2026-12-25').status, at('2026-12-25').holiday], ['holiday', 'Christmas Day']);
  assert.equal(at('2026-12-28').status, 'unavailable');                  // covered all day
  assert.equal(at('2026-12-30').status, 'unavailable');
  assert.equal(at('2026-12-31').status, 'available');                    // the window ends at 00:00
  const jan = await (await call(`/api/interviewers/${lee.interviewer_id}/calendar?from=2027-01-04&days=2`)).json();
  assert.deepEqual(jan.map((d) => d.status), ['unavailable', 'partly']);  // 8:00-17:00 is a full working day; 8:00-16:30 is not

  // an interviewer's availability at a moment: weekends, holidays and windows all say no
  const { isAvailable } = await import('./interviewers.js');
  assert.equal(isAvailable(lee.interviewer_id, '2026-12-21T10:00'), true);
  assert.equal(isAvailable(lee.interviewer_id, '2026-12-22T08:59'), true);
  assert.equal(isAvailable(lee.interviewer_id, '2026-12-22T09:00'), false);
  assert.equal(isAvailable(lee.interviewer_id, '2026-12-26T10:00'), false); // Saturday
  assert.equal(isAvailable(lee.interviewer_id, '2026-12-25T10:00'), false); // Christmas

  // edit and delete a window; deleting the interviewer removes its windows
  const upd = await (await call(`${base}/${w1.id}`, 'PUT', { unavailable_to: '2026-12-22T17:00' })).json();
  assert.equal(upd.unavailable_to, '2026-12-22T17:00');
  assert.equal((await call(`${base}/${w1.id}`, 'PUT', { unavailable_to: '2026-12-22T08:00' })).status, 400);
  assert.equal((await call(`${base}/${w1.id}`, 'DELETE')).status, 204);
  assert.equal((await call(`${base}/${w1.id}`, 'DELETE')).status, 404);
  assert.equal((await (await call(base)).json()).length, 3); // the Dec 28-30 window and the two January ones
  assert.equal((await call(`/api/interviewers/${lee.interviewer_id}`, 'DELETE')).status, 204);
  const { db } = await import('./db.js');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM interviewer_unavailability WHERE interviewer_id = ?').get(Number(lee.interviewer_id.slice(4))).n, 0);
  assert.equal((await call(base)).status, 404);
});

test('KAN-39: generate a list of interviewers with a count and an Engineering share', async () => {
  const cfg = await (await call('/api/interviewers/generate')).json();
  assert.deepEqual(cfg.defaults, { count: 50, engineering_pct: 30 });
  assert.equal(cfg.max_count, 500);
  const before = (await (await call('/api/interviewers')).json()).length;

  // defaults: 50 interviewers, 30% Engineering = 15 / 35
  const res = await call('/api/interviewers/generate', 'POST', {});
  assert.equal(res.status, 201);
  const g = await res.json();
  assert.deepEqual([g.created, g.engineering, g.non_engineering], [50, 15, 35]);
  assert.equal(g.interviewers.filter((i) => i.interview_type === 'Engineering').length, 15);
  assert.ok(g.interviewers.every((i) => /^INT-\d{4}$/.test(i.interviewer_id) && i.name.includes(' ')));
  assert.equal(new Set(g.interviewers.map((i) => i.name.toLowerCase())).size, 50); // no two the same
  assert.equal((await (await call('/api/interviewers')).json()).length, before + 50);

  // chosen values; the share rounds to whole interviewers; names stay unique against the ones already there
  const g2 = await (await call('/api/interviewers/generate', 'POST', { count: 7, engineering_pct: 50 })).json();
  assert.deepEqual([g2.created, g2.engineering, g2.non_engineering], [7, 4, 3]);
  const all = (await (await call('/api/interviewers')).json()).map((i) => i.name.toLowerCase());
  assert.equal(new Set(all).size, all.length);
  assert.equal((await (await call('/api/interviewers/generate', 'POST', { count: 3, engineering_pct: 0 })).json()).engineering, 0);
  assert.equal((await (await call('/api/interviewers/generate', 'POST', { count: 3, engineering_pct: 100 })).json()).non_engineering, 0);

  // bad input is refused and nothing is created
  const n = (await (await call('/api/interviewers')).json()).length;
  for (const bad of [{ count: 0 }, { count: 501 }, { count: 2.5 }, { engineering_pct: -1 }, { engineering_pct: 101 }, { count: '50' }]) assert.equal((await call('/api/interviewers/generate', 'POST', bad)).status, 400);
  assert.equal((await (await call('/api/interviewers')).json()).length, n);
});

test('KAN-40: generate availability for all interviewers from PTO days and per-type availability', async () => {
  const { db } = await import('./db.js');
  const cfg = await (await call('/api/interviewers/generate-availability')).json();
  assert.deepEqual(cfg.defaults, { pto_days: 1, engineering_availability_pct: 30, non_engineering_availability_pct: 50, blocked_weekday: null, replace: true });
  assert.equal(cfg.period_days, 28);

  // a clean slate: only the interviewers made here
  db.exec('DELETE FROM interviewer_unavailability; DELETE FROM interviewers;');
  assert.equal((await call('/api/interviewers/generate-availability', 'POST', {})).status, 400); // nobody to generate for
  await call('/api/interviewers/generate', 'POST', { count: 10, engineering_pct: 50 }); // 5 Engineering, 5 Non-Engineering
  const from = '2027-03-01'; // a Monday; the four weeks to Mar 28 have no US holidays: 20 working days
  const windows = () => db.prepare('SELECT w.*, i.interview_type FROM interviewer_unavailability w JOIN interviewers i ON i.id = w.interviewer_id').all();

  // 1 PTO day each, no forced constraint (the defaults are 30% / 50%, so say 100%)
  const a = await (await call('/api/interviewers/generate-availability', 'POST', { from, engineering_availability_pct: 100, non_engineering_availability_pct: 100 })).json();
  assert.deepEqual([a.period.from, a.period.to, a.period.working_days, a.interviewers], ['2027-03-01', '2027-03-28', 20, 10]);
  assert.equal(a.pto_days_assigned, 10);
  assert.equal(a.forced_days_assigned, 0);
  const w1 = windows();
  assert.equal(w1.length, 10);
  const perPerson = new Map();
  for (const w of w1) perPerson.set(w.interviewer_id, (perPerson.get(w.interviewer_id) ?? 0) + 1);
  assert.equal(perPerson.size, 10);
  for (const w of w1) {
    assert.ok(w.unavailable_from.endsWith('T00:00') && w.unavailable_to.endsWith('T00:00'));               // all-day
    assert.ok(w.unavailable_from >= '2027-03-01T00:00' && w.unavailable_to <= '2027-03-29T00:00');          // within the four weeks
    assert.ok(![0, 6].includes(new Date(`${w.unavailable_from.slice(0, 10)}T00:00:00Z`).getUTCDay()));      // never a weekend
  }

  // more PTO, and Engineering forced to 60% available: exactly 2 of 5 Engineering are away on every working day
  const b = await (await call('/api/interviewers/generate-availability', 'POST', { from, pto_days: 0, engineering_availability_pct: 60, non_engineering_availability_pct: 100 })).json();
  assert.deepEqual([b.windows_replaced, b.pto_days_assigned, b.forced_days_assigned], [10, 0, 40]); // replaced the earlier run; 20 days x 2
  assert.equal(b.by_type.Engineering.average_availability_pct, 60);
  assert.equal(b.by_type['Non-Engineering'].average_availability_pct, 100);
  assert.ok(windows().every((w) => w.interview_type === 'Engineering'));
  const calendarDay = async (id, day) => (await (await call(`/api/interviewers/INT-${String(id).padStart(4, '0')}/calendar?from=${day}&days=1`)).json())[0].status;
  const engineers = db.prepare("SELECT id FROM interviewers WHERE interview_type = 'Engineering'").all();
  for (const day of ['2027-03-01', '2027-03-10', '2027-03-26']) {
    const away = (await Promise.all(engineers.map((e) => calendarDay(e.id, day)))).filter((s) => s === 'unavailable').length;
    assert.equal(away, 2);
  }

  // PTO and the constraint together: PTO days count towards the day's unavailable people, so the constraint still holds
  const c = await (await call('/api/interviewers/generate-availability', 'POST', { from, pto_days: 2, engineering_availability_pct: 40, non_engineering_availability_pct: 80 })).json();
  assert.equal(c.by_type.Engineering.average_availability_pct >= 0 && c.by_type.Engineering.average_availability_pct <= 40, true); // 2 PTO days each can push it lower, never higher
  assert.equal(c.by_type['Non-Engineering'].average_availability_pct <= 80, true);

  // not replacing keeps what is there, and the days that already have an entry are not given again
  const before = windows().length;
  const d = await (await call('/api/interviewers/generate-availability', 'POST', { from, pto_days: 1, engineering_availability_pct: 100, non_engineering_availability_pct: 100, replace: false })).json();
  assert.equal(d.windows_replaced, 0);
  assert.ok(windows().length > before);

  // the defaults when nothing is chosen: 30% Engineering, 50% Non-Engineering, 1 PTO day, no blocked weekday
  const e = await (await call('/api/interviewers/generate-availability', 'POST', { from })).json();
  assert.equal(e.blocked_weekday, null);
  assert.ok(Math.abs(e.by_type.Engineering.average_availability_pct - 30) <= 2 || e.by_type.Engineering.average_availability_pct < 30); // PTO can only lower it
  assert.ok(e.by_type['Non-Engineering'].average_availability_pct <= 50);

  // one weekday per week when nobody is available: every Monday here (Mar 1, 8, 15, 22), for everyone
  const m = await (await call('/api/interviewers/generate-availability', 'POST', { from, pto_days: 0, engineering_availability_pct: 100, non_engineering_availability_pct: 100, blocked_weekday: 'Monday' })).json();
  assert.deepEqual([m.blocked_weekday, m.blocked_days, m.windows_created, m.pto_days_assigned, m.forced_days_assigned], ['Monday', 4, 40, 0, 0]); // 10 interviewers x 4 Mondays
  const everyone = db.prepare('SELECT id FROM interviewers').all();
  for (const day of ['2027-03-01', '2027-03-08', '2027-03-15', '2027-03-22']) {
    assert.ok((await Promise.all(everyone.map((x) => calendarDay(x.id, day)))).every((st) => st === 'unavailable'), `${day} nobody available`);
  }
  assert.ok((await Promise.all(everyone.map((x) => calendarDay(x.id, '2027-03-02')))).every((st) => st === 'available')); // Tuesday is untouched
  assert.equal(m.by_type.Engineering.average_availability_pct, 80); // 4 of 20 working days at 0%
  // together with PTO and a constraint, the blocked day is not used up by PTO and the other days still hit the constraint
  const mp = await (await call('/api/interviewers/generate-availability', 'POST', { from, pto_days: 1, engineering_availability_pct: 60, non_engineering_availability_pct: 100, blocked_weekday: 'Friday' })).json();
  assert.equal(mp.blocked_days, 4);
  assert.equal(mp.pto_days_assigned, 10); // each of the 10 still gets a PTO day, on a day that is not already blocked

  // validation
  for (const bad of [{ blocked_weekday: 'Saturday' }, { blocked_weekday: 'monday' }, { pto_days: -1 }, { pto_days: 21 }, { pto_days: 1.5 }, { engineering_availability_pct: 4 }, { non_engineering_availability_pct: 101 }, { replace: 'yes' }, { from: 'tomorrow' }]) {
    assert.equal((await call('/api/interviewers/generate-availability', 'POST', bad)).status, 400);
  }
  db.exec('DELETE FROM interviewer_unavailability; DELETE FROM interviewers;');
});

test('delete all interviewers removes them and every availability window', async () => {
  const { db } = await import('./db.js');
  const made = await (await call('/api/interviewers', 'POST', { name: 'Pat Doe', interview_type: 'Engineering' })).json();
  await call(`/api/interviewers/${made.interviewer_id}/availability`, 'POST', { unavailable_from: '2031-03-03T00:00', unavailable_to: '2031-03-04T00:00' });
  await call('/api/interviewers/generate', 'POST', { count: 5 });
  const n = (await (await call('/api/interviewers')).json()).length;
  assert.ok(n >= 6);
  const res = await call('/api/interviewers', 'DELETE');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).deleted, n);
  assert.deepEqual(await (await call('/api/interviewers')).json(), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM interviewer_unavailability').get().n, 0);
  assert.equal((await (await call('/api/interviewers', 'DELETE')).json()).deleted, 0); // nothing left: still fine
  assert.equal((await call(`/api/interviewers/${made.interviewer_id}`)).status, 404);
});

test('KAN-41: which interviewer type each step needs', async () => {
  const { interviewTypeFor: t } = await import('./interviews.js');
  const E = 'Engineering', N = 'Non-Engineering';
  // Engineering requisition
  assert.deepEqual(['Core Skill Interview [L1]', 'Core Skill Interview [L2]'].map((s) => t(E, s)), [E, E]);
  assert.deepEqual(['Level 1 Screening (TA)', 'Leadership / Soft skills'].map((s) => t(E, s)), [N, N]);
  // Non-Engineering requisition: from Level 1 Screening (TA) through Leadership / Soft skills
  assert.deepEqual(['Level 1 Screening (TA)', 'Core Skill Interview [L1]', 'Core Skill Interview [L2]', 'Leadership / Soft skills'].map((s) => t(N, s)), [N, N, N, N]);
  // no interviewer for the other steps, in either type
  for (const s of ['Profile Received', 'Offer Extended', 'Offer Accepted [Candidate]', 'Offer Rejected [Candidate]', 'Core L1 Rejection', undefined]) assert.deepEqual([t(E, s), t(N, s)], [null, null]);
});

test('KAN-41: moving a candidate to an interview step books an available interviewer of the right type', async () => {
  const { db } = await import('./db.js');
  db.exec('DELETE FROM interviews; DELETE FROM candidate_comments; DELETE FROM interviewer_unavailability; DELETE FROM interviewers;');
  await call('/api/sla-targets', 'PUT', { steps: [
    { name: 'Profile Received', sla_days: 1 }, { name: 'Level 1 Screening (TA)', sla_days: 2, substeps: [{ name: 'TA Screening Rejection', sla_days: 1 }] },
    { name: 'Core Skill Interview [L1]', sla_days: 3, substeps: [{ name: 'Core L1 Rejection', sla_days: 1 }] }, { name: 'Core Skill Interview [L2]', sla_days: 3 },
    { name: 'Leadership / Soft skills', sla_days: 1 }, { name: 'Offer Extended', sla_days: 3 }, { name: 'Offer Accepted [Candidate]', sla_days: 5 }] });
  const mkReq = async (role_family) => (await (await call('/api/requisitions', 'POST', { ...valid, role_family })).json());
  const mkCand = async (req) => (await (await call('/api/candidates', 'POST', { req_id: req.req_id, source_channel: 'Dice', name: 'Cand Idate', skill_desc: 'x' })).json());
  const mkInt = async (name, interview_type) => (await (await call('/api/interviewers', 'POST', { name, interview_type })).json());
  const slot = '&date=2031-03-03&from=10:00&to=11:00'; // a Monday, no holiday
  const opts = async (c, extra = slot) => (await call(`/api/candidates/${c.candidate_id}/interview-options?x=1${extra}`)).json();
  const advance = (c, body) => call(`/api/candidates/${c.candidate_id}/advance`, 'POST', { feedback: 'Good call.', ...body });

  const eng = await mkReq('Engineering');
  const c1 = await mkCand(eng); // at Profile Received; next is Level 1 Screening (TA): Non-Engineering interviewer for an Engineering requisition

  // nobody exists: the candidate cannot move; only comments are saved
  let o = await opts(c1);
  assert.deepEqual([o.required, o.interviewer_type, o.interviewers, o.interviewers_of_type], [true, 'Non-Engineering', [], 0]);
  const blocked = await advance(c1, {});
  assert.equal(blocked.status, 400);
  assert.ok((await blocked.json()).details.interviewer_id);
  assert.equal((await (await call(`/api/candidates/${c1.candidate_id}`)).json()).stage, 'Profile Received');
  const saved = await call(`/api/candidates/${c1.candidate_id}/comments`, 'POST', { feedback: 'Spoke to the candidate; strong on Go.' });
  assert.equal(saved.status, 201);
  const after = await saved.json();
  assert.deepEqual([after.stage, after.comments.length, after.comments[0].comment, after.comments[0].stage], ['Profile Received', 1, 'Spoke to the candidate; strong on Go.', 'Profile Received']);
  assert.equal((await call(`/api/candidates/${c1.candidate_id}/comments`, 'POST', { feedback: '  ' })).status, 400);

  const ne1 = await mkInt('Nia Eastman', 'Non-Engineering'), ne2 = await mkInt('Noor Evans', 'Non-Engineering'), e1 = await mkInt('Ellis Wong', 'Engineering');
  o = await opts(c1);
  assert.deepEqual(o.interviewers.map((i) => i.interviewer_id), [ne1.interviewer_id, ne2.interviewer_id]); // only Non-Engineering, never the Engineering interviewer
  assert.equal(o.interviewers_of_type, 2);

  // the slot itself: weekend, holiday and outside working hours leave nobody
  assert.match((await opts(c1, '&date=2031-03-01&from=10:00&to=11:00')).problem, /weekend/);
  assert.deepEqual((await opts(c1, '&date=2031-03-01&from=10:00&to=11:00')).interviewers, []);
  assert.match((await opts(c1, '&date=2031-12-25&from=10:00&to=11:00')).problem, /Christmas/);
  assert.match((await opts(c1, '&date=2031-03-03&from=07:30&to=08:30')).problem, /8:00 AM and 5:00 PM/);
  assert.match((await opts(c1, '&date=2031-03-03&from=11:00&to=10:00')).problem, /end after/);

  // the wrong type, a missing choice, and a bad slot are refused; nothing changes
  const body = { interview_date: '2031-03-03', interview_from: '10:00', interview_to: '11:00' };
  assert.match((await (await advance(c1, { ...body, interviewer_id: e1.interviewer_id })).json()).details.interviewer_id, /needs a Non-Engineering/);
  assert.equal((await advance(c1, { ...body, interviewer_id: ne1.interviewer_id, interview_date: '2031-03-01' })).status, 400);
  assert.equal((await call(`/api/candidates/${c1.candidate_id}`).then((r) => r.json())).stage, 'Profile Received');

  // a valid choice moves the candidate and books the interview
  const moved = await (await advance(c1, { ...body, interviewer_id: ne1.interviewer_id })).json();
  assert.equal(moved.stage, 'Level 1 Screening (TA)');
  assert.deepEqual([moved.interviews.length, moved.interviews[0].interviewer_name, moved.interviews[0].stage, moved.interviews[0].starts_at, moved.interviews[0].ends_at],
    [1, 'Nia Eastman', 'Level 1 Screening (TA)', '2031-03-03T10:00', '2031-03-03T11:00']);
  assert.equal(moved.comments.length, 1); // the comments saved earlier are still there

  // that interviewer is now booked for the slot: other candidates cannot pick them, and overlapping slots exclude them too
  const c2 = await mkCand(eng);
  assert.deepEqual((await opts(c2)).interviewers.map((i) => i.interviewer_id), [ne2.interviewer_id]);
  assert.deepEqual((await opts(c2, '&date=2031-03-03&from=10:30&to=11:30')).interviewers.map((i) => i.interviewer_id), [ne2.interviewer_id]);
  assert.equal((await opts(c2, '&date=2031-03-03&from=11:00&to=12:00')).interviewers.length, 2); // back-to-back is fine
  assert.match((await (await advance(c2, { ...body, interviewer_id: ne1.interviewer_id })).json()).details.interviewer_id, /not available/);

  // an unavailability window removes an interviewer from the list; none left means the candidate cannot move
  await call(`/api/interviewers/${ne2.interviewer_id}/availability`, 'POST', { unavailable_from: '2031-03-03T00:00', unavailable_to: '2031-03-04T00:00' });
  assert.deepEqual((await opts(c2)).interviewers, []);
  assert.equal((await advance(c2, { ...body, interviewer_id: ne2.interviewer_id })).status, 400);
  assert.equal((await call(`/api/candidates/${c2.candidate_id}`).then((r) => r.json())).stage, 'Profile Received');

  // Engineering requisition: Core Skill Interview needs an Engineering interviewer
  const c3 = await mkCand(eng);
  await advance(c3, { ...body, interview_date: '2031-03-04', interviewer_id: ne2.interviewer_id }); // to Level 1 Screening (TA)
  o = await opts(c3, '&date=2031-03-05&from=09:00&to=10:00');
  assert.deepEqual([o.interviewer_type, o.interviewers.map((i) => i.interviewer_id)], ['Engineering', [e1.interviewer_id]]);
  const atCore = await (await advance(c3, { interview_date: '2031-03-05', interview_from: '09:00', interview_to: '10:00', interviewer_id: e1.interviewer_id })).json();
  assert.equal(atCore.stage, 'Core Skill Interview [L1]');

  // Non-Engineering requisition: Non-Engineering interviewers all the way from the screening to the leadership step
  const non = await mkReq('Non-Engineering');
  const c4 = await mkCand(non);
  await advance(c4, { interview_date: '2031-03-06', interview_from: '10:00', interview_to: '11:00', interviewer_id: ne1.interviewer_id });
  o = await opts(c4, '&date=2031-03-07&from=10:00&to=11:00'); // the next step is Core Skill Interview [L1]
  assert.deepEqual([o.stage, o.required, o.interviewer_type], ['Core Skill Interview [L1]', true, 'Non-Engineering']);

  // steps with no interviewer: Offer Extended, and rejecting, never ask for one
  const c5 = await mkCand(eng);
  for (const [iv, d] of [[ne2.interviewer_id, '2031-03-10'], [e1.interviewer_id, '2031-03-11'], [e1.interviewer_id, '2031-03-12'], [ne1.interviewer_id, '2031-03-13']]) {
    const r = await advance(c5, { interview_date: d, interview_from: '13:00', interview_to: '14:00', interviewer_id: iv });
    assert.equal(r.status, 200, `moving ${d}`);
  }
  assert.equal((await (await call(`/api/candidates/${c5.candidate_id}`)).json()).stage, 'Leadership / Soft skills');
  o = await opts(c5, '');
  assert.deepEqual([o.stage, o.required, o.interviewers], ['Offer Extended', false, []]);
  assert.equal((await advance(c5, {})).status, 200); // Offer Extended: no interviewer needed
  const c6 = await mkCand(eng);
  assert.equal((await call(`/api/candidates/${c6.candidate_id}/reject`, 'POST', { feedback: 'Not a fit.', reason_cd: 'TECH-DEPTH' })).status, 200); // rejecting needs none
  assert.equal((await call('/api/candidates/CAND-9999/interview-options')).status, 404);
});
