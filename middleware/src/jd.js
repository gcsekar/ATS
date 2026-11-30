// AI job-description generation (KAN-7).
// The LLM key is read from middleware/.env (OPENAI_API_KEY); it never reaches the browser.
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLE_FAMILIES } from './requisitions.js';

const envFile = resolve(dirname(fileURLToPath(import.meta.url)), '../.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

export const QUALITIES = ['High Quality', 'Medium Quality', 'Low Quality'];

const CONTEXT = `Role title: {{title}}
Role family: {{role_family}}
Level: {{level}}

Write only the job description text (plain text, no preamble or closing remarks).`;

export const DEFAULT_PROMPTS = {
  'High Quality': `You are an expert technical recruiter. Write a high quality job description based on the role title, role family and level below.
- Start with a short summary of the role.
- Clearly call out the required skillset. Give every skill a weightage from 1 to 10 (1 = low priority, 10 = high priority), e.g. "Distributed systems (9/10)".
- Tailor the skills to the role family. For Engineering roles, include a combination of engineering skills and personality skills appropriate to the role; for Non-Engineering roles, focus on the functional and personality skills relevant to that role.
- As the level gets higher, also outline leadership skills.

${CONTEXT}`,
  'Medium Quality': `You are a recruiter. Write a medium quality job description based on the role title, role family and level below.
- Cover the same areas as a thorough job description: role summary, skills tailored to the role family, and personality traits (plus leadership skills for higher levels).
- Do NOT give weightages or say which skills are must-have versus optional.
- Keep some inherent vagueness, while still including the necessary information.

${CONTEXT}`,
  'Low Quality': `Write a low quality, half-baked job description based on the role title, role family and level below.
- Include only a few vague, high-level details, noticeably less than a thorough job description.
- Do NOT give weightages or say which skills are must-have versus optional.

${CONTEXT}`,
};

export class JdError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const fillPrompt = (template, vars) =>
  template.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] !== undefined && vars[k] !== '' ? vars[k] : 'Not specified'));

// Sends one user prompt to the LLM and returns the trimmed text. Shared with skillset.js.
export async function callLlm(content, maxTokens = 1500) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new JdError('OPENAI_API_KEY is not set. Add it to middleware/.env and restart the middleware.', 503);

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      max_tokens: maxTokens,
      messages: [{ role: 'user', content }],
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new JdError(`LLM request failed: ${data?.error?.message || res.status}`, 502);
  const text = (data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new JdError('LLM returned an empty response', 502);
  return text;
}

export async function generate({ title, role_family, level, quality, prompt } = {}) {
  if (typeof title !== 'string' || !title.trim()) throw new JdError('title is required to generate a job description');
  if (!ROLE_FAMILIES.includes(role_family)) throw new JdError(`role_family must be one of: ${ROLE_FAMILIES.join(', ')}`);
  if (typeof level !== 'string' || !level.trim()) throw new JdError('level is required to generate a job description');
  if (!QUALITIES.includes(quality)) throw new JdError(`quality must be one of: ${QUALITIES.join(', ')}`);
  const template = typeof prompt === 'string' && prompt.trim() ? prompt : DEFAULT_PROMPTS[quality];
  if (template.length > 8000) throw new JdError('prompt is too long (max 8000 characters)');

  return callLlm(fillPrompt(template, { title: title.trim(), role_family, level }));
}
