// Service Board <-> Work Order <-> Live Repair Status Connector for /tracker
// 1. Injects inline WC-XXXX code, Work Order badge/creator, and Live Status button onto every Service Board card
// 2. Opens an integrated Job Hub modal to fill/save linked Work Orders, download PDFs, sync Service Board stage,
//    update customer-facing Live Repair Status notes/ETAs, and copy share links or SMS texts in 1 click.

const API_BASE = '/api';
const PUBLIC_TRACK_BASE = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
    ? `${window.location.origin}/repair-status.html`
    : 'https://weeecycle.net/repair-status.html';

const STAGES = [
    'In the shop',
    'Inspection',
    'Approval',
    'Awaiting for parts',
    'Service',
    'Testing',
    'Waiting for pickup/deliver',
    'Complete',
];

const STAGE_COLORS = {
    'In the shop': '#6b7280',
    'Inspection': '#f59e0b',
    'Approval': '#3b82f6',
    'Awaiting for parts': '#ef4444',
    'Service': '#8b5cf6',
    'Testing': '#06b6d4',
    'Waiting for pickup/deliver': '#10b981',
    'Complete': '#14b8a6',
};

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

function todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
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

let modalEl = null;
let cachedJobs = [];
let cachedCustomers = [];
let cachedWorkOrders = [];
let cachedTemplates = null;
let lastFetchAt = 0;
let showCompleted = false;
let stageMutatedInModal = false;

async function refreshData(force = false) {
    const now = Date.now();
    if (!force && cachedJobs.length && now - lastFetchAt < 4000) return;
    try {
        const [jobs, customers, workOrders, templates] = await Promise.all([
            apiJson(`${API_BASE}/jobs`),
            apiJson(`${API_BASE}/customers`),
            apiJson(`${API_BASE}/work-orders`),
            cachedTemplates ? Promise.resolve(cachedTemplates) : apiJson(`${API_BASE}/work-order-templates`),
        ]);
        cachedJobs = Array.isArray(jobs)
            ? jobs.map(job => job.stage === 'Waiting for pickup' ? { ...job, stage: 'Waiting for pickup/deliver' } : job)
            : [];
        cachedCustomers = Array.isArray(customers) ? customers : [];
        cachedWorkOrders = Array.isArray(workOrders) ? workOrders : [];
        cachedTemplates = templates || null;
        lastFetchAt = Date.now();
    } catch (err) {
        console.warn('Repair connector refresh failed:', err.message);
    }
}

function getCustomer(customerId) {
    return cachedCustomers.find(c => Number(c.id) === Number(customerId)) || null;
}

function getWorkOrderForJob(job) {
    if (!job) return null;
    const direct = cachedWorkOrders.find(w => Number(w.jobId) === Number(job.id));
    if (direct) return direct;
    // Also match by woTag === job.trackingCode if manually entered
    if (job.trackingCode) {
        const codeUpper = String(job.trackingCode).toUpperCase();
        const byTag = cachedWorkOrders.find(w => String(w.data?.header?.woTag || '').trim().toUpperCase() === codeUpper);
        if (byTag) return byTag;
    }
    return null;
}

function countWorkOrderChecks(wo) {
    if (!wo || !cachedTemplates || !cachedTemplates[wo.edition]) return { done: 0, total: 0, rec: 0 };
    const tpl = cachedTemplates[wo.edition];
    let done = 0, total = 0, rec = 0;
    tpl.sections.forEach(sec => sec.items.forEach(it => {
        total++;
        const r = wo.data?.items?.[it.id] || {};
        if (r.pass || r.adjusted) done++;
        if (r.recommend) rec++;
    }));
    return { done, total, rec };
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

async function openWorkOrderPdf(woId) {
    try {
        const res = await fetch(`${API_BASE}/work-orders/${woId}/pdf`, {
            headers: { Authorization: `Bearer ${localStorage.getItem('mechanic_token') || ''}` }
        });
        if (!res.ok) throw new Error('Could not generate PDF');
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        window.open(url, '_blank', 'noopener');
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err) {
        alert(err.message);
    }
}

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
        #rc-floating-btn:hover { background: #e67300; transform: translateY(-2px); }

        /* Inline connector bar inside every Service Board .kanban-card */
        .rc-card-strip {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            padding: 7px 12px;
            background: rgba(255, 128, 0, 0.06);
            border-top: 1px dashed rgba(255, 128, 0, 0.25);
            font-family: system-ui, -apple-system, sans-serif;
        }
        .rc-card-code {
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            font-size: 11px;
            font-weight: 800;
            letter-spacing: 0.06em;
            color: #FF8000;
            background: rgba(255, 128, 0, 0.14);
            border: 1px solid rgba(255, 128, 0, 0.35);
            border-radius: 6px;
            padding: 2px 7px;
            cursor: pointer;
            transition: background 0.15s;
        }
        .rc-card-code:hover { background: rgba(255, 128, 0, 0.28); }
        .rc-card-actions { display: flex; align-items: center; gap: 5px; }
        .rc-mini-btn {
            font-size: 11px;
            font-weight: 700;
            border-radius: 6px;
            padding: 3px 8px;
            cursor: pointer;
            border: 1px solid #334155;
            background: #111827;
            color: #e2e8f0;
            transition: all 0.15s;
            white-space: nowrap;
        }
        .rc-mini-btn:hover { border-color: #FF8000; color: #fff; }
        .rc-mini-btn.linked {
            background: rgba(16, 185, 129, 0.16);
            border-color: rgba(16, 185, 129, 0.45);
            color: #34d399;
        }
        .rc-mini-btn.linked:hover { background: rgba(16, 185, 129, 0.28); color: #fff; }

        #rc-modal {
            position: fixed;
            inset: 0;
            z-index: 10000;
            background: rgba(5, 5, 17, 0.84);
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
            border: 1px solid rgba(255, 128, 0, 0.4);
            border-radius: 14px;
            width: 100%;
            max-width: 920px;
            max-height: 90vh;
            display: flex;
            flex-direction: column;
            box-shadow: 0 25px 60px rgba(0, 0, 0, 0.75);
            overflow: hidden;
        }
        #rc-header {
            padding: 16px 20px;
            border-bottom: 1px solid #1e293b;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            background: #070b1a;
        }
        #rc-tabs {
            display: flex;
            gap: 8px;
            padding: 10px 20px;
            border-bottom: 1px solid #1e293b;
            background: #090e21;
        }
        .rc-tab {
            padding: 7px 14px;
            border-radius: 8px;
            border: 1px solid #1e293b;
            background: #050817;
            color: #94a3b8;
            font-size: 13px;
            font-weight: 700;
            cursor: pointer;
            transition: all 0.15s;
        }
        .rc-tab.active {
            background: rgba(255, 128, 0, 0.16);
            border-color: #FF8000;
            color: #FF8000;
        }
        #rc-body {
            padding: 16px 20px;
            overflow-y: auto;
            flex: 1;
            display: flex;
            flex-direction: column;
            gap: 12px;
        }
        #rc-footer {
            padding: 12px 20px;
            border-top: 1px solid #1e293b;
            background: #070b1a;
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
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
            font-size: 15px;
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
            padding: 6px 12px;
            font-size: 12px;
            font-weight: 700;
            cursor: pointer;
            transition: background 0.15s, border-color 0.15s;
            display: inline-flex;
            align-items: center;
            gap: 5px;
        }
        .rc-btn:hover { background: #334155; border-color: #FF8000; }
        .rc-btn-primary { background: #FF8000; border-color: #FF8000; color: #fff; }
        .rc-btn-primary:hover { background: #e67300; }
        .rc-btn-emerald { background: #00b67a; border-color: #00b67a; color: #fff; }
        .rc-btn-emerald:hover { background: #009c68; }
        .rc-input, .rc-select, .rc-textarea {
            background: #050817;
            border: 1px solid #334155;
            color: #f8fafc;
            border-radius: 7px;
            padding: 7px 10px;
            font-size: 12.5px;
            width: 100%;
            box-sizing: border-box;
            font-family: inherit;
        }
        .rc-input:focus, .rc-select:focus, .rc-textarea:focus { outline: none; border-color: #FF8000; }
        .rc-wo-sec {
            background: #050817;
            border: 1px solid #1e293b;
            border-radius: 10px;
            padding: 12px 14px;
        }
        .rc-wo-sec-title {
            font-size: 12px;
            font-weight: 800;
            letter-spacing: 0.06em;
            text-transform: uppercase;
            color: #FF8000;
            margin-bottom: 10px;
            padding-bottom: 6px;
            border-bottom: 1px solid #1e293b;
        }
        .rc-wo-item {
            display: grid;
            grid-template-columns: 1.5fr auto 1.2fr;
            gap: 10px;
            align-items: center;
            padding: 7px 0;
            border-bottom: 1px solid rgba(30, 41, 59, 0.6);
        }
        .rc-wo-item:last-child { border-bottom: none; }
        .rc-check-pill {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            font-size: 11px;
            font-weight: 700;
            padding: 4px 8px;
            border-radius: 6px;
            border: 1px solid #334155;
            background: #0b1024;
            color: #94a3b8;
            cursor: pointer;
            user-select: none;
        }
        .rc-check-pill input { display: none; }
        .rc-check-pill.is-pass { background: rgba(16, 185, 129, 0.2); border-color: #10b981; color: #34d399; }
        .rc-check-pill.is-adj  { background: rgba(255, 128, 0, 0.2); border-color: #FF8000; color: #fb923c; }
        .rc-check-pill.is-rec  { background: rgba(245, 158, 11, 0.2); border-color: #f59e0b; color: #fbbf24; }
        .rc-toast {
            padding: 8px 12px;
            border-radius: 8px;
            font-size: 12.5px;
            font-weight: 600;
            background: rgba(16, 185, 129, 0.15);
            border: 1px solid rgba(16, 185, 129, 0.5);
            color: #34d399;
        }
        @media (max-width: 720px) {
            .rc-wo-item { grid-template-columns: 1fr; gap: 6px; }
        }
    `;
    document.head.appendChild(style);
}

// ── Inline Service Board Card Decoration ─────────────────────────────────────
let decorateTimer = null;
function scheduleDecorate() {
    if (decorateTimer) clearTimeout(decorateTimer);
    decorateTimer = setTimeout(decorateServiceBoard, 150);
}

async function decorateServiceBoard() {
    const wrapper = document.querySelector('.kanban-wrapper');
    if (!wrapper) return;

    await refreshData(false);
    if (!cachedJobs.length) return;

    const columns = wrapper.querySelectorAll('.kanban-column');
    columns.forEach(col => {
        const stageHeading = col.querySelector('h3');
        const stageName = stageHeading ? stageHeading.textContent.trim() : '';
        const cards = col.querySelectorAll('.kanban-card');
        const usedIds = new Set();

        cards.forEach(card => {
            const titleEl = card.querySelector('h4');
            const custEl = card.querySelector('p');
            const cardTitle = titleEl ? titleEl.textContent.trim() : '';
            const cardCust = custEl ? custEl.textContent.replace(/^👤\s*/, '').trim() : '';

            // Match card to its exact job record
            let job = cachedJobs.find(j => {
                if (usedIds.has(j.id)) return false;
                if (stageName && j.stage !== stageName) return false;
                if (String(j.title || '').trim() !== cardTitle) return false;
                const c = getCustomer(j.customerId);
                const cName = c ? `${c.firstName || ''} ${c.lastName || ''}`.trim() : 'Unknown Customer';
                return !cardCust || cName === cardCust;
            });
            if (!job) {
                job = cachedJobs.find(j => !usedIds.has(j.id) && String(j.title || '').trim() === cardTitle && (!stageName || j.stage === stageName));
            }
            if (!job) return;
            usedIds.add(job.id);

            const code = job.trackingCode || `JOB-${job.id}`;
            const wo = getWorkOrderForJob(job);
            const checks = wo ? countWorkOrderChecks(wo) : null;
            const sig = `${job.id}:${code}:${wo ? `${wo.id}:${checks.done}/${checks.total}` : 'none'}`;

            let strip = card.querySelector('.rc-card-strip');
            if (strip && strip.dataset.sig === sig) return;
            if (!strip) {
                strip = document.createElement('div');
                strip.className = 'rc-card-strip';
                card.appendChild(strip);
            }
            strip.dataset.sig = sig;

            const link = `${PUBLIC_TRACK_BASE}?code=${encodeURIComponent(code)}`;
            const woBtnLabel = wo
                ? `📝 WO ${checks.done}/${checks.total}`
                : '+ Work Order';

            strip.innerHTML = `
                <span class="rc-card-code" title="Click to copy Live Repair Status link">${esc(code)}</span>
                <div class="rc-card-actions">
                    <button type="button" class="rc-mini-btn rc-open-wo ${wo ? 'linked' : ''}" title="${wo ? 'Open linked Work Order checklist' : 'Create & link a Work Order for this job'}">${esc(woBtnLabel)}</button>
                    <button type="button" class="rc-mini-btn rc-open-live" title="Customer Live Status note, ETA & SMS">📡 Live</button>
                </div>
            `;

            strip.addEventListener('click', e => e.stopPropagation());
            strip.querySelector('.rc-card-code').addEventListener('click', e => {
                e.stopPropagation();
                copyText(link, e.currentTarget, 'Copied!');
            });
            strip.querySelector('.rc-open-wo').addEventListener('click', e => {
                e.stopPropagation();
                openJobHubModal(job.id, 'workorder');
            });
            strip.querySelector('.rc-open-live').addEventListener('click', e => {
                e.stopPropagation();
                openJobHubModal(job.id, 'status');
            });
        });
    });
}

// ── Close Modal (auto-reloads Kanban if stage changed so board reflects move) ─
function closeModal() {
    if (modalEl) {
        modalEl.remove();
        modalEl = null;
    }
    if (stageMutatedInModal) {
        stageMutatedInModal = false;
        window.location.reload();
    } else {
        refreshData(true).then(() => decorateServiceBoard());
    }
}

// ── Unified Job Hub Modal (Service Board <-> Work Order <-> Live Status) ─────
async function openJobHubModal(jobId, initialTab = 'workorder') {
    ensureStyles();
    if (modalEl) modalEl.remove();
    stageMutatedInModal = false;

    await refreshData(true);
    const job = cachedJobs.find(j => Number(j.id) === Number(jobId));
    if (!job) {
        alert('Job not found. Try refreshing the page.');
        return;
    }

    const cust = getCustomer(job.customerId);
    const fullName = cust ? `${cust.firstName || ''} ${cust.lastName || ''}`.trim() : `Customer #${job.customerId || ''}`;
    const firstName = cust?.firstName ? cust.firstName.trim() : 'there';
    const code = job.trackingCode || `JOB-${job.id}`;
    const liveUrl = `${PUBLIC_TRACK_BASE}?code=${encodeURIComponent(code)}`;

    let activeTab = initialTab;
    let currentWo = getWorkOrderForJob(job);

    modalEl = document.createElement('div');
    modalEl.id = 'rc-modal';
    modalEl.innerHTML = `
        <div id="rc-panel">
            <div id="rc-header">
                <div style="min-width:0;">
                    <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
                        <span class="rc-code-badge">${esc(code)}</span>
                        <strong style="font-size:17px;color:#fff;">${esc(fullName)}</strong>
                        <span style="color:#94a3b8;font-size:13px;">· ${esc(job.bikeModel || 'Customer Bike')}</span>
                    </div>
                    <div style="font-size:12px;color:#94a3b8;margin-top:4px;">${esc(job.title || '')}</div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
                    <a href="${esc(liveUrl)}" target="_blank" rel="noopener noreferrer" class="rc-btn" style="text-decoration:none;">Live Page ↗</a>
                    <button id="rc-close" class="rc-btn" style="font-size:14px;padding:5px 10px;">✕</button>
                </div>
            </div>
            <div id="rc-tabs">
                <button type="button" class="rc-tab" data-tab="workorder">📝 Work Order &amp; Checklist</button>
                <button type="button" class="rc-tab" data-tab="status">📡 Live Repair Status &amp; SMS</button>
                <button type="button" class="rc-tab" data-tab="all" style="margin-left:auto;">📋 All Jobs</button>
            </div>
            <div id="rc-body"></div>
            <div id="rc-footer"></div>
        </div>
    `;
    document.body.appendChild(modalEl);

    modalEl.addEventListener('click', e => { if (e.target === modalEl) closeModal(); });
    modalEl.querySelector('#rc-close').addEventListener('click', closeModal);
    modalEl.querySelectorAll('.rc-tab').forEach(t => {
        t.addEventListener('click', () => {
            if (t.dataset.tab === 'all') {
                openRepairCodesModal();
                return;
            }
            activeTab = t.dataset.tab;
            renderHubTab();
        });
    });

    function showBanner(msg) {
        const existing = modalEl.querySelector('.rc-toast');
        if (existing) existing.remove();
        const body = modalEl.querySelector('#rc-body');
        const div = document.createElement('div');
        div.className = 'rc-toast';
        div.textContent = msg;
        body.prepend(div);
        setTimeout(() => div.remove(), 3500);
    }

    function renderHubTab() {
        modalEl.querySelectorAll('.rc-tab').forEach(t => {
            t.classList.toggle('active', t.dataset.tab === activeTab);
        });
        if (activeTab === 'workorder') renderWorkOrderTab();
        else renderLiveStatusTab();
    }

    function renderWorkOrderTab() {
        const body = modalEl.querySelector('#rc-body');
        const footer = modalEl.querySelector('#rc-footer');

        if (!currentWo) {
            const unlinkedForCust = cachedWorkOrders.filter(w =>
                (!w.jobId || Number(w.jobId) === 0) &&
                job.customerId && Number(w.customerId) === Number(job.customerId)
            );
            const linkExistingHtml = unlinkedForCust.length ? `
                <div class="rc-job-card" style="margin-top:12px;">
                    <div style="font-size:12px;font-weight:700;text-transform:uppercase;color:#94a3b8;margin-bottom:8px;">
                        Or Link an Existing Work Order for ${esc(fullName)}
                    </div>
                    <div style="display:flex;gap:8px;align-items:center;">
                        <select id="rc-link-existing-sel" class="rc-select" style="flex:1;">
                            ${unlinkedForCust.map(w => `<option value="${w.id}">${esc(w.data?.header?.woTag || '#' + w.id)} — ${esc(w.edition.toUpperCase())} (${esc(w.data?.header?.bike || 'Bike')}, ${esc(w.data?.header?.date || '')})</option>`).join('')}
                        </select>
                        <button type="button" id="rc-link-existing-btn" class="rc-btn rc-btn-primary">Link Work Order</button>
                    </div>
                </div>` : '';

            body.innerHTML = `
                <div class="rc-job-card" style="text-align:center;padding:28px 20px;">
                    <div style="font-size:34px;margin-bottom:8px;">📝</div>
                    <div style="font-size:19px;font-weight:800;color:#fff;margin-bottom:6px;">Start a Linked Work Order</div>
                    <p style="font-size:13px;color:#94a3b8;max-width:520px;margin:0 auto 18px;line-height:1.5;">
                        Automatically fills in <strong style="color:#fff;">${esc(fullName)}</strong>,
                        <strong style="color:#fff;">${esc(job.bikeModel || 'Bike')}</strong>, and sets
                        <strong style="color:#FF8000;">WO / TAG # = ${esc(code)}</strong> so the checklist syncs live to
                        <strong style="color:#34d399;">Live Repair Status</strong> and prints with the matching code.
                    </p>
                    <label style="display:inline-flex;align-items:center;gap:8px;font-size:12.5px;color:#cbd5e1;margin-bottom:16px;cursor:pointer;">
                        <input type="checkbox" id="rc-advance-insp" ${job.stage === 'In the shop' ? 'checked' : ''} />
                        Also move Service Board card to <strong style="color:#f59e0b;">Inspection</strong>
                    </label>
                    <div style="display:flex;flex-wrap:wrap;justify-content:center;gap:12px;">
                        <button type="button" class="rc-btn rc-btn-primary rc-create-wo" data-edition="disc" style="padding:11px 22px;font-size:14px;">
                            + Disc Brake Work Order
                        </button>
                        <button type="button" class="rc-btn rc-btn-primary rc-create-wo" data-edition="rim" style="padding:11px 22px;font-size:14px;background:#3b82f6;border-color:#3b82f6;">
                            + Rim Brake Work Order
                        </button>
                    </div>
                </div>
                ${linkExistingHtml}
            `;
            footer.innerHTML = `<span style="font-size:12px;color:#94a3b8;">Service Board stage: <strong style="color:#fff;">${esc(job.stage)}</strong></span>`;

            body.querySelectorAll('.rc-create-wo').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const edition = btn.dataset.edition;
                    const advanceToInspection = !!body.querySelector('#rc-advance-insp')?.checked;
                    btn.disabled = true;
                    btn.textContent = 'Creating…';
                    try {
                        const res = await apiJson(`${API_BASE}/jobs/${job.id}/work-order`, {
                            method: 'POST',
                            body: JSON.stringify({ edition, advanceToInspection }),
                        });
                        currentWo = res.workOrder;
                        if (res.job && res.job.stage !== job.stage) {
                            job.stage = res.job.stage;
                            stageMutatedInModal = true;
                        }
                        await refreshData(true);
                        renderWorkOrderTab();
                        showBanner(`Created ${edition.toUpperCase()} Work Order linked to ${code}!`);
                    } catch (err) {
                        alert(err.message);
                        btn.disabled = false;
                        btn.textContent = `+ ${edition.toUpperCase()} Work Order`;
                    }
                });
            });

            const linkBtn = body.querySelector('#rc-link-existing-btn');
            if (linkBtn) {
                linkBtn.addEventListener('click', async () => {
                    const woId = body.querySelector('#rc-link-existing-sel').value;
                    const target = cachedWorkOrders.find(w => String(w.id) === String(woId));
                    if (!target) return;
                    linkBtn.disabled = true;
                    try {
                        const updatedData = JSON.parse(JSON.stringify(target.data || {}));
                        updatedData.header = updatedData.header || {};
                        if (!updatedData.header.woTag) updatedData.header.woTag = code;
                        currentWo = await apiJson(`${API_BASE}/work-orders/${target.id}`, {
                            method: 'PUT',
                            body: JSON.stringify({ customerId: job.customerId, jobId: job.id, data: updatedData }),
                        });
                        await refreshData(true);
                        renderWorkOrderTab();
                        showBanner(`Linked Work Order #${target.id} to ${code}!`);
                    } catch (err) {
                        alert(err.message);
                        linkBtn.disabled = false;
                    }
                });
            }
            return;
        }

        // Render full interactive Work Order checklist editor
        const tpl = cachedTemplates?.[currentWo.edition];
        if (!tpl) {
            body.innerHTML = `<div style="color:#f87171;">Could not load checklist template.</div>`;
            return;
        }

        const hdr = currentWo.data?.header || {};
        const items = currentWo.data?.items || {};
        const extraMetricKey = currentWo.edition === 'disc' ? 'rotorThickness' : 'tirePressure';
        const extraMetricLabel = currentWo.edition === 'disc' ? 'Rotor Thickness (F/R)' : 'Tire Pressure (F/R)';

        const sectionsHtml = tpl.sections.map(sec => `
            <div class="rc-wo-sec">
                <div class="rc-wo-sec-title">${esc(sec.title)}</div>
                ${sec.items.map(it => {
                    const r = items[it.id] || {};
                    return `
                        <div class="rc-wo-item" data-item-id="${esc(it.id)}">
                            <div>
                                <div style="font-size:13px;font-weight:700;color:#fff;">${esc(it.title)}</div>
                                <div style="font-size:11px;color:#94a3b8;">${esc(it.desc)}</div>
                            </div>
                            <div style="display:flex;gap:5px;flex-wrap:wrap;">
                                <label class="rc-check-pill ${r.pass ? 'is-pass' : ''}">
                                    <input type="checkbox" data-field="pass" ${r.pass ? 'checked' : ''} /> ✓ Pass
                                </label>
                                <label class="rc-check-pill ${r.adjusted ? 'is-adj' : ''}">
                                    <input type="checkbox" data-field="adjusted" ${r.adjusted ? 'checked' : ''} /> 🔧 Adj
                                </label>
                                <label class="rc-check-pill ${r.recommend ? 'is-rec' : ''}">
                                    <input type="checkbox" data-field="recommend" ${r.recommend ? 'checked' : ''} /> ⚠ Rec
                                </label>
                            </div>
                            <input type="text" class="rc-input" data-field="notes" placeholder="Item note (shown on live report)" value="${esc(r.notes || '')}" />
                        </div>
                    `;
                }).join('')}
            </div>
        `).join('');

        body.innerHTML = `
            <div class="rc-job-card">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
                    <span style="font-size:12px;font-weight:800;text-transform:uppercase;color:#34d399;">
                        ✓ Linked ${esc(tpl.editionLabel)} Work Order (#${currentWo.id}) · Live Sync Active
                    </span>
                    <button type="button" id="rc-wo-pdf" class="rc-btn">📄 Open / Print PDF</button>
                </div>
                <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:8px;">
                    <div>
                        <label style="display:block;font-size:10px;text-transform:uppercase;color:#94a3b8;margin-bottom:3px;">WO / Tag #</label>
                        <input id="wo-tag" class="rc-input" value="${esc(hdr.woTag || code)}" />
                    </div>
                    <div>
                        <label style="display:block;font-size:10px;text-transform:uppercase;color:#94a3b8;margin-bottom:3px;">Chain Wear (%)</label>
                        <input id="wo-chain" class="rc-input" placeholder="e.g. 0.25%" value="${esc(hdr.chainWear || '')}" />
                    </div>
                    <div>
                        <label style="display:block;font-size:10px;text-transform:uppercase;color:#94a3b8;margin-bottom:3px;">${esc(extraMetricLabel)}</label>
                        <input id="wo-metric" class="rc-input" placeholder="${currentWo.edition === 'disc' ? 'e.g. 1.75mm / 1.70mm' : 'e.g. 68 / 72 PSI'}" value="${esc(hdr[extraMetricKey] || '')}" />
                    </div>
                    <div>
                        <label style="display:block;font-size:10px;text-transform:uppercase;color:#94a3b8;margin-bottom:3px;">Serial #</label>
                        <input id="wo-serial" class="rc-input" value="${esc(hdr.serial || '')}" />
                    </div>
                    <div>
                        <label style="display:block;font-size:10px;text-transform:uppercase;color:#94a3b8;margin-bottom:3px;">Date Completed</label>
                        <input id="wo-completed" type="date" class="rc-input" value="${esc(currentWo.data?.dateCompleted || '')}" />
                    </div>
                </div>
            </div>
            ${sectionsHtml}
            <div class="rc-job-card">
                <label style="display:block;font-size:11px;font-weight:700;text-transform:uppercase;color:#FF8000;margin-bottom:5px;">
                    Work Order Remarks &amp; Recommendations (prints on PDF &amp; visible on Live Repair Status)
                </label>
                <textarea id="wo-remarks" class="rc-textarea" rows="3" placeholder="e.g. Drivetrain dialed, fresh sealant added. Rear tire has ~500 miles left.">${esc(currentWo.data?.remarks || '')}</textarea>
            </div>
        `;

        footer.innerHTML = `
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <label style="font-size:11px;text-transform:uppercase;color:#94a3b8;font-weight:700;">Service Board Stage:</label>
                <select id="wo-stage-sync" class="rc-select" style="width:auto;min-width:170px;">
                    ${STAGES.map(s => `<option value="${esc(s)}" ${s === job.stage ? 'selected' : ''}>${esc(s)}</option>`).join('')}
                </select>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <button type="button" id="wo-save-btn" class="rc-btn rc-btn-primary">💾 Save &amp; Sync Live Status</button>
                <button type="button" id="wo-ready-btn" class="rc-btn rc-btn-emerald">✅ Mark Ready for Pickup</button>
            </div>
        `;

        // Interactive pill highlight toggles
        body.querySelectorAll('.rc-check-pill input').forEach(cb => {
            cb.addEventListener('change', () => {
                const lbl = cb.closest('.rc-check-pill');
                const field = cb.dataset.field;
                lbl.classList.toggle(field === 'pass' ? 'is-pass' : field === 'adjusted' ? 'is-adj' : 'is-rec', cb.checked);
            });
        });

        body.querySelector('#rc-wo-pdf').addEventListener('click', () => openWorkOrderPdf(currentWo.id));

        async function collectAndSaveWorkOrder(overrideStage = null, stampToday = false) {
            const nextItems = {};
            body.querySelectorAll('.rc-wo-item').forEach(row => {
                const id = row.dataset.itemId;
                nextItems[id] = {
                    pass: !!row.querySelector('[data-field="pass"]').checked,
                    adjusted: !!row.querySelector('[data-field="adjusted"]').checked,
                    recommend: !!row.querySelector('[data-field="recommend"]').checked,
                    notes: row.querySelector('[data-field="notes"]').value.trim(),
                };
            });
            const nextHeader = {
                ...(currentWo.data?.header || {}),
                customer: currentWo.data?.header?.customer || fullName,
                bike: currentWo.data?.header?.bike || job.bikeModel || '',
                date: currentWo.data?.header?.date || todayISO(),
                tech: currentWo.data?.header?.tech || 'Steve',
                woTag: body.querySelector('#wo-tag').value.trim() || code,
                chainWear: body.querySelector('#wo-chain').value.trim(),
                serial: body.querySelector('#wo-serial').value.trim(),
                [extraMetricKey]: body.querySelector('#wo-metric').value.trim(),
            };
            const dateCompleted = stampToday ? todayISO() : body.querySelector('#wo-completed').value;
            const nextStage = overrideStage || footer.querySelector('#wo-stage-sync').value;
            const payload = {
                customerId: job.customerId || currentWo.customerId,
                jobId: job.id,
                syncStage: nextStage,
                data: {
                    header: nextHeader,
                    items: nextItems,
                    remarks: body.querySelector('#wo-remarks').value.trim(),
                    signature: currentWo.data?.signature || 'Steve',
                    dateCompleted,
                },
            };
            const saved = await apiJson(`${API_BASE}/work-orders/${currentWo.id}`, {
                method: 'PUT',
                body: JSON.stringify(payload),
            });
            currentWo = saved;
            if (nextStage !== job.stage) {
                job.stage = nextStage;
                stageMutatedInModal = true;
            }
            if (stampToday) body.querySelector('#wo-completed').value = dateCompleted;
            footer.querySelector('#wo-stage-sync').value = nextStage;
            await refreshData(true);
            return saved;
        }

        footer.querySelector('#wo-save-btn').addEventListener('click', async e => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Saving…';
            try {
                await collectAndSaveWorkOrder();
                showBanner('Work Order saved & synced to Service Board + Live Repair Status!');
            } catch (err) {
                alert(err.message);
            } finally {
                btn.disabled = false;
                btn.textContent = '💾 Save & Sync Live Status';
            }
        });

        footer.querySelector('#wo-ready-btn').addEventListener('click', async e => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Updating…';
            try {
                await collectAndSaveWorkOrder('Waiting for pickup/deliver', true);
                showBanner('Marked Complete & moved to "Waiting for pickup/deliver" — Live Repair Status is now GREEN!');
            } catch (err) {
                alert(err.message);
            } finally {
                btn.disabled = false;
                btn.textContent = '✅ Mark Ready for Pickup';
            }
        });
    }

    function renderLiveStatusTab() {
        const body = modalEl.querySelector('#rc-body');
        const footer = modalEl.querySelector('#rc-footer');
        const smsText = `Hi ${firstName}! Track your bike repair live at Weeecycle: ${liveUrl} (Code: ${code})`;

        body.innerHTML = `
            <div class="rc-job-card">
                <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px;">
                    <div>
                        <div style="font-size:11px;text-transform:uppercase;color:#94a3b8;font-weight:700;">Customer Tracking Code &amp; Link</div>
                        <div style="font-size:13px;color:#cbd5e1;margin-top:3px;word-break:break-all;">${esc(liveUrl)}</div>
                    </div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                        <button type="button" id="ls-copy-link" class="rc-btn">🔗 Copy Link</button>
                        <button type="button" id="ls-copy-sms" class="rc-btn rc-btn-primary">💬 Copy Ready SMS</button>
                    </div>
                </div>
                <div style="background:#0b1024;border:1px solid #1e293b;border-radius:8px;padding:10px 12px;font-size:12px;color:#94a3b8;">
                    <strong style="color:#cbd5e1;">SMS Preview:</strong> ${esc(smsText)}
                </div>
            </div>

            <div class="rc-job-card" style="display:flex;flex-direction:column;gap:12px;">
                <div>
                    <label style="display:block;font-size:11px;font-weight:700;text-transform:uppercase;color:#FF8000;margin-bottom:5px;">
                        Service Board Stage (Updates Live Status Immediately)
                    </label>
                    <select id="ls-stage" class="rc-select">
                        ${STAGES.map(s => `<option value="${esc(s)}" ${s === job.stage ? 'selected' : ''}>${esc(s)}</option>`).join('')}
                    </select>
                </div>
                <div>
                    <label style="display:block;font-size:11px;font-weight:700;text-transform:uppercase;color:#FF8000;margin-bottom:5px;">
                        Customer-Facing Status Note (Internal Job Notes Stay Private)
                    </label>
                    <textarea id="ls-note" class="rc-textarea" rows="3" placeholder="e.g. Waiting on Shimano chain delivery Thursday, or Ready for pickup tonight 6-8 PM!">${esc(job.publicNote || '')}</textarea>
                </div>
                <div>
                    <label style="display:block;font-size:11px;font-weight:700;text-transform:uppercase;color:#94a3b8;margin-bottom:5px;">
                        Estimated Ready (Optional)
                    </label>
                    <input id="ls-eta" class="rc-input" placeholder="e.g. Friday by 6:00 PM or Ready Now!" value="${esc(job.estimatedReady || '')}" />
                </div>
            </div>
        `;

        footer.innerHTML = `
            <span style="font-size:12px;color:#94a3b8;">
                ${currentWo ? `✓ Linked to ${esc(currentWo.edition.toUpperCase())} Work Order (#${currentWo.id})` : 'No Work Order linked yet — switch to the Work Order tab to start one.'}
            </span>
            <button type="button" id="ls-save-btn" class="rc-btn rc-btn-primary">💾 Save Live Status Update</button>
        `;

        body.querySelector('#ls-copy-link').addEventListener('click', e => copyText(liveUrl, e.currentTarget, 'Link Copied!'));
        body.querySelector('#ls-copy-sms').addEventListener('click', e => copyText(smsText, e.currentTarget, 'SMS Copied!'));

        footer.querySelector('#ls-save-btn').addEventListener('click', async e => {
            const btn = e.currentTarget;
            const stage = body.querySelector('#ls-stage').value;
            const publicNote = body.querySelector('#ls-note').value.trim();
            const estimatedReady = body.querySelector('#ls-eta').value.trim();
            btn.disabled = true;
            btn.textContent = 'Saving…';
            try {
                const updated = await apiJson(`${API_BASE}/jobs/${job.id}/public-status`, {
                    method: 'PUT',
                    body: JSON.stringify({ stage, publicNote, estimatedReady }),
                });
                if (updated.stage !== job.stage) stageMutatedInModal = true;
                job.stage = updated.stage;
                job.publicNote = updated.publicNote;
                job.estimatedReady = updated.estimatedReady;
                await refreshData(true);
                showBanner('Live Repair Status updated!');
            } catch (err) {
                alert(err.message);
            } finally {
                btn.disabled = false;
                btn.textContent = '💾 Save Live Status Update';
            }
        });
    }

    renderHubTab();
}

// ── All-Jobs Repair Codes & Work Orders Overview Modal ───────────────────────
async function openRepairCodesModal() {
    ensureStyles();
    if (modalEl) modalEl.remove();

    modalEl = document.createElement('div');
    modalEl.id = 'rc-modal';
    modalEl.innerHTML = `
        <div id="rc-panel">
            <div id="rc-header">
                <div>
                    <div style="font-size:18px;font-weight:800;color:#fff;letter-spacing:0.02em;">Service Board · Work Orders · Live Repair Status</div>
                    <div style="font-size:12px;color:#94a3b8;margin-top:2px;">Open any job's linked Work Order, sync its stage, or copy its Live Repair Status link/SMS.</div>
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

    await refreshData(true);
    renderJobCards();
}

function renderJobCards() {
    if (!modalEl) return;
    const body = modalEl.querySelector('#rc-body');
    const visible = cachedJobs.filter(j => STAGES.includes(j.stage) && (showCompleted || j.stage !== 'Complete'));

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
        const wo = getWorkOrderForJob(job);
        const checks = wo ? countWorkOrderChecks(wo) : null;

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
                        <button type="button" class="rc-btn ${wo ? 'rc-btn-emerald' : 'rc-btn-primary'} rc-open-hub-wo">
                            ${wo ? `📝 Work Order (${checks.done}/${checks.total})` : '+ Start Work Order'}
                        </button>
                        <button type="button" class="rc-btn rc-copy-link" data-copy="${esc(link)}">Copy Link</button>
                        <button type="button" class="rc-btn rc-copy-sms" data-copy="${esc(smsText)}">Copy SMS</button>
                        <a href="${esc(link)}" target="_blank" rel="noopener noreferrer" class="rc-btn" style="text-decoration:none;">Live ↗</a>
                        <button type="button" class="rc-btn rc-delete-job" title="Remove this job from Service Board &amp; Live Repair Status" style="color:#f87171;">🗑️</button>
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
        card.querySelector('.rc-open-hub-wo').addEventListener('click', () => openJobHubModal(jobId, 'workorder'));

        const deleteBtn = card.querySelector('.rc-delete-job');
        if (deleteBtn) {
            deleteBtn.addEventListener('click', async () => {
                const jobObj = cachedJobs.find(j => String(j.id) === String(jobId));
                const label = jobObj?.trackingCode || `#${jobId}`;
                if (!window.confirm(`Remove ${label} (${jobObj?.title || 'this job'}) from Service Board and Live Repair Status?`)) return;
                deleteBtn.disabled = true;
                try {
                    await apiJson(`${API_BASE}/jobs/${jobId}`, { method: 'DELETE' });
                    cachedJobs = cachedJobs.filter(j => String(j.id) !== String(jobId));
                    stageMutatedInModal = true;
                    renderJobCards();
                } catch (err) {
                    alert('Failed to delete job: ' + err.message);
                    deleteBtn.disabled = false;
                }
            });
        }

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

function mountConnector() {
    ensureStyles();
    if (!document.getElementById('rc-floating-btn')) {
        const btn = document.createElement('button');
        btn.id = 'rc-floating-btn';
        btn.type = 'button';
        btn.innerHTML = '<span>📡</span><span>Work Orders &amp; Live Status</span>';
        btn.title = 'Connect Service Board jobs, Work Orders, and Live Repair Status';
        btn.addEventListener('click', openRepairCodesModal);
        document.body.appendChild(btn);
    }

    const root = document.getElementById('root') || document.body;
    const observer = new MutationObserver(() => scheduleDecorate());
    observer.observe(root, { childList: true, subtree: true });
    scheduleDecorate();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountConnector);
} else {
    mountConnector();
}
