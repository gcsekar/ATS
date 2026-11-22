import { createServer } from 'node:http';
import * as reqs from './requisitions.js';
import * as jd from './jd.js';
import * as sla from './sla.js';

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
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,OPTIONS');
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

    if (parts[0] === 'api' && parts[1] === 'sla-targets' && parts.length === 2) {
      if (req.method === 'GET') return json(res, 200, sla.get());
      if (req.method === 'PUT') return json(res, 200, sla.replace(await readBody(req)));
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
