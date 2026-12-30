// Private panel for calendar bookings. Steve's existing Service Board only
// displays its eight workshop stages, so new Intake jobs are listed here.
const LOCAL_KEY = 'mechanic_token';

function headers() {
  return { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (localStorage.getItem(LOCAL_KEY) || '') };
}
async function api(url, options = {}) {
  const res = await fetch(url, { ...options, headers: headers() });
  if (!res.ok) throw new Error('Request failed (' + res.status + ')');
  return res.json();
}
function el(tag, text, css = '') {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  node.style.cssText = css;
  return node;
}
async function showPanel() {
  document.getElementById('calendar-bookings-panel')?.remove();
  const panel = el('div', null, 'position:fixed;inset:5% 4%;z-index:10000;background:#111827;color:#f9fafb;border:1px solid #475569;border-radius:12px;padding:18px;overflow:auto;max-width:900px;margin:auto;box-shadow:0 20px 50px #000a;');
  panel.id = 'calendar-bookings-panel';
  const bar = el('div', null, 'display:flex;justify-content:space-between;align-items:center;gap:12px;');
  bar.append(el('h2', 'Calendar bookings', 'margin:0;'));
  const close = el('button', 'Close');
  close.onclick = () => panel.remove();
  bar.append(close);
  panel.append(bar);
  document.body.append(panel);
  try {
    const rows = await api('/api/calendar-bookings');
    if (!rows.length) panel.append(el('p', 'No calendar bookings have synced yet.'));
    rows.sort((a, b) => Number(!!b.reviewReason) - Number(!!a.reviewReason));
    const labels = { repair: 'Repair', donation: 'Donation', pickup: 'Pickup', review: 'Unclear booking' };
    for (const row of rows) {
      const card = el('div', null, 'border-top:1px solid #374151;padding:12px 0;margin-top:10px;');
      const name = [row.firstName, row.lastName].filter(Boolean).join(' ') || 'Customer';
      const when = row.startAt ? new Date(row.startAt).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET' : '';
      card.append(el('strong', (labels[row.kind] || row.kind) + ' — ' + name));
      card.append(el('div', when + (row.activeJobId ? ' · Job #' + row.activeJobId : '') + (row.buildId && row.kind === 'donation' ? ' · Build #' + row.buildId : '')));
      card.append(el('div', row.status === 'cancelled' ? 'Cancelled' : (row.stage || 'Booked')));
      if (row.reviewReason) {
        card.append(el('div', 'Needs review: ' + row.reviewReason, 'color:#fcd34d;margin:6px 0;'));
        if (row.kind === 'review') card.append(el('div', 'To classify it, add [REPAIR], [PICKUP], or [DONATION] to the Google Calendar event title.'));
        card.append(action('Dismiss review', () => api('/api/calendar-bookings/' + encodeURIComponent(row.eventId) + '/review', { method: 'POST' })));
      }
      if (row.status === 'active' && row.kind === 'repair' && row.stage === 'Intake') {
        card.append(action('Bike received — move to Service Board', () => api('/api/jobs/' + row.activeJobId, {
          method: 'PUT', body: JSON.stringify({ stage: 'In the shop' })
        })));
      }
      if (row.status === 'active' && row.kind === 'donation' && row.stage === 'Intake') {
        card.append(action('Bike received', () => api('/api/jobs/' + row.activeJobId, {
          method: 'PUT', body: JSON.stringify({ stage: 'Received' })
        })));
      }
      if (row.status === 'active' && row.kind === 'pickup' && row.stage === 'Intake') {
        card.append(action('Bike received — move to Service Board', () => api('/api/jobs/' + row.activeJobId, {
          method: 'PUT', body: JSON.stringify({ stage: 'In the shop' })
        })));
      }
      panel.append(card);
    }
  } catch (err) {
    panel.append(el('p', 'Could not load calendar bookings.'));
  }
}
function action(label, run) {
  const button = el('button', label, 'margin:8px 8px 0 0;');
  button.onclick = async () => {
    button.disabled = true;
    try { await run(); await showPanel(); }
    catch (err) { button.disabled = false; alert('Could not save the change.'); }
  };
  return button;
}

let builds = [], loaded = 0, loading = false;
async function decorateBuilds() {
  const heads = [...document.querySelectorAll('.build-card-name, .detail-title h2')];
  if (!heads.length) return;
  if (Date.now() - loaded > 5000 && !loading) {
    loading = true;
    loaded = Date.now();
    try { builds = (await api('/api/builds')).builds || []; }
    catch (_) { /* keep cached data */ }
    finally { loading = false; }
  }
  for (const head of heads) {
    let copy = head.cloneNode(true);
    copy.querySelectorAll('.done-badge,.calendar-build-tag').forEach(n => n.remove());
    const name = (copy.textContent || '').trim();
    const matches = builds.filter(b => b.name === name);
    const build = matches[matches.length - 1];
    const existing = head.querySelector('.calendar-build-tag');
    const label = build && Number(build.isDonated) === 1
      ? (Number(build.donationCancelled) === 1 ? 'Donated — cancelled' : 'Donated')
      : '';
    if (!label) { existing?.remove(); continue; }
    if (existing && existing.textContent === label) continue;
    existing?.remove();
    head.append(el('span', label, 'display:inline-block;margin-left:8px;padding:2px 8px;border-radius:999px;background:#065f46;color:white;font-size:12px;'));
    head.lastElementChild.className = 'calendar-build-tag';
    // Keep the displayed name unchanged for other scripts that read textContent.
    head.lastElementChild.textContent = '';
    head.lastElementChild.setAttribute('data-label', label);
  }
}

// Use a separate stylesheet so badge text is also available to assistive tech.
// The visible label is set through CSS content; aria-label provides its meaning.
const style = document.createElement('style');
style.textContent = '.calendar-build-tag::after{content:attr(data-label)}';
document.head.append(style);

const button = el('button', 'Calendar bookings', 'position:fixed;left:14px;bottom:14px;z-index:9998;padding:10px 14px;border:0;border-radius:999px;background:#334155;color:white;cursor:pointer;');
button.onclick = showPanel;

let timer;
function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    decorateBuilds().then(() => {
      document.querySelectorAll('.calendar-build-tag').forEach(tag => {
        tag.setAttribute('role', 'img');
        tag.setAttribute('aria-label', tag.getAttribute('data-label') || '');
      });
    });
  }, 150);
}
function mount() {
  document.body.append(button);
  new MutationObserver(schedule).observe(document.getElementById('root') || document.body, { childList: true, subtree: true });
  schedule();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
else mount();
