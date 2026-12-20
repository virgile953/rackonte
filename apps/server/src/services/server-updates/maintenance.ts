import type { UpdateProgress } from './lifecycle.ts'

export const UPDATE_PROGRESS_PATH = '/api/v1/update-progress'

const MAINTENANCE_HEADERS = {
  'cache-control': 'no-store, max-age=0',
  'x-rackonte-maintenance': '1',
  'x-content-type-options': 'nosniff',
} as const

const HTML_HEADERS = {
  ...MAINTENANCE_HEADERS,
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
} as const

const JSON_HEADERS = {
  ...MAINTENANCE_HEADERS,
  'content-type': 'application/json; charset=utf-8',
} as const

const STYLE = `
:root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
  background: radial-gradient(circle at top, color-mix(in srgb, #f97316 14%, transparent), transparent 45%), #f7f5f2;
  color: #1c1917; }
@media (prefers-color-scheme: dark) {
  body { background: radial-gradient(circle at top, color-mix(in srgb, #fb923c 16%, transparent), transparent 45%), #121110; color: #fafaf9; }
  .card { background: #1c1a18; border-color: #2e2a27; box-shadow: 0 24px 70px rgb(0 0 0 / 45%); }
  .muted { color: #a8a29e; }
  .track { background: #2e2a27; }
  .step { color: #a8a29e; }
  .step[data-state="done"] { color: #fafaf9; }
  .pill { background: #2e2a27; }
}
.card { width: min(100%, 560px); border: 1px solid #e7e5e4; border-radius: 20px; background: #fffdfb;
  box-shadow: 0 24px 70px rgb(28 25 23 / 10%); padding: 32px; }
.brand { display: flex; align-items: center; gap: 12px; margin-bottom: 28px; }
.mark { width: 40px; height: 40px; display: grid; place-items: center; border-radius: 12px;
  background: linear-gradient(145deg, #fb923c, #ea580c); color: white; font-weight: 800; font-size: 20px; }
.brand-name { font-size: 18px; font-weight: 750; letter-spacing: -0.02em; }
.brand-sub { font-size: 12px; color: #78716c; }
.muted { color: #78716c; font-size: 14px; line-height: 1.55; }
h1 { font-size: 24px; line-height: 1.2; letter-spacing: -0.03em; margin: 0 0 8px; }
.detail { margin: 0 0 24px; min-height: 44px; }
.progress-row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-size: 13px; font-weight: 600; }
.track { height: 10px; border-radius: 999px; background: #e7e5e4; overflow: hidden; }
.bar { height: 100%; width: 10%; border-radius: inherit; background: linear-gradient(90deg, #fb923c, #ea580c);
  transition: width 500ms ease; position: relative; overflow: hidden; }
.bar[data-active="true"]::after { content: ""; position: absolute; inset: 0;
  background: linear-gradient(90deg, transparent, rgb(255 255 255 / 35%), transparent);
  animation: shimmer 1.8s linear infinite; }
@keyframes shimmer { from { transform: translateX(-100%); } to { transform: translateX(100%); } }
.steps { list-style: none; padding: 0; margin: 28px 0 0; display: grid; gap: 12px; }
.step { display: flex; align-items: center; gap: 10px; font-size: 14px; color: #a8a29e; }
.step-dot { width: 10px; height: 10px; border-radius: 50%; background: currentColor; opacity: 0.35; flex: none; }
.step[data-state="done"] { color: #1c1917; }
.step[data-state="done"] .step-dot { opacity: 1; background: #16a34a; }
.step[data-state="current"] { color: #ea580c; font-weight: 650; }
.step[data-state="current"] .step-dot { opacity: 1; background: #ea580c; box-shadow: 0 0 0 4px rgb(234 88 12 / 15%); }
.status-line { display: flex; justify-content: space-between; gap: 12px; margin-top: 24px; font-size: 12px; }
.pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; border-radius: 999px; background: #f5f5f4; font-weight: 600; }
.notice { margin-top: 20px; padding: 12px 14px; border-radius: 10px; font-size: 13px; line-height: 1.5;
  border: 1px solid #e7e5e4; background: #fafaf9; }
.notice[data-tone="warn"] { border-color: #fdba74; background: #fff7ed; color: #9a3412; }
.notice[data-tone="error"] { border-color: #fca5a5; background: #fef2f2; color: #991b1b; }
.notice[data-tone="ok"] { border-color: #86efac; background: #f0fdf4; color: #166534; }
button { margin-top: 20px; width: 100%; padding: 10px 14px; border-radius: 10px; border: 1px solid #d6d3d1;
  background: transparent; color: inherit; font: inherit; font-weight: 600; cursor: pointer; }
button:hover { background: color-mix(in srgb, currentColor 6%, transparent); }
@media (prefers-reduced-motion: reduce) { .bar { transition: none; } .bar::after { animation: none; } }
`

const SCRIPT = `
const progressPath = ${JSON.stringify(UPDATE_PROGRESS_PATH)};
const initial = __INITIAL_PROGRESS__;
const meta = {
  scheduled: { title: 'Update scheduled', detail: 'Waiting for the scheduled maintenance window.', percent: 10, step: 0 },
  preparing: { title: 'Preparing update', detail: 'Verifying the release and preparing files.', percent: 15, step: 0 },
  backup: { title: 'Backing up data', detail: 'Creating and verifying a database backup. Large databases can take several minutes.', percent: 35, step: 1 },
  activating: { title: 'Activating new release', detail: 'Switching to the new release and applying changes.', percent: 60, step: 2 },
  checking: { title: 'Checking server health', detail: 'Starting Rackonte and verifying the new version is ready.', percent: 85, step: 3 },
  recovering: { title: 'Restoring previous release', detail: 'The new release did not pass checks. Rackonte is rolling back.', percent: 70, step: -1, tone: 'warn' },
  recovered: { title: 'Previous release restored', detail: 'The update failed and the previous release is running again. Reloading Rackonte…', percent: 100, step: -1, tone: 'warn' },
  completed: { title: 'Update complete', detail: 'The new release is ready. Reloading Rackonte…', percent: 100, step: 4, tone: 'ok' },
  failed: { title: 'Update failed', detail: 'No further changes were applied. Check the coordinator journal for details.', percent: 100, step: -1, tone: 'error' },
  cancelled: { title: 'Update cancelled', detail: 'No further changes will be applied.', percent: 100, step: -1, tone: 'warn' },
  intervention: { title: 'Manual intervention required', detail: 'Automatic recovery did not complete. Inspect the coordinator journal and service status.', percent: 100, step: -1, tone: 'error' }
};
const terminal = new Set(['completed', 'failed', 'recovered', 'cancelled', 'intervention']);
const initialMeta = meta[initial.stage] || { title: 'Updating Rackonte', detail: 'Preparing maintenance session…', percent: 10, step: 0 };
let state = initial;
let clockOffset = (initial.serverTime || Date.now()) - Date.now();
const el = (id) => document.getElementById(id);
const stepEls = Array.from(document.querySelectorAll('.step'));
function render() {
  const info = meta[state && state.stage] || { title: 'Updating Rackonte', detail: 'Preparing maintenance session…', percent: 10, step: 0 };
  const percent = Math.max(0, Math.min(100, info.percent));
  el('title').textContent = info.title;
  el('detail').textContent = info.detail;
  el('percent').textContent = percent + '%';
  el('bar').style.width = percent + '%';
  el('bar').dataset.active = state && !terminal.has(state.stage) ? 'true' : 'false';
  el('progress').setAttribute('aria-valuenow', String(percent));
  const pill = el('stage-pill');
  pill.textContent = state && state.target ? 'v' + state.target : 'Maintenance';
  const notice = el('notice');
  const tone = info.tone || 'info';
  notice.dataset.tone = tone;
  if (tone === 'error') notice.textContent = 'Server version ' + (state && state.target || 'unknown') + ' was not activated. Review the coordinator journal before retrying.';
  else if (tone === 'warn') notice.textContent = 'Your database backup is preserved.';
  else if (tone === 'ok') notice.textContent = 'Rackonte will reload automatically when the new server responds.';
  else notice.textContent = 'The application is temporarily offline while the update runs. This page refreshes automatically.';
  stepEls.forEach((stepEl, index) => {
    let stepState = 'pending';
    if (info.step === 4 || info.step > index) stepState = 'done';
    else if (info.step === index) stepState = 'current';
    else if (info.step < 0) stepState = terminal.has(state && state.stage) ? 'pending' : 'pending';
    stepEl.dataset.state = stepState;
  });
  renderElapsed();
}
function renderElapsed() {
  const now = Date.now() + clockOffset;
  const start = state && typeof state.at === 'number' ? state.at : null;
  el('elapsed').textContent = start ? Math.max(0, Math.floor((now - start) / 1000)) + 's elapsed' : '';
}
setInterval(renderElapsed, 1000);
render();
let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const response = await fetch(progressPath, { cache: 'no-store', headers: { accept: 'application/json' } });
    const maintenance = response.headers.get('x-rackonte-maintenance') === '1';
    if (response.ok && maintenance) {
      const next = await response.json();
      if (next && typeof next === 'object') {
        if (typeof next.serverTime === 'number') clockOffset = next.serverTime - Date.now();
        state = next;
        render();
      }
    } else if (response.status < 500 && !maintenance) {
      clearInterval(pollTimer);
      location.reload();
      return;
    }
  } catch {}
  finally { polling = false; }
}
const pollTimer = setInterval(poll, 1000);
poll();
document.getElementById('retry').addEventListener('click', () => location.reload());
`

function html(progress: UpdateProgress): string {
  const initial = JSON.stringify(progress).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Updating Rackonte</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='9' fill='%23ea580c'/%3E%3Ctext x='16' y='23' text-anchor='middle' font-size='20' font-family='sans-serif' font-weight='700' fill='white'%3ER%3C/text%3E%3C/svg%3E">
<style>${STYLE}</style>
</head>
<body>
<main class="card">
  <div class="brand">
    <div class="mark" aria-hidden="true">R</div>
    <div>
      <div class="brand-name">Rackonte</div>
      <div class="brand-sub">Server maintenance</div>
    </div>
  </div>
  <h1 id="title">Updating Rackonte</h1>
  <p id="detail" class="muted detail">Preparing maintenance session…</p>
  <div class="progress-row">
    <span>Update progress</span>
    <span id="percent">10%</span>
  </div>
  <div id="progress" class="track" role="progressbar" aria-label="Server update progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="10">
    <div id="bar" class="bar" data-active="true"></div>
  </div>
  <ol class="steps" aria-label="Update stages">
    <li class="step" data-state="pending"><span class="step-dot"></span>Preparing release</li>
    <li class="step" data-state="pending"><span class="step-dot"></span>Backing up database</li>
    <li class="step" data-state="pending"><span class="step-dot"></span>Activating release</li>
    <li class="step" data-state="pending"><span class="step-dot"></span>Checking health</li>
  </ol>
  <div class="status-line muted">
    <span id="stage-pill" class="pill">Maintenance</span>
    <span id="elapsed"></span>
  </div>
  <div id="notice" class="notice" data-tone="info">The application is temporarily offline while the update runs. This page refreshes automatically.</div>
  <button id="retry" type="button">Reload page</button>
</main>
<script>
${SCRIPT.replace('__INITIAL_PROGRESS__', initial)}
</script>
</body>
</html>`
}

function jsonResponse(body: unknown, status: number, extra?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extra },
  })
}

export function maintenanceResponse(request: Request, progress: () => UpdateProgress): Response {
  const url = new URL(request.url)
  const method = request.method.toUpperCase()
  const pathname = url.pathname
  if (pathname === UPDATE_PROGRESS_PATH && (method === 'GET' || method === 'HEAD')) {
    const body = JSON.stringify(progress())
    return new Response(method === 'HEAD' ? null : body, {
      status: 200,
      headers: JSON_HEADERS,
    })
  }
  if (pathname === '/favicon.ico' && method === 'GET') {
    return new Response(null, { status: 204, headers: MAINTENANCE_HEADERS })
  }
  const accept = request.headers.get('accept') ?? ''
  const isNavigation =
    method === 'GET' &&
    (accept.includes('text/html') || request.headers.get('sec-fetch-mode') === 'navigate')
  if (isNavigation) {
    const body = html(progress())
    return new Response(body, { status: 200, headers: HTML_HEADERS })
  }
  return jsonResponse(
    {
      error: {
        code: 'server_updating',
        message: 'Rackonte is updating the server. Retry shortly.',
      },
    },
    503,
    { 'retry-after': '2' },
  )
}

export function startMaintenanceServer(options: {
  hostname: string
  port: number
  progress: () => UpdateProgress
  onError?: (error: unknown) => void
}) {
  return Bun.serve({
    hostname: options.hostname,
    port: options.port,
    fetch: (request) => maintenanceResponse(request, options.progress),
    error(error) {
      options.onError?.(error)
      return jsonResponse(
        { error: { code: 'maintenance_error', message: 'Maintenance page unavailable' } },
        500,
      )
    },
  })
}
