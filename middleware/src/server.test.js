process.env.DB_PATH = ':memory:';
import test from 'node:test';
import assert from 'node:assert/strict';
const { server } = await import('./server.js');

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
  assert.deepEqual(cfg.agents.map((a) => a.agent), ['offer_insights', 'panel_load', 'pipeline_health', 'rejection_pattern', 'sourcing']);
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
  for (const agent of ['rejection_pattern', 'offer_insights']) {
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
