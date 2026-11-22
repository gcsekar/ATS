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
