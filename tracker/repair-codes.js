// Live Repair Status Codes & Customer Update Helper for /tracker
// Gives the mechanic 1-click access to every job's WC-XXXX customer tracking code,
// shareable status link, ready-to-send SMS text, and optional customer-facing status note / ETA.

const API_BASE = '/api';
const PUBLIC_TRACK_BASE = 'https://weeecycle.net/repair-status.html';

function authHeaders() {
    return {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localStorage.getItem('mechanic_token') || ''}`,
    };
}

function esc(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function apiJson(url, options = {}) {
    const res = await fetch(url, {
        ...options,
        headers: { ...authHeaders(), ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
}

const STAGE_COLORS = {
    'In the shop': '#6b7280',
    'Inspection': '#f59e0b',
    'Approval': '#3b82f6',
    'Awaiting for parts': '#ef4444',
    'Service': '#8b5cf6',
    'Testing': '#06b6d4',
    'Waiting for pickup': '#10b981',
    'Complete': '#14b8a6',
};

let modalEl = null;
let cachedJobs = [];
let cachedCustomers = [];
let showCompleted = false;

function ensureStyles() {
    if (document.getElementById('repair-codes-styles')) return;
    const style = document.createElement('style');
    style.id = 'repair-codes-styles';
    style.textContent = `
        #rc-floating-btn {
            position: fixed;
            bottom: 20px;
            right: 20px;
            z-index: 9500;
            background: #FF8000;
            color: #fff;
            border: none;
            border-radius: 9999px;
            padding: 11px 18px;
            font-weight: 700;
            font-size: 13px;
            letter-spacing: 0.04em;
            text-transform: uppercase;
            cursor: pointer;
            box-shadow: 0 10px 25px rgba(255, 128, 0, 0.35);
            display: inline-flex;
            align-items: center;
            gap: 8px;
            transition: transform 0.15s, background 0.15s;
            font-family: system-ui, -apple-system, sans-serif;
        }
        #rc-floating-btn:hover {
            background: #e67300;
            transform: translateY(-2px);
        }
        #rc-modal {
            position: fixed;
            inset: 0;
            z-index: 10000;
            background: rgba(5, 5, 17, 0.82);
            backdrop-filter: blur(4px);
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 16px;
            font-family: system-ui, -apple-system, sans-serif;
        }
        #rc-panel {
            background: #0b1024;
            color: #e2e8f0;
            border: 1px solid rgba(255, 128, 0, 0.35);
            border-radius: 14px;
            width: 100%;
            max-width: 860px;
            max-height: 88vh;
            display: flex;
            flex-direction: column;
            box-shadow: 0 25px 60px rgba(0, 0, 0, 0.7);
            overflow: hidden;
        }
        #rc-header {
            padding: 16px 20px;
            border-bottom: 1px solid #1e293b;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
        }
        #rc-body {
            padding: 16px 20px;
            overflow-y: auto;
            flex: 1;
            display: flex;
            flex-direction: column;
            gap: 12px;
        }
        .rc-job-card {
            background: #050817;
            border: 1px solid #1e293b;
            border-radius: 10px;
            padding: 14px;
        }
        .rc-row {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
        }
        .rc-code-badge {
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            font-size: 16px;
            font-weight: 800;
            letter-spacing: 0.08em;
            color: #FF8000;
            background: rgba(255, 128, 0, 0.12);
            border: 1px solid rgba(255, 128, 0, 0.4);
            padding: 3px 10px;
            border-radius: 8px;
        }
        .rc-btn {
            background: #1e293b;
            color: #f8fafc;
            border: 1px solid #334155;
            border-radius: 7px;
            padding: 6px 11px;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
            transition: background 0.15s, border-color 0.15s;
        }
        .rc-btn:hover { background: #334155; border-color: #FF8000; }
        .rc-btn-primary {
            background: #FF8000;
            border-color: #FF8000;
            color: #fff;
        }
        .rc-btn-primary:hover { background: #e67300; }
        .rc-input {
            background: #0b1024;
            border: 1px solid #334155;
            color: #f8fafc;
            border-radius: 7px;
            padding: 7px 10px;
            font-size: 12px;
            width: 100%;
            box-sizing: border-box;
        }
        .rc-input:focus { outline: none; border-color: #FF8000; }
    `;
    document.head.appendChild(style);
}

function getCustomer(customerId) {
    return cachedCustomers.find(c => Number(c.id) === Number(customerId)) || null;
}

function copyText(text, btnEl, successLabel = 'Copied!') {
    const orig = btnEl.textContent;
    navigator.clipboard?.writeText(text).then(() => {
        btnEl.textContent = successLabel;
        setTimeout(() => { btnEl.textContent = orig; }, 1600);
    }).catch(() => {
        window.prompt('Copy:', text);
    });
}

async function openRepairCodesModal() {
    ensureStyles();
    if (modalEl) modalEl.remove();

    modalEl = document.createElement('div');
    modalEl.id = 'rc-modal';
    modalEl.innerHTML = `
        <div id="rc-panel">
            <div id="rc-header">
                <div>
                    <div style="font-size:18px;font-weight:800;color:#fff;letter-spacing:0.02em;">Live Repair Tracking Codes</div>
                    <div style="font-size:12px;color:#94a3b8;margin-top:2px;">Share a tracking link or update the customer-facing note (internal job notes stay private).</div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;">
                    <label style="font-size:12px;color:#cbd5e1;display:flex;align-items:center;gap:6px;cursor:pointer;">
                        <input type="checkbox" id="rc-show-complete" ${showCompleted ? 'checked' : ''} /> Show Completed
                    </label>
                    <button id="rc-close" class="rc-btn" style="font-size:14px;padding:5px 10px;">✕</button>
                </div>
            </div>
            <div id="rc-body">
                <div style="text-align:center;padding:30px;color:#94a3b8;">Loading Service Board jobs…</div>
            </div>
        </div>
    `;
    document.body.appendChild(modalEl);

    modalEl.addEventListener('click', e => { if (e.target === modalEl) closeModal(); });
    modalEl.querySelector('#rc-close').addEventListener('click', closeModal);
    modalEl.querySelector('#rc-show-complete').addEventListener('change', e => {
        showCompleted = e.target.checked;
        renderJobCards();
    });

    try {
        const [jobs, customers] = await Promise.all([
            apiJson(`${API_BASE}/jobs`),
            apiJson(`${API_BASE}/customers`),
        ]);
        cachedJobs = Array.isArray(jobs) ? jobs : [];
        cachedCustomers = Array.isArray(customers) ? customers : [];
        renderJobCards();
    } catch (err) {
        const body = modalEl.querySelector('#rc-body');
        if (body) body.innerHTML = `<div style="color:#f87171;padding:16px;">Error loading jobs: ${esc(err.message)}</div>`;
    }
}

function closeModal() {
    if (modalEl) {
        modalEl.remove();
        modalEl = null;
    }
}

function renderJobCards() {
    if (!modalEl) return;
    const body = modalEl.querySelector('#rc-body');
    const visible = cachedJobs.filter(j => showCompleted || j.stage !== 'Complete');

    if (!visible.length) {
        body.innerHTML = `<div style="text-align:center;padding:32px;color:#94a3b8;">No active repair jobs on the Service Board.</div>`;
        return;
    }

    body.innerHTML = visible.map(job => {
        const cust = getCustomer(job.customerId);
        const fullName = cust ? `${cust.firstName || ''} ${cust.lastName || ''}`.trim() : `Customer #${job.customerId || ''}`;
        const firstName = cust?.firstName ? cust.firstName.trim() : 'there';
        const code = job.trackingCode || `JOB-${job.id}`;
        const stageColor = STAGE_COLORS[job.stage] || '#64748b';
        const link = `${PUBLIC_TRACK_BASE}?code=${encodeURIComponent(code)}`;
        const smsText = `Hi ${firstName}! Track your bike repair live at Weeecycle: ${link} (Code: ${code})`;

        return `
            <div class="rc-job-card" data-job-id="${job.id}">
                <div class="rc-row" style="margin-bottom:8px;">
                    <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
                        <span class="rc-code-badge">${esc(code)}</span>
                        <span style="font-size:11px;font-weight:700;text-transform:uppercase;padding:3px 9px;border-radius:999px;background:${stageColor}22;color:${stageColor};border:1px solid ${stageColor}66;">
                            ${esc(job.stage || 'In the shop')}
                        </span>
                        <strong style="color:#fff;font-size:14px;">${esc(fullName)}</strong>
                        <span style="color:#94a3b8;font-size:13px;">· ${esc(job.bikeModel || 'Bike')}</span>
                    </div>
                    <div style="display:flex;flex-wrap:wrap;gap:6px;">
                        <button type="button" class="rc-btn rc-copy-link" data-copy="${esc(link)}">Copy Link</button>
                        <button type="button" class="rc-btn rc-copy-sms" data-copy="${esc(smsText)}">Copy SMS</button>
                        <a href="${esc(link)}" target="_blank" rel="noopener noreferrer" class="rc-btn" style="text-decoration:none;">Preview ↗</a>
                    </div>
                </div>
                <div style="font-size:12px;color:#94a3b8;margin-bottom:10px;">${esc(job.title || '')}</div>
                <div style="display:grid;grid-template-columns:1.8fr 1fr auto;gap:8px;align-items:center;">
                    <input type="text" class="rc-input rc-note-input" placeholder="Customer-facing status note (optional, visible on lookup page)"
                        value="${esc(job.publicNote || '')}" />
                    <input type="text" class="rc-input rc-eta-input" placeholder="Est. Ready (e.g. Fri 6 PM)"
                        value="${esc(job.estimatedReady || '')}" />
                    <button type="button" class="rc-btn rc-btn-primary rc-save-btn">Save Update</button>
                </div>
            </div>
        `;
    }).join('');

    body.querySelectorAll('.rc-copy-link').forEach(btn => {
        btn.addEventListener('click', () => copyText(btn.dataset.copy, btn, 'Link Copied!'));
    });
    body.querySelectorAll('.rc-copy-sms').forEach(btn => {
        btn.addEventListener('click', () => copyText(btn.dataset.copy, btn, 'SMS Copied!'));
    });
    body.querySelectorAll('.rc-job-card').forEach(card => {
        const jobId = card.dataset.jobId;
        const saveBtn = card.querySelector('.rc-save-btn');
        saveBtn.addEventListener('click', async () => {
            const publicNote = card.querySelector('.rc-note-input').value.trim();
            const estimatedReady = card.querySelector('.rc-eta-input').value.trim();
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving…';
            try {
                const updated = await apiJson(`${API_BASE}/jobs/${jobId}/public-status`, {
                    method: 'PUT',
                    body: JSON.stringify({ publicNote, estimatedReady }),
                });
                const idx = cachedJobs.findIndex(j => String(j.id) === String(jobId));
                if (idx !== -1) {
                    cachedJobs[idx].publicNote = updated.publicNote;
                    cachedJobs[idx].estimatedReady = updated.estimatedReady;
                    cachedJobs[idx].trackingCode = updated.trackingCode;
                }
                saveBtn.textContent = 'Saved ✓';
                setTimeout(() => { saveBtn.textContent = 'Save Update'; saveBtn.disabled = false; }, 1400);
            } catch (err) {
                alert('Failed to save update: ' + err.message);
                saveBtn.textContent = 'Save Update';
                saveBtn.disabled = false;
            }
        });
    });
}

function mountFloatingButton() {
    ensureStyles();
    if (document.getElementById('rc-floating-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'rc-floating-btn';
    btn.type = 'button';
    btn.innerHTML = '<span>📡</span><span>Repair Codes</span>';
    btn.title = 'View & share live customer repair tracking codes';
    btn.addEventListener('click', openRepairCodesModal);
    document.body.appendChild(btn);
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountFloatingButton);
} else {
    mountFloatingButton();
}
