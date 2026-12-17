// Customers CMS: badge every customer who has donated a bike.
// The tracker UI is a built bundle, so this script decorates the customer cards
// after they render, the same way the Service Board connector does.

const API_BASE = '/api';

function authHeaders() {
    return {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localStorage.getItem('mechanic_token') || ''}`,
    };
}

function normName(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function normPhone(value) {
    return String(value || '').replace(/\D/g, '');
}

let donorCache = [];
let allCustomersCache = [];
let lastFetchAt = 0;
let decorateTimer = null;
let decorating = false;
let decorateAgain = false;

function jobIsBikeDonation(job) {
    const blob = `${job?.title || ''}\n${job?.notes || ''}`.toLowerCase();
    return blob.includes('bike donation') || blob.includes('donate a bike') || blob.includes('donated a bike');
}

async function loadCustomers(force = false) {
    const now = Date.now();
    if (!force && allCustomersCache.length && now - lastFetchAt < 4000) return;
    const [custRes, jobRes] = await Promise.all([
        fetch(`${API_BASE}/customers`, { headers: authHeaders(), credentials: 'include' }),
        fetch(`${API_BASE}/jobs`, { headers: authHeaders(), credentials: 'include' }),
    ]);
    if (!custRes.ok) return;
    const rows = await custRes.json();
    allCustomersCache = Array.isArray(rows) ? rows : [];
    const donorIds = new Set(
        allCustomersCache.filter(c => Number(c.bikeDonor) === 1).map(c => Number(c.id))
    );
    if (jobRes.ok) {
        const jobs = await jobRes.json();
        if (Array.isArray(jobs)) {
            for (const job of jobs) {
                if (jobIsBikeDonation(job)) donorIds.add(Number(job.customerId));
            }
        }
    }
    donorCache = allCustomersCache.filter(c => donorIds.has(Number(c.id)));
    lastFetchAt = Date.now();
}

function cardIdentity(card) {
    const heading = card.querySelector('h3');
    const lines = [...card.querySelectorAll('p')].map(p => p.textContent.trim());
    const phoneLine = lines.find(line => line.startsWith('📞')) || '';
    const emailLine = lines.find(line => line.startsWith('✉️')) || '';
    return {
        name: normName(heading ? heading.textContent : ''),
        phone: normPhone(phoneLine.replace(/^📞\s*/, '')),
        email: emailLine.replace(/^✉️\s*/, '').trim().toLowerCase(),
    };
}

function matchDonor(card) {
    const idn = cardIdentity(card);
    if (!idn.name && !idn.phone && !idn.email) return null;

    if (idn.phone) {
        const byPhone = donorCache.filter(c => normPhone(c.phone) === idn.phone);
        if (byPhone.length) return byPhone[0];
    }
    if (idn.email) {
        const byEmail = donorCache.filter(c => String(c.email || '').trim().toLowerCase() === idn.email);
        if (byEmail.length) return byEmail[0];
    }
    const sameName = allCustomersCache.filter(c => normName(`${c.firstName || ''} ${c.lastName || ''}`) === idn.name);
    if (sameName.length === 1 && Number(sameName[0].bikeDonor) === 1) return sameName[0];
    return null;
}

function ensureStyles() {
    if (document.getElementById('donor-tag-styles')) return;
    const style = document.createElement('style');
    style.id = 'donor-tag-styles';
    style.textContent = `
        .donor-tag {
            display: inline-flex;
            align-items: center;
            gap: 0.3rem;
            margin: 0 0 0.55rem 0;
            padding: 0.18rem 0.6rem;
            border-radius: 999px;
            width: fit-content;
            font-size: 0.75rem;
            font-weight: 700;
            letter-spacing: 0.01em;
            color: #ecfdf5;
            background: #00b67a;
            line-height: 1.3;
        }
    `;
    document.head.appendChild(style);
}

function paintDonorTags() {
    const grid = document.querySelector('.customer-grid');
    if (!grid || !allCustomersCache.length) return;
    ensureStyles();
    grid.querySelectorAll('.build-card').forEach(card => {
        const donor = matchDonor(card);
        let tag = card.querySelector('.donor-tag');
        if (!donor) {
            if (tag) tag.remove();
            return;
        }
        if (tag) return;
        tag = document.createElement('div');
        tag.className = 'donor-tag';
        tag.textContent = '🚲 Donated a bike';
        const header = card.querySelector('h3')?.parentElement;
        if (header && header.parentElement) {
            header.parentElement.insertBefore(tag, header.nextSibling);
        }
    });
}

async function decorateCustomerCards() {
    if (decorating) {
        decorateAgain = true;
        return;
    }
    if (!document.querySelector('.customer-grid')) return;
    decorating = true;
    try {
        await loadCustomers(false);
        paintDonorTags();
    } catch (err) {
        console.warn('Bike donor tags failed to load customers:', err.message);
    } finally {
        decorating = false;
        if (decorateAgain) {
            decorateAgain = false;
            scheduleDecorate();
        }
    }
}

function cacheIsFresh() {
    return allCustomersCache.length > 0 && Date.now() - lastFetchAt < 4000;
}

function scheduleDecorate() {
    if (!document.querySelector('.customer-grid')) return;
    // Apply before the next paint once the customer list is already loaded.
    if (cacheIsFresh()) {
        paintDonorTags();
        return;
    }
    if (decorateTimer) clearTimeout(decorateTimer);
    decorateTimer = setTimeout(() => { decorateCustomerCards(); }, 30);
}

function mountDonorTags() {
    const root = document.getElementById('root') || document.body;
    const observer = new MutationObserver(() => scheduleDecorate());
    observer.observe(root, { childList: true, subtree: true });
    loadCustomers(true).then(() => scheduleDecorate()).catch(() => {});
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountDonorTags);
} else {
    mountDonorTags();
}
