# Applicant Tracking System
## Project Overview
This is Capstone project for a multi agent orchestrated Applicant Tracking System to streamline the talent sourcing process

## Running locally (All in one command)

Starts the middleware (API, default port 3001) and the web app (Vite, default port 5173).
If a port is already in use, whatever is listening on it is stopped first, then the service is started again.

   ./start.sh          start both (Ctrl+C stops both)
   ./start.sh stop     stop whatever is listening on the two ports#   
   ./start.sh restart  same as ./start.sh

 Ports can be changed:  MIDDLEWARE_PORT=3101 WEB_PORT=5200 ./start.sh
 Logs go to .logs/middleware.log and .logs/web-app.log

 One command starts both services (middleware on 3001, web app on 5173): `./start.sh`. If either port is already in use, whatever is listening on it is stopped first, then the service is started again. `./start.sh stop` stops them; `MIDDLEWARE_PORT` and `WEB_PORT` change the ports; logs are in `.logs/`. On Windows use `.\start.ps1` (PowerShell; `.\start.ps1 stop` stops them, and if scripts are blocked run `powershell -ExecutionPolicy Bypass -File .\start.ps1`). 

Running this command also install all Python prequisites as per the requirments.txt 

## Running locally (One by one)

Both scripts also warn about missing LLM / LangSmith keys and create `agents/.venv` with the requirements when it does not exist. Or start them by hand:
Requisition feature (KAN-4) needs both processes:

```bash
# 1. Middleware (Node >= 22.13, SQLite via built-in node:sqlite, no install needed) -> http://localhost:3001
cd middleware && npm start      # npm test runs the API tests

# 2. Web app -> http://localhost:5173 (Vite proxies /api to the middleware)
cd web-app && npm install && npm run dev
```
Data is stored in `middleware/data/ats.db`. Repo has pre populated data for testing purposes 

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
Models are chosen per agent in the web app under Settings → Agents → Configuration (execution and validation LLM) and priced from Settings → Agents → LLM Pricing (USD per 1M tokens); the orchestrator reads both from the database. Agents without a configured model fall back to a tier (`small` by default); the model for each tier is the one tagged "Tier default" in LLM Pricing, otherwise `small` / `medium` / `large` map to models (`AGENT_MODEL_<TIER>`, default Claude Haiku / Sonnet / Opus 5.5); set a default per agent with `AGENT_TIER_<NAME>`. To add an agent, create `agents/<name>/agent.py` with a `BaseAgent` subclass and `AGENT = ...`. The `sourcing` agent (KAN-26) and the `rejection_pattern` agent (KAN-32: why candidates are rejected, at which stages, which sourcing channels delivered accepted candidates, drawing on the 100 most recent similar historical requisitions) are implemented, as is the `offer_insights` agent (KAN-34: acceptance pattern, decline reasons by category, offer timing, and whether the sourcing channel matters, from the 100 most recent similar historical requisitions); the `panel_load` agent (KAN-42) alerts the engineering manager when interviewer availability is making candidates miss, or likely to miss, their step's SLA; pipeline_health is a registered placeholder. Both agents run one model call per active requisition (`BaseAgent.per_requisition`).
