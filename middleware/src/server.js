import { createServer } from 'node:http';
import * as reqs from './requisitions.js';
import * as jd from './jd.js';
import * as sla from './sla.js';
import * as sourcing from './sourcing.js';
import * as candidates from './candidates.js';
import * as skillset from './skillset.js';
import * as aisourcing from './aisourcing.js';
import * as history from './history.js';
import * as llm from './llm.js';
import * as prompts from './prompts.js';
import * as dashboard from './dashboard.js';

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
};

const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > 1e6) reject(new Error('Body too large')); });
  req.on('end', () => {
    if (!data) return resolve({});
    try { resolve(JSON.parse(data)); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
  });
});

export const server = createServer(async (req, res) => {
  // Same-origin via the Vite proxy in dev; CORS kept permissive for local use.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return json(res, 204);

  const { pathname } = new URL(req.url, 'http://localhost');
  const parts = pathname.split('/').filter(Boolean);

  try {
    if (parts[0] === 'api' && parts[1] === 'health') return json(res, 200, { ok: true });

    if (parts[0] === 'api' && parts[1] === 'requisitions') {
      if (parts.length === 2) {
        if (req.method === 'GET') return json(res, 200, reqs.list());
        if (req.method === 'POST') return json(res, 201, reqs.create(await readBody(req)));
      }
      if (parts.length === 3 && parts[2] === 'jd-prompts' && req.method === 'GET') {
        return json(res, 200, { qualities: jd.QUALITIES, prompts: jd.DEFAULT_PROMPTS });
      }
      if (parts.length === 3 && parts[2] === 'generate-jd' && req.method === 'POST') {
        return json(res, 200, { skill_desc: await jd.generate(await readBody(req)) });
      }
      if (parts.length === 3 && parts[2] === 'options' && req.method === 'GET') {
        return json(res, 200, { role_families: reqs.ROLE_FAMILIES, levels: reqs.LEVELS, statuses: reqs.STATUSES });
      }
      if (parts.length === 3) {
        if (req.method === 'GET') {
          const r = reqs.get(parts[2]);
          return r ? json(res, 200, r) : json(res, 404, { error: 'Requisition not found' });
        }
        if (req.method === 'PUT' || req.method === 'PATCH') {
          const r = reqs.update(parts[2], await readBody(req));
          return r ? json(res, 200, r) : json(res, 404, { error: 'Requisition not found' });
        }
      }
      return json(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'api' && parts[1] === 'history' && parts[2] === 'requisitions') {
      if (parts.length === 4 && parts[3] === 'titles' && req.method === 'GET') return json(res, 200, history.titles(new URL(req.url, 'http://localhost').searchParams.get('q') ?? ''));
      if (parts.length === 4 && parts[3] === 'config' && req.method === 'GET') return json(res, 200, history.config());
      if (parts.length === 3) {
        if (req.method === 'GET') return json(res, 200, history.list());
        if (req.method === 'POST') return json(res, 201, history.generate(await readBody(req)));
        if (req.method === 'DELETE') { history.clear(); return json(res, 204); }
      }
      return json(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'api' && parts[1] === 'llm-pricing') {
      if (parts.length === 2) {
        if (req.method === 'GET') return json(res, 200, { providers: llm.PROVIDERS, tiers: llm.TIERS, models: llm.listModels() });
        if (req.method === 'POST') return json(res, 201, llm.createModel(await readBody(req)));
      }
      if (parts.length === 3) {
        if (req.method === 'PUT') {
          const m = llm.updateModel(parts[2], await readBody(req));
          return m ? json(res, 200, m) : json(res, 404, { error: 'Model not found' });
        }
        if (req.method === 'DELETE') return llm.removeModel(parts[2]) ? json(res, 204) : json(res, 404, { error: 'Model not found' });
      }
      return json(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'api' && parts[1] === 'agent-config') {
      if (parts.length === 2 && req.method === 'GET') return json(res, 200, llm.listAgentConfig());
      if (parts[3] === 'prompts' && parts.length <= 5) {
        const agent = parts[2], nf = () => json(res, 404, { error: 'Agent or prompt not found' });
        if (parts.length === 4 && req.method === 'GET') { const l = prompts.list(agent); return l ? json(res, 200, l) : nf(); }
        if (parts.length === 4 && req.method === 'POST') { const p = prompts.create(agent, await readBody(req)); return p ? json(res, 201, p) : nf(); }
        if (parts.length === 5 && req.method === 'PUT') { const p = prompts.update(agent, parts[4], await readBody(req)); return p ? json(res, 200, p) : nf(); }
        if (parts.length === 5 && req.method === 'DELETE') return prompts.remove(agent, parts[4]) ? json(res, 204) : nf();
        return json(res, 405, { error: 'Method not allowed' });
      }
      if (parts.length === 3 && parts[2] === 'settings' && req.method === 'PUT') return json(res, 200, llm.updateAgentSettings(await readBody(req)));
      if (parts.length === 3 && req.method === 'PUT') {
        const a = llm.updateAgentConfig(parts[2], await readBody(req));
        return a ? json(res, 200, a) : json(res, 404, { error: 'Agent not found' });
      }
      return json(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'api' && parts[1] === 'sla-targets' && parts.length === 2) {
      if (req.method === 'GET') return json(res, 200, sla.get());
      if (req.method === 'PUT') return json(res, 200, sla.replace(await readBody(req)));
      return json(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'api' && parts[1] === 'sourcing-channels') {
      if (parts.length === 2) {
        if (req.method === 'GET') return json(res, 200, { channels: sourcing.list(), options: sourcing.options() });
        if (req.method === 'POST') return json(res, 201, sourcing.create(await readBody(req)));
      }
      if (parts.length === 3) {
        if (req.method === 'PUT') {
          const c = sourcing.update(parts[2], await readBody(req));
          return c ? json(res, 200, c) : json(res, 404, { error: 'Sourcing channel not found' });
        }
        if (req.method === 'DELETE') {
          return sourcing.remove(parts[2]) ? json(res, 204) : json(res, 404, { error: 'Sourcing channel not found' });
        }
      }
      return json(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'api' && parts[1] === 'dashboard') {
      const nf = () => json(res, 404, { error: 'Not found' });
      if (parts.length === 2 && req.method === 'GET') {
        const q = new URL(req.url, 'http://localhost').searchParams;
        const v = dashboard.view(q.get('req_id') ?? undefined, { windowDays: Number(q.get('window')) });
        return v ? json(res, 200, v) : json(res, 404, { error: 'Requisition not found' });
      }
      if (parts[2] === 'actions' && parts.length === 3 && req.method === 'POST') return json(res, 201, dashboard.createAction(await readBody(req)));
      if (parts[2] === 'actions' && parts.length === 4 && req.method === 'PATCH') { const a = dashboard.updateAction(parts[3], await readBody(req)); return a ? json(res, 200, a) : nf(); }
      if (parts[2] === 'review' && parts.length === 3 && req.method === 'POST') return json(res, 200, dashboard.review(await readBody(req)));
      return json(res, 405, { error: 'Method not allowed' });
    }

    if (parts[0] === 'api' && parts[1] === 'candidates' && parts.length === 3) {
      if (parts[2] === 'skillset-prompts' && req.method === 'GET') return json(res, 200, { qualities: skillset.QUALITIES, prompts: skillset.DEFAULT_PROMPTS });
      if (parts[2] === 'generate-skillset' && req.method === 'POST') return json(res, 200, { skill_desc: await skillset.generate(await readBody(req)) });
      if (parts[2] === 'source-prompt' && req.method === 'GET') return json(res, 200, { prompt: aisourcing.DEFAULT_PROMPT, max_count: aisourcing.MAX_COUNT });
      if (parts[2] === 'source' && req.method === 'POST') return json(res, 201, { candidates: await aisourcing.generate(await readBody(req)) });
      if (req.method === 'GET') {
        const c = candidates.detail(parts[2]);
        return c ? json(res, 200, c) : json(res, 404, { error: 'Candidate not found' });
      }
      return json(res, 405, { error: 'Method not allowed' });
    }
    if (parts[0] === 'api' && parts[1] === 'candidates' && parts.length === 4 && req.method === 'POST' && (parts[3] === 'advance' || parts[3] === 'reject')) {
      const c = candidates[parts[3]](parts[2], await readBody(req));
      return c ? json(res, 200, c) : json(res, 404, { error: 'Candidate not found' });
    }
    if (parts[0] === 'api' && parts[1] === 'candidates' && parts.length === 2) {
      if (req.method === 'GET') return json(res, 200, candidates.list(new URL(req.url, 'http://localhost').searchParams.get('req_id') ?? undefined));
      if (req.method === 'POST') return json(res, 201, candidates.create(await readBody(req)));
      return json(res, 405, { error: 'Method not allowed' });
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (e instanceof reqs.ValidationError) return json(res, 400, { error: e.message, details: e.errors });
    if (e instanceof jd.JdError) return json(res, e.status, { error: e.message });
    if (e.status === 400) return json(res, 400, { error: e.message });
    console.error(e);
    json(res, 500, { error: 'Internal server error' });
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT) || 3001;
  server.listen(port, () => console.log(`ATS middleware listening on http://localhost:${port}`));
}
