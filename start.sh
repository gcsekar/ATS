#!/usr/bin/env bash
# Starts the middleware (API, default port 3001) and the web app (Vite, default port 5173).
# If a port is already in use, whatever is listening on it is stopped first, then the service is started again.
#
#   ./start.sh          start both (Ctrl+C stops both)
#   ./start.sh stop     stop whatever is listening on the two ports
#   ./start.sh restart  same as ./start.sh
#
# Ports can be changed:  MIDDLEWARE_PORT=3101 WEB_PORT=5200 ./start.sh
# Logs go to .logs/middleware.log and .logs/web-app.log

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIDDLEWARE_PORT="${MIDDLEWARE_PORT:-3001}"
WEB_PORT="${WEB_PORT:-5173}"
LOG_DIR="$ROOT/.logs"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# PIDs listening on a TCP port (empty when the port is free)
listeners() { lsof -nP -t -iTCP:"$1" -sTCP:LISTEN 2>/dev/null | sort -u; }

# Stops whatever listens on a port: asks nicely (TERM), then forces (KILL) if it is still there.
free_port() {
  local port="$1" label="$2" pids pid
  pids="$(listeners "$port")"
  [ -z "$pids" ] && return 0
  for pid in $pids; do
    say "Port $port ($label) is in use by PID $pid ($(ps -o command= -p "$pid" 2>/dev/null | cut -c1-80)); stopping it"
    kill "$pid" 2>/dev/null || true
  done
  local waited=0
  while [ -n "$(listeners "$port")" ] && [ "$waited" -lt 10 ]; do sleep 0.5; waited=$((waited + 1)); done
  pids="$(listeners "$port")"
  if [ -n "$pids" ]; then
    for pid in $pids; do say "PID $pid did not stop; forcing it"; kill -9 "$pid" 2>/dev/null || true; done
    sleep 0.5
  fi
  [ -z "$(listeners "$port")" ] || die "could not free port $port"
}

# Waits until something listens on the port (or the process we started has died)
wait_for_port() {
  local port="$1" pid="$2" tries=0
  while [ -z "$(listeners "$port")" ]; do
    kill -0 "$pid" 2>/dev/null || return 1
    tries=$((tries + 1)); [ "$tries" -gt 60 ] && return 1
    sleep 0.5
  done
}

# Value of KEY for a service: what is exported in the shell wins (the services do not override it), else the last KEY=value line of its .env file.
env_value() {
  local key="$1" file="$2" val=""
  val="${!key:-}"
  if [ -z "$val" ] && [ -f "$file" ]; then
    val="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=" "$file" | tail -n 1 | sed -E "s/^[^=]*=[[:space:]]*//; s/[[:space:]]+#.*$//; s/^[\"']//; s/[\"']\$//")"
  fi
  printf '%s' "$val"
}

# Warns (never stops the start) when an .env file is missing, or has no key for the LLMs that service calls or for LangSmith tracing.
check_llm_keys() {
  local warned=0 warn
  warn() { printf 'warning: %s\n' "$*" >&2; warned=1; }

  # middleware: job-description, skill-set and AI-sourcing generation use OpenAI
  local mw="$ROOT/middleware/.env"
  if [ ! -f "$mw" ]; then
    [ -n "${OPENAI_API_KEY:-}" ] || warn "middleware/.env not found (copy middleware/.env.example) and OPENAI_API_KEY is not exported; AI job-description, skill-set and candidate generation will fail"
  elif [ -z "$(env_value OPENAI_API_KEY "$mw")" ]; then
    warn "OPENAI_API_KEY is not set in middleware/.env; AI job-description, skill-set and candidate generation will fail"
  fi

  # agents: the provider chosen by AGENTS_PROVIDER (default anthropic) needs its own key
  local ag="$ROOT/agents/.env" provider keyname
  provider="$(env_value AGENTS_PROVIDER "$ag" | tr '[:upper:]' '[:lower:]')"; provider="${provider:-anthropic}"
  case "$provider" in
    anthropic) keyname=ANTHROPIC_API_KEY ;;
    openai)    keyname=OPENAI_API_KEY ;;
    *)         keyname=""; warn "AGENTS_PROVIDER is '$provider' in agents/.env; expected anthropic or openai" ;;
  esac
  if [ -n "$keyname" ] && [ -z "$(env_value "$keyname" "$ag")" ]; then
    if [ -f "$ag" ]; then warn "$keyname is not set in agents/.env (AGENTS_PROVIDER=$provider); running the agents (python -m orchestrator) will fail"
    else warn "agents/.env not found (copy agents/.env.example) and $keyname is not exported; running the agents (python -m orchestrator) will fail"; fi
  fi

  # LangSmith: only needed when tracing is switched on in agents/.env (or exported)
  local tracing
  tracing="$(env_value LANGSMITH_TRACING "$ag" | tr '[:upper:]' '[:lower:]')"
  [ -n "$tracing" ] || tracing="$(env_value LANGCHAIN_TRACING_V2 "$ag" | tr '[:upper:]' '[:lower:]')"
  case "$tracing" in
    true|1|yes|on)
      if [ -z "$(env_value LANGSMITH_API_KEY "$ag")" ] && [ -z "$(env_value LANGCHAIN_API_KEY "$ag")" ]; then
        warn "LANGSMITH_TRACING is on but LANGSMITH_API_KEY is not set in agents/.env; agent runs will not be traced (set the key, or set LANGSMITH_TRACING=false)"
      fi ;;
  esac
  [ "$warned" -eq 0 ] || say ""
}

# The agents' Python environment (agents/.venv). Created, with everything in agents/requirements.txt installed, when it does not exist yet;
# installed again when requirements.txt changes or an earlier install did not finish. The web app and the middleware do not need it, so a
# problem here is reported as a warning and the start goes on.
ensure_agents_venv() {
  local dir="$ROOT/agents" venv="$ROOT/agents/.venv" req="$ROOT/agents/requirements.txt" log="$LOG_DIR/agents-venv.log"
  [ -f "$req" ] || { say "warning: agents/requirements.txt not found; skipping the agents' Python environment" >&2; return 0; }
  local stamp="$venv/.requirements.cksum" want have=""
  want="$(cksum < "$req")"
  [ -f "$stamp" ] && have="$(cat "$stamp")"
  if [ -x "$venv/bin/python" ] && [ "$have" = "$want" ]; then return 0; fi

  if [ ! -x "$venv/bin/python" ]; then
    local py="" cand
    for cand in python3 python3.13 python3.12 python3.11 python3.10; do
      if command -v "$cand" >/dev/null 2>&1 && "$cand" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then py="$cand"; break; fi
    done
    [ -n "$py" ] || { say "warning: Python 3.10 or newer is needed for the agents (agents/.venv was not created); install it and run ./start.sh again" >&2; return 0; }
    say "Creating the agents' Python environment (agents/.venv, using $($py -V 2>&1))..."
    rm -rf "$venv"
    "$py" -m venv "$venv" >"$log" 2>&1 || { say "warning: could not create agents/.venv; see $log" >&2; rm -rf "$venv"; return 0; }
  fi

  say "Installing the agents' requirements (agents/requirements.txt); this can take a minute..."
  if "$venv/bin/python" -m pip install --disable-pip-version-check -r "$req" >>"$log" 2>&1; then
    printf '%s\n' "$want" >"$stamp"
    say "Agents' Python environment is ready (activate: source agents/.venv/bin/activate)."
  else
    rm -f "$stamp"
    say "warning: installing the agents' requirements failed; see $log. Run ./start.sh again to retry." >&2
  fi
}

stop_all() {
  free_port "$MIDDLEWARE_PORT" "middleware"
  free_port "$WEB_PORT" "web app"
}

MIDDLEWARE_PID=""; WEB_PID=""
cleanup() {
  trap - INT TERM EXIT
  say ""
  say "Stopping services..."
  [ -n "$WEB_PID" ] && kill "$WEB_PID" 2>/dev/null
  [ -n "$MIDDLEWARE_PID" ] && kill "$MIDDLEWARE_PID" 2>/dev/null
  # npm and vite start children of their own: make sure nothing is left on the ports
  free_port "$MIDDLEWARE_PORT" "middleware" >/dev/null 2>&1
  free_port "$WEB_PORT" "web app" >/dev/null 2>&1
  exit 0
}

case "${1:-start}" in
  stop) stop_all; say "Stopped."; exit 0 ;;
  start|restart) ;;
  -h|--help|help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) die "unknown command '$1' (use: start, stop, restart)" ;;
esac

command -v lsof >/dev/null || die "lsof is required to find what uses a port"
command -v node >/dev/null || die "node is not installed (the middleware needs Node >= 22.13)"
command -v npm  >/dev/null || die "npm is not installed"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || die "Node >= 22.13 is required (found $(node -v)); the middleware uses the built-in node:sqlite"

check_llm_keys

mkdir -p "$LOG_DIR"
ensure_agents_venv
if [ ! -d "$ROOT/web-app/node_modules" ]; then
  say "Installing web app dependencies (first run)..."
  (cd "$ROOT/web-app" && npm install) || die "npm install failed in web-app"
fi

stop_all
trap cleanup INT TERM EXIT

say "Starting middleware on port $MIDDLEWARE_PORT..."
(cd "$ROOT/middleware" && PORT="$MIDDLEWARE_PORT" exec node src/server.js) >"$LOG_DIR/middleware.log" 2>&1 &
MIDDLEWARE_PID=$!
wait_for_port "$MIDDLEWARE_PORT" "$MIDDLEWARE_PID" || { say "--- middleware.log ---"; tail -n 20 "$LOG_DIR/middleware.log"; die "the middleware did not start"; }

say "Starting web app on port $WEB_PORT..."
(cd "$ROOT/web-app" && MIDDLEWARE_PORT="$MIDDLEWARE_PORT" exec npx vite --port "$WEB_PORT" --strictPort) >"$LOG_DIR/web-app.log" 2>&1 &
WEB_PID=$!
wait_for_port "$WEB_PORT" "$WEB_PID" || { say "--- web-app.log ---"; tail -n 20 "$LOG_DIR/web-app.log"; die "the web app did not start"; }

say ""
say "Both services are running:"
say "  Web app     http://localhost:$WEB_PORT"
say "  Middleware  http://localhost:$MIDDLEWARE_PORT   (health: /api/health)"
say "  Logs        $LOG_DIR/"
say "Press Ctrl+C to stop both."

# Stay in the foreground; if either service dies, say so and stop the other one.
while kill -0 "$MIDDLEWARE_PID" 2>/dev/null && kill -0 "$WEB_PID" 2>/dev/null; do sleep 1; done
kill -0 "$MIDDLEWARE_PID" 2>/dev/null || say "The middleware stopped unexpectedly; see $LOG_DIR/middleware.log"
kill -0 "$WEB_PID" 2>/dev/null || say "The web app stopped unexpectedly; see $LOG_DIR/web-app.log"
