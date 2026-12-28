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

const THEME_SCRIPT = `
(() => {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  function apply() {
    let stored = 'system';
    try { stored = localStorage.getItem('monitoring-theme') || 'system'; } catch {}
    const dark = stored === 'dark' || (stored === 'system' && media.matches);
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.classList.toggle('light', !dark);
  }
  apply();
  if (media.addEventListener) media.addEventListener('change', apply);
})();
`

const RACKY_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect x="9" y="40" width="46" height="17" rx="5" fill="#498efa"/>
  <rect x="13" y="43" width="38" height="11" rx="3" fill="#162844"/>
  <path d="M18 49H23L26 44L30 53L33 47H40" fill="none" stroke="#62d9ff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="49" cy="48.5" r="2" fill="#c3b4ff"/>
  <path d="M200 301Q66 301 25 218L44 216L18 186L43 181Q56 77 176 57L159 36Q193 36 207 49L238 28L233 58Q347 82 357 181L382 186L356 216L375 218Q334 301 200 301Z" transform="translate(12 2) scale(0.1)" fill="#849fc0" stroke="#101c33" stroke-width="32" stroke-linejoin="round"/>
  <path d="M40 232Q69 202 108 208Q158 218 175 159Q200 95 225 159Q242 218 292 208Q331 202 360 232Q312 297 200 296Q88 297 40 232" transform="translate(12 2) scale(0.1)" fill="#fff7e7"/>
  <path d="M191 194C179 116 113 115 74 164L51 195L70 193C78 253 163 251 191 194" transform="translate(12 2) scale(0.1)" fill="#293954"/>
  <path d="M209 194C221 116 287 115 326 164L349 195L330 193C322 253 237 251 209 194" transform="translate(12 2) scale(0.1)" fill="#293954"/>
  <circle cx="23" cy="19" r="2.2" fill="#fff7e7"/>
  <circle cx="40" cy="19" r="2.2" fill="#fff7e7"/>
  <circle cx="22.2" cy="18.2" r="0.9" fill="#0b1427"/>
  <circle cx="39.2" cy="18.2" r="0.9" fill="#0b1427"/>
</svg>`
const RACKY_MARK_URI = `data:image/svg+xml,${encodeURIComponent(RACKY_MARK_SVG)}`

// Mirrors the dashboard design tokens in apps/web/src/styles.css.
const STYLE = `
:root {
  color-scheme: light;
  --radius: 0.5rem;
  --background: oklch(0.99 0 0);
  --foreground: oklch(0.15 0.01 260);
  --card: oklch(1 0 0);
  --card-foreground: oklch(0.15 0.01 260);
  --primary: oklch(0.55 0.16 250);
  --primary-foreground: oklch(0.99 0 0);
  --secondary: oklch(0.96 0.005 260);
  --secondary-foreground: oklch(0.2 0.01 260);
  --muted: oklch(0.96 0.005 260);
  --muted-foreground: oklch(0.5 0.01 260);
  --destructive: oklch(0.58 0.2 25);
  --border: oklch(0.9 0.005 260);
  --ring: oklch(0.55 0.16 250);
  --success: oklch(0.6 0.15 150);
  --warning: oklch(0.72 0.15 75);
  --font-sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  --font-mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace;
}
:root.dark {
  color-scheme: dark;
  --background: oklch(0.13 0.005 260);
  --foreground: oklch(0.93 0.005 260);
  --card: oklch(0.16 0.006 260);
  --card-foreground: oklch(0.93 0.005 260);
  --primary: oklch(0.68 0.15 250);
  --primary-foreground: oklch(0.14 0.01 260);
  --secondary: oklch(0.21 0.008 260);
  --secondary-foreground: oklch(0.92 0.005 260);
  --muted: oklch(0.21 0.008 260);
  --muted-foreground: oklch(0.65 0.01 260);
  --destructive: oklch(0.65 0.2 25);
  --border: oklch(0.26 0.008 260);
  --ring: oklch(0.68 0.15 250);
  --success: oklch(0.7 0.15 150);
  --warning: oklch(0.78 0.14 75);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 24px 16px;
  background: var(--background);
  color: var(--foreground);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  font-feature-settings: "cv02", "cv03", "cv04", "cv11";
}
::selection { background: color-mix(in srgb, var(--primary) 25%, transparent); }
.shell { width: min(100%, 28rem); }
.brand { display: flex; flex-direction: column; align-items: center; gap: 2px; margin-bottom: 20px; text-align: center; }
.mark { width: 56px; height: 56px; margin-bottom: 4px; }
.brand-name { font-size: 14px; font-weight: 600; line-height: 1.2; }
.brand-sub { font-size: 11px; color: var(--muted-foreground); }
.card { border: 1px solid var(--border); border-radius: var(--radius); background: var(--card);
  color: var(--card-foreground); padding: 16px; }
h1 { margin: 0 0 4px; font-size: 16px; font-weight: 600; line-height: 1.3; letter-spacing: -0.01em; }
.detail { margin: 0; min-height: 36px; font-size: 12px; line-height: 1.5; color: var(--muted-foreground); }
.progress-row { display: flex; justify-content: space-between; align-items: center; gap: 12px;
  margin: 16px 0 6px; font-size: 12px; font-weight: 500; line-height: 1.3; }
#percent { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
.track { height: 8px; border-radius: 999px; background: var(--muted); overflow: hidden; }
.bar { height: 100%; width: 10%; border-radius: inherit; background: var(--primary);
  transition: width 500ms ease; position: relative; overflow: hidden; }
.bar[data-active="true"]::after { content: ""; position: absolute; inset: 0;
  background: linear-gradient(90deg, transparent, rgb(255 255 255 / 30%), transparent);
  animation: shimmer 1.8s linear infinite; }
@keyframes shimmer { from { transform: translateX(-100%); } to { transform: translateX(100%); } }
.steps { list-style: none; padding: 0; margin: 16px 0 0; display: grid; gap: 8px;
  font-size: 12px; line-height: 1.4; }
.step { display: flex; align-items: center; gap: 8px; color: var(--muted-foreground); }
.step-dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; opacity: 0.35; flex: none; }
.step[data-state="done"] { color: var(--foreground); }
.step[data-state="done"] .step-dot { opacity: 1; background: var(--success); }
.step[data-state="current"] { color: var(--primary); font-weight: 600; }
.step[data-state="current"] .step-dot { opacity: 1; background: var(--primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--primary) 20%, transparent); }
.status-line { display: flex; justify-content: space-between; align-items: center; gap: 12px;
  margin-top: 16px; color: var(--muted-foreground); font-size: 11px; }
.pill { display: inline-flex; align-items: center; gap: 6px; padding: 2px 6px;
  border-radius: calc(var(--radius) - 2px); background: var(--secondary); color: var(--secondary-foreground);
  font-family: var(--font-mono); font-size: 11px; font-weight: 500; line-height: 1.4; }
#elapsed { font-variant-numeric: tabular-nums; }
.notice { margin-top: 16px; padding: 10px 12px; border-radius: var(--radius);
  border: 1px solid var(--border); background: color-mix(in srgb, var(--muted) 40%, var(--card));
  color: var(--foreground); font-size: 12px; line-height: 1.5; }
.notice[data-tone="warn"] { border-color: color-mix(in srgb, var(--warning) 45%, transparent);
  background: color-mix(in srgb, var(--warning) 10%, transparent); color: var(--warning); }
.notice[data-tone="error"] { border-color: color-mix(in srgb, var(--destructive) 40%, transparent);
  background: color-mix(in srgb, var(--destructive) 10%, transparent); color: var(--destructive); }
.notice[data-tone="ok"] { border-color: color-mix(in srgb, var(--success) 40%, transparent);
  background: color-mix(in srgb, var(--success) 10%, transparent); color: var(--success); }
button { margin-top: 16px; width: 100%; height: 32px; padding: 0 12px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid transparent; border-radius: calc(var(--radius) - 2px);
  background: var(--primary); color: var(--primary-foreground);
  font: inherit; font-size: 14px; font-weight: 500; line-height: 1; cursor: pointer;
  box-shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05); transition: background-color 150ms ease; }
button:hover { background: color-mix(in srgb, var(--primary) 90%, transparent); }
button:focus-visible { outline: none; box-shadow: 0 0 0 3px color-mix(in srgb, var(--ring) 40%, transparent); }
@media (prefers-reduced-motion: reduce) {
  .bar { transition: none; }
  .bar::after { animation: none; }
  button { transition: none; }
}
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
<meta name="color-scheme" content="light dark">
<title>Updating Rackonte</title>
<link rel="icon" href="${RACKY_MARK_URI}">
<script>${THEME_SCRIPT}</script>
<style>${STYLE}</style>
</head>
<body>
<main class="shell">
  <header class="brand">
    <img class="mark" src="${RACKY_MARK_URI}" alt="" width="56" height="56">
    <div class="brand-name">Rackonte</div>
    <div class="brand-sub">Server maintenance</div>
  </header>
  <section class="card" aria-labelledby="title">
    <h1 id="title">Updating Rackonte</h1>
    <p id="detail" class="detail">Preparing maintenance session…</p>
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
    <div class="status-line">
      <span id="stage-pill" class="pill">Maintenance</span>
      <span id="elapsed"></span>
    </div>
    <div id="notice" class="notice" data-tone="info">The application is temporarily offline while the update runs. This page refreshes automatically.</div>
    <button id="retry" type="button">Reload page</button>
  </section>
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
