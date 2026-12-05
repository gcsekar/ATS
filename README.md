# Applicant Tracking System
## Project Overview
This is Capstone project for a multi agent orchestrated Applicant Tracking System to streamline the talent sourcing process

## Running locally
Requisition feature (KAN-4) needs both processes:

```bash
# 1. Middleware (Node >= 22.13, SQLite via built-in node:sqlite, no install needed) -> http://localhost:3001
cd middleware && npm start      # npm test runs the API tests

# 2. Web app -> http://localhost:5173 (Vite proxies /api to the middleware)
cd web-app && npm install && npm run dev
```
Data is stored in `middleware/data/ats.db` (git-ignored).

### AI job-description generation (KAN-7)
Copy `middleware/.env.example` to `middleware/.env` and set `OPENAI_API_KEY` (optionally `OPENAI_MODEL`), then restart the middleware. `.env` is git-ignored.

### Agents (KAN-25)
Python agents (LangChain / LangGraph / LangSmith) live in `agents/`, one subfolder per agent. The orchestrator reads the active, non-historical requisitions from the SQLite database, builds one master payload (candidates, per-stage notes, baseline / current SLA and delays, sourcing channels) and sends it to every implemented sub-agent in parallel. All agents share one `run_id` and one output contract (`agents/common/schema.py`); insights are stored in `agent_insights`, runs in `agent_runs`.

```bash
cd agents && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
cp .env.example .env                                   # provider key, optional LangSmith
.venv/bin/python -m orchestrator --list                # agents and their status
.venv/bin/python -m orchestrator --print-payload       # the master payload, no model calls
.venv/bin/python -m orchestrator --tier sourcing=medium --agent sourcing   # run, choosing each agent's model tier
.venv/bin/python -m pytest                             # tests (fake model, no network)
```
Models are chosen per agent in the web app under Settings → Agents → Configuration (execution and validation LLM) and priced from Settings → Agents → LLM Pricing (USD per 1M tokens); the orchestrator reads both from the database. Agents without a configured model fall back to a tier (`small` by default); the model for each tier is the one tagged "Tier default" in LLM Pricing, otherwise `small` / `medium` / `large` map to models (`AGENT_MODEL_<TIER>`, default Claude Haiku / Sonnet / Opus 5.5); set a default per agent with `AGENT_TIER_<NAME>`. To add an agent, create `agents/<name>/agent.py` with a `BaseAgent` subclass and `AGENT = ...`. The `sourcing` agent (KAN-26) and the `rejection_pattern` agent (KAN-32: why candidates are rejected, at which stages, which sourcing channels delivered accepted candidates, drawing on the 100 most recent similar historical requisitions) are implemented, as is the `offer_insights` agent (KAN-34: acceptance pattern, decline reasons by category, offer timing, and whether the sourcing channel matters, from the 100 most recent similar historical requisitions); panel_load and pipeline_health are registered placeholders. Both agents run one model call per active requisition (`BaseAgent.per_requisition`).

### Dashboard (KAN-31)
The home page shows one requisition at a time for hiring managers and recruiters, built from a single `GET /api/dashboard?req_id=REQ-0007&window=30|90` data model: a run header (data as of, last run, run status, checks that ran, missing sections), a trust badge (High / Medium / Review needed, derived from the validation of the agent insight), and five views: Overview, Pipeline (live stage timestamps against the SLA targets, change since the previous run), Issues & actions (ranked by candidates affected x days over target, each with owner, suggested action and confidence; assigning one creates a tracked action), Rejections (reasons, the unclassified share, cross-findings only with enough data) and Validation (checks list, review queue with approve / correct / dismiss, and what the run cannot tell you). Bottlenecks reported by any agent under `extensions.bottlenecks` and every agent's latest insight for the requisition appear automatically, so new agents show up without UI changes. Actions, review decisions and per-run snapshots are stored in `dashboard_actions`, `review_decisions` and `dashboard_snapshots`. Notice timeliness needs a decision-to-notice date that is not recorded yet.

### Secret check
A pre-commit hook (`.githooks/pre-commit`) blocks commits that add OpenAI, Anthropic (Claude) or LangSmith API keys, or `.env` files. Enable it once per clone with `git config core.hooksPath .githooks`. Keep real keys in `middleware/.env` and `agents/.env` (git-ignored).
