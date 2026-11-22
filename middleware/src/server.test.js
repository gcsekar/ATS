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
