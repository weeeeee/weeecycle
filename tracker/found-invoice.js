// Manual Found Invoice Entry for Bookkeeping & Reconciliation
// Found (found.com) does not provide a public API, webhooks, or Zapier connector,
// so this module lets the mechanic record entire Found invoices (including the exact
// final price charged) directly into the Weeecycle Bookkeeping & Invoices database.

const API_BASE = '/api';
const REOPEN_KEY = 'weeecycle_reopen_bookkeeping';
const REOPEN_BUILD_KEY = 'weeecycle_reopen_build';

function authHeaders() {
    return {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localStorage.getItem('mechanic_token') || ''}`,
    };
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function parseFoundNotes(notes) {
    const raw = String(notes || '');
    const m = /^\[Found(?:\s+#([^\]]+))?\]\s*/i.exec(raw);
    if (!m) return { isFound: false, ref: '', cleanNotes: raw };
    return {
        isFound: true,
        ref: (m[1] || '').trim(),
        cleanNotes: raw.slice(m[0].length).trim(),
    };
}

function formatFoundNotes(ref, cleanNotes) {
    const cleanRef = String(ref || '').trim().replace(/[\[\]]/g, '');
    const tag = cleanRef ? `[Found #${cleanRef}]` : '[Found]';
    const body = String(cleanNotes || '').trim();
    return body ? `${tag} ${body}` : tag;
}

let modalEl = null;
let state = {
    customers: [],
    invoices: [],
    editingId: null,
    newCustomerMode: false,
    manualTotalEdited: false,
    items: [{ description: '', taxable: false, quantity: 1, price: '' }],
    banner: null,
};

async function fetchJson(url, options = {}) {
    const res = await fetch(url, {
        ...options,
        headers: { ...authHeaders(), ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
}

async function loadData() {
    const [customers, invoices] = await Promise.all([
        fetchJson(`${API_BASE}/customers`),
        fetchJson(`${API_BASE}/invoices`),
    ]);
    state.customers = Array.isArray(customers)
        ? customers.sort((a, b) =>
              `${a.firstName} ${a.lastName}`.localeCompare(`${b.firstName} ${b.lastName}`)
          )
        : [];
    state.invoices = Array.isArray(invoices) ? invoices : [];
}

function getCustomerName(customerId) {
    const c = state.customers.find((x) => Number(x.id) === Number(customerId));
    return c ? `${c.firstName || ''} ${c.lastName || ''}`.trim() : `Customer #${customerId}`;
}

function ensureModalStyles() {
    if (document.getElementById('found-invoice-styles')) return;
    const style = document.createElement('style');
    style.id = 'found-invoice-styles';
    style.textContent = `
        #found-invoice-modal {
            position: fixed;
            inset: 0;
            z-index: 9999;
            background: rgba(0, 0, 0, 0.72);
            display: flex;
            align-items: flex-start;
            justify-content: center;
            padding: 1.5rem 1rem;
            overflow-y: auto;
        }
        .fi-dialog {
            width: 100%;
            max-width: 920px;
            background: var(--bg-card, #111827);
            color: var(--text-main, #f9fafb);
            border: 1px solid var(--border, #374151);
            border-radius: 1rem;
            padding: 1.5rem;
            box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.55);
        }
        .fi-header {
            display: flex;
            justify-content: space-between;
            align-items: flex-start;
            gap: 1rem;
            padding-bottom: 1rem;
            border-bottom: 1px solid var(--border, #374151);
            margin-bottom: 1.25rem;
        }
        .fi-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
            gap: 0.85rem;
            margin-bottom: 1rem;
        }
        .fi-field label {
            display: block;
            font-size: 0.75rem;
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.05em;
            color: var(--text-muted, #9ca3af);
            margin-bottom: 0.35rem;
        }
        .fi-field input, .fi-field select, .fi-field textarea {
            width: 100%;
            padding: 0.55rem 0.75rem;
            border-radius: 0.45rem;
            border: 1px solid var(--border, #374151);
            background: var(--bg-input, rgba(255,255,255,0.04));
            color: var(--text-main, #f9fafb);
            font-size: 0.9rem;
            box-sizing: border-box;
        }
        .fi-items-table {
            width: 100%;
            border-collapse: collapse;
            margin-bottom: 0.75rem;
        }
        .fi-items-table th {
            text-align: left;
            font-size: 0.72rem;
            text-transform: uppercase;
            letter-spacing: 0.05em;
            color: var(--text-muted, #9ca3af);
            padding: 0.4rem 0.35rem;
            border-bottom: 1px solid var(--border, #374151);
        }
        .fi-items-table td {
            padding: 0.4rem 0.35rem;
            vertical-align: middle;
        }
        .fi-items-table input, .fi-items-table select {
            width: 100%;
            padding: 0.45rem 0.55rem;
            border-radius: 0.4rem;
            border: 1px solid var(--border, #374151);
            background: var(--bg-input, rgba(255,255,255,0.04));
            color: var(--text-main, #f9fafb);
            font-size: 0.85rem;
            box-sizing: border-box;
        }
        .fi-totals-box {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
            gap: 0.85rem;
            padding: 1rem;
            border-radius: 0.65rem;
            border: 1px solid var(--border, #374151);
            background: rgba(255, 255, 255, 0.02);
            margin: 1rem 0;
        }
        .fi-final-price input {
            border-color: var(--accent, #22c55e) !important;
            font-weight: 700;
            font-size: 1.05rem !important;
        }
        .fi-banner {
            padding: 0.65rem 0.9rem;
            border-radius: 0.5rem;
            margin-bottom: 1rem;
            font-size: 0.88rem;
            font-weight: 600;
        }
        .fi-banner-ok {
            background: rgba(34, 197, 94, 0.14);
            border: 1px solid rgba(34, 197, 94, 0.4);
            color: #4ade80;
        }
        .fi-banner-err {
            background: rgba(239, 68, 68, 0.14);
            border: 1px solid rgba(239, 68, 68, 0.4);
            color: #f87171;
        }
        .fi-list-row {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 1rem;
            flex-wrap: wrap;
            padding: 0.75rem 0.9rem;
            border: 1px solid var(--border, #374151);
            border-radius: 0.6rem;
            margin-bottom: 0.55rem;
        }
    `;
    document.head.appendChild(style);
}

function recalcTotalsFromItems() {
    if (!modalEl) return;
    let subtotal = 0;
    state.items.forEach((item, idx) => {
        const qty = Math.max(1, parseFloat(item.quantity) || 1);
        const price = parseFloat(item.price) || 0;
        const lineTotal = qty * price;
        subtotal += lineTotal;
        const cell = modalEl.querySelector(`[data-line-total="${idx}"]`);
        if (cell) cell.textContent = `$${lineTotal.toFixed(2)}`;
    });

    const subInput = modalEl.querySelector('#fi-subtotal');
    const taxInput = modalEl.querySelector('#fi-tax');
    const discInput = modalEl.querySelector('#fi-discount');
    const totalInput = modalEl.querySelector('#fi-total');

    if (subInput && state.items.some((i) => i.description.trim() || parseFloat(i.price) > 0)) {
        subInput.value = subtotal.toFixed(2);
    }

    if (!state.manualTotalEdited && totalInput) {
        const s = parseFloat(subInput?.value) || 0;
        const t = parseFloat(taxInput?.value) || 0;
        const d = parseFloat(discInput?.value) || 0;
        totalInput.value = Math.max(0, s + t - d).toFixed(2);
    }
}

function renderItemsRows() {
    const tbody = modalEl?.querySelector('#fi-items-body');
    if (!tbody) return;
    tbody.innerHTML = state.items
        .map(
            (item, idx) => `
        <tr>
            <td><input type="text" data-item-field="description" data-idx="${idx}" value="${escapeHtml(item.description)}" placeholder="e.g. Tune-Up, Brake Bleed, Cassette"></td>
            <td style="width:105px;">
                <select data-item-field="taxable" data-idx="${idx}">
                    <option value="false" ${!item.taxable ? 'selected' : ''}>Labor</option>
                    <option value="true" ${item.taxable ? 'selected' : ''}>Part</option>
                </select>
            </td>
            <td style="width:72px;"><input type="number" min="1" step="1" data-item-field="quantity" data-idx="${idx}" value="${escapeHtml(item.quantity)}"></td>
            <td style="width:105px;"><input type="number" min="0" step="0.01" data-item-field="price" data-idx="${idx}" value="${escapeHtml(item.price)}" placeholder="0.00"></td>
            <td style="width:85px;font-weight:600;text-align:right;" data-line-total="${idx}">$${((parseFloat(item.quantity) || 1) * (parseFloat(item.price) || 0)).toFixed(2)}</td>
            <td style="width:36px;text-align:center;">
                <button type="button" class="btn" data-remove-item="${idx}" title="Remove item" style="padding:0.25rem 0.5rem;">&times;</button>
            </td>
        </tr>`
        )
        .join('');

    tbody.querySelectorAll('[data-item-field]').forEach((el) => {
        el.addEventListener('input', (e) => {
            const idx = Number(e.target.dataset.idx);
            const field = e.target.dataset.itemField;
            if (field === 'taxable') {
                state.items[idx].taxable = e.target.value === 'true';
            } else {
                state.items[idx][field] = e.target.value;
            }
            recalcTotalsFromItems();
        });
    });

    tbody.querySelectorAll('[data-remove-item]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const idx = Number(btn.dataset.removeItem);
            if (state.items.length === 1) {
                state.items[0] = { description: '', taxable: false, quantity: 1, price: '' };
            } else {
                state.items.splice(idx, 1);
            }
            renderItemsRows();
            recalcTotalsFromItems();
        });
    });
}

function renderFoundList() {
    const listEl = modalEl?.querySelector('#fi-history-list');
    if (!listEl) return;
    const foundInvoices = state.invoices.filter((inv) => parseFoundNotes(inv.notes).isFound);
    if (foundInvoices.length === 0) {
        listEl.innerHTML = `<p style="color:var(--text-muted);font-style:italic;margin:0.5rem 0 0;">No Found invoices recorded yet.</p>`;
        return;
    }

    listEl.innerHTML = foundInvoices
        .map((inv) => {
            const { ref, cleanNotes } = parseFoundNotes(inv.notes);
            const items = Array.isArray(inv.items) ? inv.items : [];
            const summary = items.map((i) => i.description).filter(Boolean).join(', ') || 'No line items';
            return `
            <div class="fi-list-row">
                <div style="min-width:220px;flex:1;">
                    <div style="font-weight:700;font-size:0.95rem;">
                        ${escapeHtml(getCustomerName(inv.customerId))}
                        ${ref ? `<span style="font-size:0.75rem;color:var(--accent);margin-left:0.4rem;">Found #${escapeHtml(ref)}</span>` : ''}
                        <span class="status-badge" style="font-size:0.68rem;margin-left:0.4rem;">${escapeHtml(inv.status || 'Paid')}</span>
                    </div>
                    <div style="font-size:0.78rem;color:var(--text-muted);margin-top:0.2rem;">
                        ${escapeHtml(inv.issueDate || '')} &middot; ${escapeHtml(summary)}
                        ${cleanNotes ? ` &middot; <em>${escapeHtml(cleanNotes)}</em>` : ''}
                    </div>
                </div>
                <div style="display:flex;align-items:center;gap:0.6rem;">
                    <strong style="font-size:1.05rem;color:var(--accent);">$${(parseFloat(inv.total) || 0).toFixed(2)}</strong>
                    <button type="button" class="btn" data-edit-found="${inv.id}" style="padding:0.35rem 0.65rem;font-size:0.78rem;">Edit</button>
                    <button type="button" class="btn" data-del-found="${inv.id}" style="padding:0.35rem 0.65rem;font-size:0.78rem;color:#f87171;">Delete</button>
                </div>
            </div>`;
        })
        .join('');

    listEl.querySelectorAll('[data-edit-found]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const inv = state.invoices.find((x) => Number(x.id) === Number(btn.dataset.editFound));
            if (inv) populateFormForEdit(inv);
        });
    });

    listEl.querySelectorAll('[data-del-found]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const id = Number(btn.dataset.delFound);
            if (!confirm(`Delete Found invoice #${id}?`)) return;
            try {
                await fetchJson(`${API_BASE}/invoices/${id}`, { method: 'DELETE' });
                sessionStorage.setItem(REOPEN_KEY, 'found');
                window.location.reload();
            } catch (err) {
                state.banner = { type: 'err', text: err.message };
                renderBanner();
            }
        });
    });
}

function renderBanner() {
    const el = modalEl?.querySelector('#fi-banner');
    if (!el) return;
    if (!state.banner) {
        el.style.display = 'none';
        return;
    }
    el.style.display = 'block';
    el.className = `fi-banner ${state.banner.type === 'ok' ? 'fi-banner-ok' : 'fi-banner-err'}`;
    el.textContent = state.banner.text;
}

function populateFormForEdit(inv) {
    state.editingId = inv.id;
    state.manualTotalEdited = true;
    state.newCustomerMode = false;
    const { ref, cleanNotes } = parseFoundNotes(inv.notes);
    const items = Array.isArray(inv.items) && inv.items.length
        ? inv.items.map((i) => ({
              description: i.description || '',
              taxable: i.taxable !== false,
              quantity: i.quantity || 1,
              price: i.price ?? '',
          }))
        : [{ description: '', taxable: false, quantity: 1, price: '' }];
    state.items = items;

    modalEl.querySelector('#fi-form-title').textContent = `Edit Found Invoice (#${inv.id})`;
    modalEl.querySelector('#fi-customer').value = String(inv.customerId || '');
    modalEl.querySelector('#fi-new-customer-box').style.display = 'none';
    modalEl.querySelector('#fi-ref').value = ref;
    modalEl.querySelector('#fi-date').value = inv.issueDate || todayISO();
    modalEl.querySelector('#fi-status').value = inv.status || 'Paid';
    modalEl.querySelector('#fi-subtotal').value = (parseFloat(inv.subtotal) || 0).toFixed(2);
    modalEl.querySelector('#fi-tax').value = (parseFloat(inv.tax) || 0).toFixed(2);
    modalEl.querySelector('#fi-discount').value = (parseFloat(inv.discount) || 0).toFixed(2);
    modalEl.querySelector('#fi-total').value = (parseFloat(inv.total) || 0).toFixed(2);
    modalEl.querySelector('#fi-notes').value = cleanNotes;
    modalEl.querySelector('#fi-cancel-edit').style.display = 'inline-block';
    renderItemsRows();
    recalcTotalsFromItems();
    modalEl.scrollTo({ top: 0, behavior: 'smooth' });
}

function resetForm() {
    state.editingId = null;
    state.manualTotalEdited = false;
    state.items = [{ description: '', taxable: false, quantity: 1, price: '' }];
    if (!modalEl) return;
    modalEl.querySelector('#fi-form-title').textContent = 'Record Found Invoice';
    modalEl.querySelector('#fi-ref').value = '';
    modalEl.querySelector('#fi-date').value = todayISO();
    modalEl.querySelector('#fi-status').value = 'Paid';
    modalEl.querySelector('#fi-subtotal').value = '0.00';
    modalEl.querySelector('#fi-tax').value = '0.00';
    modalEl.querySelector('#fi-discount').value = '0.00';
    modalEl.querySelector('#fi-total').value = '0.00';
    modalEl.querySelector('#fi-notes').value = '';
    modalEl.querySelector('#fi-cancel-edit').style.display = 'none';
    renderItemsRows();
    recalcTotalsFromItems();
}

async function handleSave(e) {
    e.preventDefault();
    const saveBtn = modalEl.querySelector('#fi-save-btn');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving...';
    state.banner = null;
    renderBanner();

    try {
        let customerId = modalEl.querySelector('#fi-customer').value;
        if (state.newCustomerMode) {
            const firstName = modalEl.querySelector('#fi-nc-first').value.trim();
            const lastName = modalEl.querySelector('#fi-nc-last').value.trim() || '-';
            const phone = modalEl.querySelector('#fi-nc-phone').value.trim();
            const email = modalEl.querySelector('#fi-nc-email').value.trim();
            if (!firstName) throw new Error('Please enter the new customer first name.');
            const created = await fetchJson(`${API_BASE}/customers`, {
                method: 'POST',
                body: JSON.stringify({
                    firstName,
                    lastName,
                    phone,
                    email,
                    address: '',
                    city: '',
                    state: '',
                    zipCode: '',
                }),
            });
            customerId = created.id;
        }
        if (!customerId) throw new Error('Please select or create a customer.');

        const items = state.items
            .filter((i) => i.description.trim() || parseFloat(i.price) > 0)
            .map((i, idx) => {
                const qty = Math.max(1, parseInt(i.quantity, 10) || 1);
                const price = parseFloat(i.price) || 0;
                return {
                    id: `found-${Date.now()}-${idx}`,
                    description: i.description.trim() || 'Found Invoice Item',
                    taxable: !!i.taxable,
                    quantity: qty,
                    price,
                    total: +(qty * price).toFixed(2),
                };
            });

        const subtotal = parseFloat(modalEl.querySelector('#fi-subtotal').value) || 0;
        const tax = parseFloat(modalEl.querySelector('#fi-tax').value) || 0;
        const discount = Math.max(0, parseFloat(modalEl.querySelector('#fi-discount').value) || 0);
        const total = parseFloat(modalEl.querySelector('#fi-total').value);
        if (Number.isNaN(total) || total < 0) {
            throw new Error('Please enter a valid Final Price charged in Found.');
        }

        const issueDate = modalEl.querySelector('#fi-date').value || todayISO();
        const status = modalEl.querySelector('#fi-status').value || 'Paid';
        const ref = modalEl.querySelector('#fi-ref').value;
        const cleanNotes = modalEl.querySelector('#fi-notes').value;

        const payload = {
            customerId: Number(customerId),
            type: 'invoice',
            status,
            issueDate,
            dueDate: issueDate,
            items,
            subtotal: +subtotal.toFixed(2),
            tax: +tax.toFixed(2),
            discount: +discount.toFixed(2),
            total: +total.toFixed(2),
            notes: formatFoundNotes(ref, cleanNotes),
        };

        if (state.editingId) {
            await fetchJson(`${API_BASE}/invoices/${state.editingId}`, {
                method: 'PUT',
                body: JSON.stringify(payload),
            });
        } else {
            await fetchJson(`${API_BASE}/invoices`, {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        }

        sessionStorage.setItem(REOPEN_KEY, 'found-saved');
        window.location.reload();
    } catch (err) {
        state.banner = { type: 'err', text: err.message };
        renderBanner();
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Found Invoice';
    }
}

async function openFoundModal(initialBanner = null) {
    ensureModalStyles();
    if (modalEl) modalEl.remove();

    state.banner = initialBanner;
    state.editingId = null;
    state.newCustomerMode = false;
    state.manualTotalEdited = false;
    state.items = [{ description: '', taxable: false, quantity: 1, price: '' }];

    modalEl = document.createElement('div');
    modalEl.id = 'found-invoice-modal';
    modalEl.innerHTML = `
        <div class="fi-dialog">
            <div class="fi-header">
                <div>
                    <h3 id="fi-form-title" style="margin:0;font-size:1.25rem;">📥 Record Found Invoice</h3>
                    <p style="margin:0.3rem 0 0;font-size:0.82rem;color:var(--text-muted);">
                        Found has no public API/connector. Enter your Found invoice line items and exact final price charged to sync it into Bookkeeping &amp; Revenue.
                    </p>
                </div>
                <button type="button" id="fi-close-btn" class="btn" style="padding:0.4rem 0.85rem;">Done / Close</button>
            </div>

            <div id="fi-banner" style="display:none;"></div>

            <form id="fi-form">
                <div class="fi-grid">
                    <div class="fi-field" style="grid-column: span 2;">
                        <div style="display:flex;justify-content:space-between;align-items:center;">
                            <label for="fi-customer">Customer</label>
                            <button type="button" id="fi-toggle-nc" class="btn" style="padding:0.15rem 0.5rem;font-size:0.72rem;margin-bottom:0.25rem;">+ New Customer</button>
                        </div>
                        <select id="fi-customer">
                            <option value="">Loading customers...</option>
                        </select>
                    </div>
                    <div class="fi-field">
                        <label for="fi-ref">Found Invoice # (Optional)</label>
                        <input id="fi-ref" type="text" placeholder="e.g. INV-1042">
                    </div>
                    <div class="fi-field">
                        <label for="fi-date">Issue Date</label>
                        <input id="fi-date" type="date" value="${todayISO()}">
                    </div>
                    <div class="fi-field">
                        <label for="fi-status">Status</label>
                        <select id="fi-status">
                            <option value="Paid" selected>Paid</option>
                            <option value="Sent">Sent</option>
                            <option value="Draft">Draft</option>
                        </select>
                    </div>
                </div>

                <div id="fi-new-customer-box" style="display:none;padding:0.85rem;border:1px dashed var(--border);border-radius:0.6rem;margin-bottom:1rem;">
                    <div style="font-size:0.78rem;font-weight:700;color:var(--accent);margin-bottom:0.5rem;">New Customer Details</div>
                    <div class="fi-grid" style="margin-bottom:0;">
                        <div class="fi-field"><label>First Name *</label><input id="fi-nc-first" type="text" placeholder="First name"></div>
                        <div class="fi-field"><label>Last Name</label><input id="fi-nc-last" type="text" placeholder="Last name"></div>
                        <div class="fi-field"><label>Phone</label><input id="fi-nc-phone" type="text" placeholder="859-555-0123"></div>
                        <div class="fi-field"><label>Email</label><input id="fi-nc-email" type="email" placeholder="customer@email.com"></div>
                    </div>
                </div>

                <div style="display:flex;justify-content:space-between;align-items:center;margin:0.75rem 0 0.4rem;">
                    <span style="font-size:0.78rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--text-muted);">Invoice Line Items</span>
                    <button type="button" id="fi-add-item" class="btn" style="padding:0.3rem 0.7rem;font-size:0.78rem;">+ Add Line Item</button>
                </div>
                <div style="overflow-x:auto;">
                    <table class="fi-items-table">
                        <thead>
                            <tr>
                                <th>Description</th>
                                <th>Type</th>
                                <th>Qty</th>
                                <th>Unit Price ($)</th>
                                <th style="text-align:right;">Line Total</th>
                                <th></th>
                            </tr>
                        </thead>
                        <tbody id="fi-items-body"></tbody>
                    </table>
                </div>

                <div class="fi-totals-box">
                    <div class="fi-field">
                        <label for="fi-subtotal">Subtotal ($)</label>
                        <input id="fi-subtotal" type="number" step="0.01" min="0" value="0.00">
                    </div>
                    <div class="fi-field">
                        <div style="display:flex;justify-content:space-between;align-items:center;">
                            <label for="fi-tax">Tax ($)</label>
                            <button type="button" id="fi-calc-tax" class="btn" style="padding:0.1rem 0.4rem;font-size:0.68rem;margin-bottom:0.2rem;" title="6% KY Sales Tax on Part items">6% Parts</button>
                        </div>
                        <input id="fi-tax" type="number" step="0.01" min="0" value="0.00">
                    </div>
                    <div class="fi-field">
                        <label for="fi-discount">Discount ($)</label>
                        <input id="fi-discount" type="number" step="0.01" min="0" value="0.00">
                    </div>
                    <div class="fi-field fi-final-price">
                        <div style="display:flex;justify-content:space-between;align-items:center;">
                            <label for="fi-total" style="color:var(--accent);">Final Price / Override Total ($)</label>
                            <button type="button" id="fi-auto-total" class="btn" style="padding:0.1rem 0.4rem;font-size:0.68rem;margin-bottom:0.2rem;" title="Recalculate from Subtotal + Tax - Discount">Auto</button>
                        </div>
                        <input id="fi-total" type="number" step="0.01" min="0" value="0.00" required title="Type the exact final price charged in Found">
                        <div style="font-size:0.7rem;color:var(--text-muted);margin-top:0.25rem;">Type any amount here to override the calculated total.</div>
                    </div>
                </div>

                <div class="fi-field" style="margin-bottom:1rem;">
                    <label for="fi-notes">Notes (Optional)</label>
                    <input id="fi-notes" type="text" placeholder="e.g. Paid via Found card/ACH, extra details...">
                </div>

                <div style="display:flex;gap:0.6rem;align-items:center;flex-wrap:wrap;">
                    <button type="submit" id="fi-save-btn" class="btn btn-primary" style="padding:0.6rem 1.25rem;">Save Found Invoice</button>
                    <button type="button" id="fi-cancel-edit" class="btn" style="display:none;padding:0.6rem 1rem;">Cancel Edit</button>
                </div>
            </form>

            <div style="margin-top:1.75rem;padding-top:1.25rem;border-top:1px solid var(--border);">
                <h4 style="margin:0 0 0.75rem 0;font-size:1rem;">Recorded Found Invoices</h4>
                <div id="fi-history-list"><p style="color:var(--text-muted);">Loading...</p></div>
            </div>
        </div>
    `;

    document.body.appendChild(modalEl);
    renderBanner();
    renderItemsRows();

    modalEl.addEventListener('click', (e) => {
        if (e.target === modalEl) modalEl.remove();
    });
    modalEl.querySelector('#fi-close-btn').addEventListener('click', () => modalEl.remove());

    modalEl.querySelector('#fi-toggle-nc').addEventListener('click', () => {
        state.newCustomerMode = !state.newCustomerMode;
        modalEl.querySelector('#fi-new-customer-box').style.display = state.newCustomerMode ? 'block' : 'none';
        modalEl.querySelector('#fi-customer').disabled = state.newCustomerMode;
    });

    modalEl.querySelector('#fi-add-item').addEventListener('click', () => {
        state.items.push({ description: '', taxable: false, quantity: 1, price: '' });
        renderItemsRows();
    });

    ['#fi-subtotal', '#fi-tax', '#fi-discount'].forEach((sel) => {
        modalEl.querySelector(sel).addEventListener('input', () => {
            if (!state.manualTotalEdited) {
                const s = parseFloat(modalEl.querySelector('#fi-subtotal').value) || 0;
                const t = parseFloat(modalEl.querySelector('#fi-tax').value) || 0;
                const d = parseFloat(modalEl.querySelector('#fi-discount').value) || 0;
                modalEl.querySelector('#fi-total').value = Math.max(0, s + t - d).toFixed(2);
            }
        });
    });

    modalEl.querySelector('#fi-total').addEventListener('input', () => {
        state.manualTotalEdited = true;
    });

    modalEl.querySelector('#fi-auto-total').addEventListener('click', () => {
        state.manualTotalEdited = false;
        const s = parseFloat(modalEl.querySelector('#fi-subtotal').value) || 0;
        const t = parseFloat(modalEl.querySelector('#fi-tax').value) || 0;
        const d = parseFloat(modalEl.querySelector('#fi-discount').value) || 0;
        modalEl.querySelector('#fi-total').value = Math.max(0, s + t - d).toFixed(2);
    });

    modalEl.querySelector('#fi-calc-tax').addEventListener('click', () => {
        const partsTotal = state.items
            .filter((i) => i.taxable)
            .reduce((sum, i) => sum + (parseFloat(i.quantity) || 1) * (parseFloat(i.price) || 0), 0);
        modalEl.querySelector('#fi-tax').value = (partsTotal * 0.06).toFixed(2);
        if (!state.manualTotalEdited) {
            const s = parseFloat(modalEl.querySelector('#fi-subtotal').value) || 0;
            const d = parseFloat(modalEl.querySelector('#fi-discount').value) || 0;
            modalEl.querySelector('#fi-total').value = Math.max(0, s + partsTotal * 0.06 - d).toFixed(2);
        }
    });

    modalEl.querySelector('#fi-cancel-edit').addEventListener('click', resetForm);
    modalEl.querySelector('#fi-form').addEventListener('submit', handleSave);

    try {
        await loadData();
        const select = modalEl.querySelector('#fi-customer');
        select.innerHTML =
            `<option value="">— Choose a Customer —</option>` +
            state.customers
                .map(
                    (c) =>
                        `<option value="${c.id}">${escapeHtml(c.firstName)} ${escapeHtml(c.lastName)}${c.phone ? ` · ${escapeHtml(c.phone)}` : ''}</option>`
                )
                .join('');
        renderFoundList();
    } catch (err) {
        state.banner = { type: 'err', text: `Failed to load data: ${err.message}` };
        renderBanner();
    }
}

function injectBookkeepingButton() {
    // 1. Inject in Bookkeeping & Reconciliation sub-tab bar
    const buttons = Array.from(document.querySelectorAll('button.nav-tab'));
    const expensesBtn = buttons.find((b) => b.textContent.includes('Workshop Expenses'));
    if (expensesBtn && expensesBtn.parentElement && !expensesBtn.parentElement.querySelector('#found-invoices-tab-btn')) {
        const btn = document.createElement('button');
        btn.id = 'found-invoices-tab-btn';
        btn.type = 'button';
        btn.className = 'btn nav-tab';
        btn.textContent = '📥 Found Invoices';
        btn.addEventListener('click', () => openFoundModal());
        expensesBtn.parentElement.appendChild(btn);
    }

    // 2. Inject in Quotes & Invoices header action bar next to "+ Create New"
    const invoicesArea = document.querySelector('.invoices-area');
    if (invoicesArea && !invoicesArea.querySelector('#found-invoices-qi-btn')) {
        const createBtn = Array.from(invoicesArea.querySelectorAll('button')).find((b) =>
            b.textContent.includes('+ Create New')
        );
        if (createBtn && createBtn.parentElement) {
            const btn = document.createElement('button');
            btn.id = 'found-invoices-qi-btn';
            btn.type = 'button';
            btn.className = 'btn';
            btn.textContent = '📥 Record Found Invoice';
            btn.addEventListener('click', () => openFoundModal());
            createBtn.parentElement.insertBefore(btn, createBtn);
        }
    }
    // 3. Inject "Complete Remaining ($0.00)" on Bike Build detail pages when not visually complete
    const detailTitle = document.querySelector('.detail-title');
    const visualComplete = !!document.querySelector('.bike-visual-wrap.complete');
    if (detailTitle && !detailTitle.querySelector('#complete-remaining-btn') && (!detailTitle.querySelector('.done-badge') || !visualComplete)) {
        const heading = detailTitle.querySelector('h2');
        const btnRow = heading?.parentElement;
        if (heading && btnRow) {
            const btn = document.createElement('button');
            btn.id = 'complete-remaining-btn';
            btn.type = 'button';
            btn.className = 'btn btn-sm';
            btn.textContent = '✓ Complete Remaining ($0.00)';
            btn.title = 'Mark all planned components on this build as Installed at $0.00 so you only edit what needs replacement';
            btn.addEventListener('click', async () => {
                const buildName = heading.textContent.trim();
                btn.disabled = true;
                btn.textContent = 'Completing...';
                try {
                    const data = await fetchJson(`${API_BASE}/builds`);
                    const matches = (data.builds || []).filter((b) => b.name === buildName);
                    const build = matches[matches.length - 1];
                    if (!build) throw new Error('Could not find this build on the server.');
                    await fetchJson(`${API_BASE}/builds/${build.id}/complete-remaining`, { method: 'POST' });
                    sessionStorage.setItem(REOPEN_BUILD_KEY, buildName);
                    window.location.reload();
                } catch (err) {
                    alert(err.message);
                    btn.disabled = false;
                    btn.textContent = '✓ Complete Remaining ($0.00)';
                }
            });
            btnRow.appendChild(btn);
        }
    }
}

function handleReopenOnLoad() {
    const buildName = sessionStorage.getItem(REOPEN_BUILD_KEY);
    if (buildName) {
        sessionStorage.removeItem(REOPEN_BUILD_KEY);
        const tryOpenBuild = (attempts = 0) => {
            const card = Array.from(document.querySelectorAll('.build-card')).find((el) => {
                const h3 = el.querySelector('.build-card-name');
                return h3 && h3.textContent.replace(/Complete$/, '').trim() === buildName;
            });
            if (card) {
                card.click();
            } else if (attempts < 25) {
                setTimeout(() => tryOpenBuild(attempts + 1), 100);
            }
        };
        tryOpenBuild();
        return;
    }

    const mode = sessionStorage.getItem(REOPEN_KEY);
    if (!mode) return;
    sessionStorage.removeItem(REOPEN_KEY);

    const tryClick = (attempts = 0) => {
        const navBtn = Array.from(document.querySelectorAll('header nav button.nav-tab')).find((b) =>
            b.textContent.includes('Bookkeeping')
        );
        if (navBtn) {
            navBtn.click();
            setTimeout(() => {
                injectBookkeepingButton();
                if (mode === 'found-saved') {
                    openFoundModal({ type: 'ok', text: 'Found invoice saved and synced to Bookkeeping!' });
                } else if (mode === 'found') {
                    openFoundModal({ type: 'ok', text: 'Found invoice list updated.' });
                }
            }, 120);
        } else if (attempts < 25) {
            setTimeout(() => tryClick(attempts + 1), 100);
        }
    };
    tryClick();
}

const root = document.getElementById('root');
if (root) {
    const observer = new MutationObserver(() => injectBookkeepingButton());
    observer.observe(root, { childList: true, subtree: true });
    injectBookkeepingButton();
    handleReopenOnLoad();
}
