# Starts the middleware (API, default port 3001) and the web app (Vite, default port 5173). Windows PowerShell 5.1 or PowerShell 7+.
# If a port is already in use, whatever is listening on it is stopped first, then the service is started again.
#
#   .\start.ps1           start both (Ctrl+C stops both)
#   .\start.ps1 stop      stop whatever is listening on the two ports
#   .\start.ps1 restart   same as .\start.ps1
#
# Ports can be changed:  $env:MIDDLEWARE_PORT = 3101; $env:WEB_PORT = 5200; .\start.ps1
# Logs go to .logs\middleware.log and .logs\web-app.log (what the services print as errors goes to the matching .err.log).
# If scripts are blocked on this machine:  powershell -ExecutionPolicy Bypass -File .\start.ps1

param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'stop', 'restart', 'help')]
  [string]$Command = 'start'
)

Set-StrictMode -Version 2

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$MiddlewarePort = if ($env:MIDDLEWARE_PORT) { [int]$env:MIDDLEWARE_PORT } else { 3001 }
$WebPort = if ($env:WEB_PORT) { [int]$env:WEB_PORT } else { 5173 }
$LogDir = Join-Path $Root '.logs'

function Say([string]$Text = '') { Write-Host $Text }
function Warn([string]$Text) { Write-Host "warning: $Text" -ForegroundColor Yellow }
function Die([string]$Text) { Write-Host "error: $Text" -ForegroundColor Red; exit 1 }

# ---------- ports ----------

# PIDs listening on a TCP port (empty when the port is free)
function Get-Listeners([int]$Port) {
  $found = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  if (-not $found) { return @() }
  return @($found | Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ -gt 0 })
}

# Stops a process and everything it started (npm and vite start children of their own)
function Stop-Tree([int]$ProcessId, [switch]$Force) {
  $tk = @('/PID', $ProcessId, '/T')
  if ($Force) { $tk += '/F' }
  & taskkill.exe @tk *> $null
}

# Stops whatever listens on a port: asks first, then forces it if it is still there.
function Clear-Port([int]$Port, [string]$Label) {
  $pids = @(Get-Listeners $Port)
  if ($pids.Count -eq 0) { return }
  foreach ($p in $pids) {
    $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
    $name = if ($proc) { $proc.ProcessName } else { 'unknown' }
    Say "Port $Port ($Label) is in use by PID $p ($name); stopping it"
    Stop-Tree $p
  }
  $waited = 0
  while (@(Get-Listeners $Port).Count -gt 0 -and $waited -lt 10) { Start-Sleep -Milliseconds 500; $waited++ }
  foreach ($p in (Get-Listeners $Port)) {
    Say "PID $p did not stop; forcing it"
    Stop-Tree $p -Force
  }
  Start-Sleep -Milliseconds 500
  if (@(Get-Listeners $Port).Count -gt 0) { Die "could not free port $Port" }
}

# Waits until something listens on the port (or the process we started has died)
function Wait-ForPort([int]$Port, $Proc) {
  $tries = 0
  while (@(Get-Listeners $Port).Count -eq 0) {
    if ($Proc.HasExited) { return $false }
    $tries++
    if ($tries -gt 60) { return $false }
    Start-Sleep -Milliseconds 500
  }
  return $true
}

function Stop-All {
  Clear-Port $MiddlewarePort 'middleware'
  Clear-Port $WebPort 'web app'
}

# ---------- .env checks ----------

# Value of KEY for a service: what is set in the shell wins (the services do not override it), else the last KEY=value line of its .env file.
function Get-EnvValue([string]$Key, [string]$File) {
  $fromShell = [Environment]::GetEnvironmentVariable($Key)
  if ($fromShell) { return $fromShell.Trim() }
  if (-not (Test-Path -LiteralPath $File)) { return '' }
  $pattern = '^\s*(export\s+)?' + [regex]::Escape($Key) + '\s*=\s*(.*)$'
  $value = ''
  foreach ($line in (Get-Content -LiteralPath $File)) {
    $m = [regex]::Match($line, $pattern)
    if ($m.Success) {
      $v = $m.Groups[2].Value
      $v = [regex]::Replace($v, '\s+#.*$', '').Trim()
      $v = $v.Trim([char]34, [char]39)  # surrounding " or '
      $value = $v
    }
  }
  return $value
}

# Warns (never stops the start) when an .env file is missing, or has no key for the LLMs that service calls or for LangSmith tracing.
function Test-LlmKeys {
  $warned = $false

  # middleware: job-description, skill-set and AI-sourcing generation use OpenAI
  $mw = Join-Path $Root 'middleware\.env'
  if (-not (Test-Path -LiteralPath $mw)) {
    if (-not $env:OPENAI_API_KEY) { Warn 'middleware\.env not found (copy middleware\.env.example) and OPENAI_API_KEY is not set; AI job-description, skill-set and candidate generation will fail'; $warned = $true }
  } elseif (-not (Get-EnvValue 'OPENAI_API_KEY' $mw)) {
    Warn 'OPENAI_API_KEY is not set in middleware\.env; AI job-description, skill-set and candidate generation will fail'; $warned = $true
  }

  # agents: the provider chosen by AGENTS_PROVIDER (default anthropic) needs its own key
  $ag = Join-Path $Root 'agents\.env'
  $provider = (Get-EnvValue 'AGENTS_PROVIDER' $ag).ToLower()
  if (-not $provider) { $provider = 'anthropic' }
  $keyName = ''
  if ($provider -eq 'anthropic') { $keyName = 'ANTHROPIC_API_KEY' }
  elseif ($provider -eq 'openai') { $keyName = 'OPENAI_API_KEY' }
  else { Warn "AGENTS_PROVIDER is '$provider' in agents\.env; expected anthropic or openai"; $warned = $true }
  if ($keyName -and -not (Get-EnvValue $keyName $ag)) {
    if (Test-Path -LiteralPath $ag) { Warn "$keyName is not set in agents\.env (AGENTS_PROVIDER=$provider); running the agents (python -m orchestrator) will fail" }
    else { Warn "agents\.env not found (copy agents\.env.example) and $keyName is not set; running the agents (python -m orchestrator) will fail" }
    $warned = $true
  }

  # LangSmith: only needed when tracing is switched on in agents\.env (or set in the shell)
  $tracing = (Get-EnvValue 'LANGSMITH_TRACING' $ag).ToLower()
  if (-not $tracing) { $tracing = (Get-EnvValue 'LANGCHAIN_TRACING_V2' $ag).ToLower() }
  if (@('true', '1', 'yes', 'on') -contains $tracing) {
    if (-not (Get-EnvValue 'LANGSMITH_API_KEY' $ag) -and -not (Get-EnvValue 'LANGCHAIN_API_KEY' $ag)) {
      Warn 'LANGSMITH_TRACING is on but LANGSMITH_API_KEY is not set in agents\.env; agent runs will not be traced (set the key, or set LANGSMITH_TRACING=false)'
      $warned = $true
    }
  }
  if ($warned) { Say '' }
}

# ---------- the agents' Python environment ----------

# A Python 3.10+ interpreter as @(exe, extra args...), or $null. Tries python, python3, then the py launcher.
function Find-Python {
  $candidates = @(@('python'), @('python3'), @('py', '-3'))
  foreach ($c in $candidates) {
    if (-not (Get-Command $c[0] -ErrorAction SilentlyContinue)) { continue }
    $extra = @($c | Select-Object -Skip 1)
    & $c[0] @extra -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' *> $null
    if ($LASTEXITCODE -eq 0) { return , $c }
  }
  return $null
}

# The agents' Python environment (agents\.venv). Created, with everything in agents\requirements.txt installed, when it does not exist yet;
# installed again when requirements.txt changes or an earlier install did not finish. The web app and the middleware do not need it, so a
# problem here is reported as a warning and the start goes on.
function Initialize-AgentsVenv {
  $venv = Join-Path $Root 'agents\.venv'
  $req = Join-Path $Root 'agents\requirements.txt'
  $log = Join-Path $LogDir 'agents-venv.log'
  $venvPython = Join-Path $venv 'Scripts\python.exe'
  $stamp = Join-Path $venv '.requirements.hash'
  if (-not (Test-Path -LiteralPath $req)) { Warn "agents\requirements.txt not found; skipping the agents' Python environment"; return }
  $want = (Get-FileHash -LiteralPath $req -Algorithm SHA256).Hash
  $have = ''
  if (Test-Path -LiteralPath $stamp) { $have = (Get-Content -LiteralPath $stamp -Raw).Trim() }
  if ((Test-Path -LiteralPath $venvPython) -and $have -eq $want) { return }

  if (-not (Test-Path -LiteralPath $venvPython)) {
    $py = Find-Python  # an array: the interpreter and its arguments, or $null
    if (-not $py) { Warn 'Python 3.10 or newer is needed for the agents (agents\.venv was not created); install it and run .\start.ps1 again'; return }
    $extra = @($py | Select-Object -Skip 1)
    Say "Creating the agents' Python environment (agents\.venv, using $(& $py[0] @extra -V 2>&1))..."
    if (Test-Path -LiteralPath $venv) { Remove-Item -LiteralPath $venv -Recurse -Force }
    & $py[0] @extra -m venv $venv *> $log
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $venvPython)) {
      Warn "could not create agents\.venv; see $log"
      if (Test-Path -LiteralPath $venv) { Remove-Item -LiteralPath $venv -Recurse -Force }
      return
    }
  }

  Say "Installing the agents' requirements (agents\requirements.txt); this can take a minute..."
  & $venvPython -m pip install --disable-pip-version-check -r $req *>> $log
  if ($LASTEXITCODE -eq 0) {
    Set-Content -LiteralPath $stamp -Value $want
    Say "Agents' Python environment is ready (activate: agents\.venv\Scripts\Activate.ps1)."
  } else {
    Remove-Item -LiteralPath $stamp -Force -ErrorAction SilentlyContinue
    Warn "installing the agents' requirements failed; see $log. Run .\start.ps1 again to retry."
  }
}

# ---------- commands ----------

if ($Command -eq 'help') {
  Get-Content -LiteralPath $MyInvocation.MyCommand.Path | Select-Object -First 10 | ForEach-Object { $_ -replace '^# ?', '' }
  exit 0
}
if ($Command -eq 'stop') { Stop-All; Say 'Stopped.'; exit 0 }

# ---------- checks ----------

if (-not (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue)) { Die 'Get-NetTCPConnection is required to find what uses a port (Windows 8 / Server 2012 or newer)' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Die 'node is not installed (the middleware needs Node >= 22.13)' }
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) { Die 'npm is not installed' }
if (-not (Get-Command npx.cmd -ErrorAction SilentlyContinue)) { Die 'npx is not installed' }
$nodeVersion = (& node -v).Trim().TrimStart('v')
$nv = $nodeVersion.Split('.') | ForEach-Object { [int]$_ }
if (-not ($nv[0] -gt 22 -or ($nv[0] -eq 22 -and $nv[1] -ge 13))) { Die "Node >= 22.13 is required (found v$nodeVersion); the middleware uses the built-in node:sqlite" }

Test-LlmKeys

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
Initialize-AgentsVenv
if (-not (Test-Path -LiteralPath (Join-Path $Root 'web-app\node_modules'))) {
  Say 'Installing web app dependencies (first run)...'
  Push-Location (Join-Path $Root 'web-app')
  try { & npm.cmd install; if ($LASTEXITCODE -ne 0) { Die 'npm install failed in web-app' } } finally { Pop-Location }
}

Stop-All

# ---------- start ----------

$middleware = $null
$web = $null
$savedPort = $env:PORT
$savedMiddlewarePort = $env:MIDDLEWARE_PORT
try {
  Say "Starting middleware on port $MiddlewarePort..."
  $env:PORT = "$MiddlewarePort"
  $middleware = Start-Process -FilePath 'node' -ArgumentList @('src/server.js') -WorkingDirectory (Join-Path $Root 'middleware') `
    -RedirectStandardOutput (Join-Path $LogDir 'middleware.log') -RedirectStandardError (Join-Path $LogDir 'middleware.err.log') -NoNewWindow -PassThru
  if (-not (Wait-ForPort $MiddlewarePort $middleware)) {
    Say '--- middleware.log ---'
    Get-Content -LiteralPath (Join-Path $LogDir 'middleware.log'), (Join-Path $LogDir 'middleware.err.log') -Tail 20 -ErrorAction SilentlyContinue
    Die 'the middleware did not start'
  }

  Say "Starting web app on port $WebPort..."
  $env:MIDDLEWARE_PORT = "$MiddlewarePort"
  $web = Start-Process -FilePath 'npx.cmd' -ArgumentList @('vite', '--port', "$WebPort", '--strictPort') -WorkingDirectory (Join-Path $Root 'web-app') `
    -RedirectStandardOutput (Join-Path $LogDir 'web-app.log') -RedirectStandardError (Join-Path $LogDir 'web-app.err.log') -NoNewWindow -PassThru
  if (-not (Wait-ForPort $WebPort $web)) {
    Say '--- web-app.log ---'
    Get-Content -LiteralPath (Join-Path $LogDir 'web-app.log'), (Join-Path $LogDir 'web-app.err.log') -Tail 20 -ErrorAction SilentlyContinue
    Die 'the web app did not start'
  }

  Say ''
  Say 'Both services are running:'
  Say "  Web app     http://localhost:$WebPort"
  Say "  Middleware  http://localhost:$MiddlewarePort   (health: /api/health)"
  Say "  Logs        $LogDir\"
  Say 'Press Ctrl+C to stop both.'

  # Stay in the foreground; if either service dies, say so and stop the other one.
  while (-not $middleware.HasExited -and -not $web.HasExited) { Start-Sleep -Seconds 1 }
  if ($middleware.HasExited) { Say "The middleware stopped unexpectedly; see $LogDir\middleware.err.log" }
  if ($web.HasExited) { Say "The web app stopped unexpectedly; see $LogDir\web-app.err.log" }
}
finally {
  # Runs on Ctrl+C, on an error and on a normal end: nothing is left on the ports.
  Say ''
  Say 'Stopping services...'
  if ($web -and -not $web.HasExited) { Stop-Tree $web.Id -Force }
  if ($middleware -and -not $middleware.HasExited) { Stop-Tree $middleware.Id -Force }
  Clear-Port $MiddlewarePort 'middleware' *> $null
  Clear-Port $WebPort 'web app' *> $null
  $env:PORT = $savedPort
  $env:MIDDLEWARE_PORT = $savedMiddlewarePort
}
