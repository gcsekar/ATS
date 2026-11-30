// AI candidate-skillset generation (KAN-15): drafts a brief skillset that matches the
// requisition's job description to a chosen degree. Uses the same LLM setup as jd.js.
import * as reqs from './requisitions.js';
import { QUALITIES, JdError, fillPrompt, callLlm } from './jd.js';

const CONTEXT = `Role title: {{title}}
Role family: {{role_family}}
Level: {{level}}

Job description:
{{job_description}}

Write only the candidate's skillset as a brief description of 3 to 6 sentences (plain text, no preamble, no percentages, no mention of the job description or of how well it matches).`;

export const DEFAULT_PROMPTS = {
  'High Quality': `You are helping create a realistic sample candidate profile. Write the skillset of a HIGH quality candidate for the role below.
- The skillset must match 80% or more of the job description: cover nearly all of the required skills, at a depth that fits the level.
- Leave out only a small number of minor or nice-to-have skills.

${CONTEXT}`,
  'Medium Quality': `You are helping create a realistic sample candidate profile. Write the skillset of a MEDIUM quality candidate for the role below.
- The skillset must match between 50% and 80% of the job description: cover roughly two thirds of the required skills.
- Leave out several important skills, and include some related but not required skills instead.

${CONTEXT}`,
  'Low Quality': `You are helping create a realistic sample candidate profile. Write the skillset of a LOW quality candidate for the role below.
- The skillset must match less than 50% of the job description: cover only a few of the required skills, and mostly unrelated or very general ones.
- Leave out most of the important skills.

${CONTEXT}`,
};

export { QUALITIES };

export async function generate({ req_id, quality, prompt } = {}) {
  const req = reqs.get(req_id);
  if (!req) throw new JdError('Requisition not found', 400);
  if (!QUALITIES.includes(quality)) throw new JdError(`quality must be one of: ${QUALITIES.join(', ')}`);
  const template = typeof prompt === 'string' && prompt.trim() ? prompt : DEFAULT_PROMPTS[quality];
  if (template.length > 8000) throw new JdError('prompt is too long (max 8000 characters)');
  return callLlm(
    fillPrompt(template, { title: req.title, role_family: req.role_family, level: req.level, job_description: req.skill_desc }),
    600,
  );
}
