// Bike Builds portal actions: "Complete Remaining ($0.00)" helper

const API_BASE = '/api';
const REOPEN_BUILD_KEY = 'weeecycle_reopen_build';

function authHeaders() {
    return {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localStorage.getItem('mechanic_token') || ''}`,
    };
}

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

function injectBuildActions() {
    // Inject "Complete Remaining ($0.00)" on Bike Build detail pages when not visually complete
    const detailTitle = document.querySelector('.detail-title');
    const visualComplete = !!document.querySelector('.bike-visual-wrap.complete');
    if (
        detailTitle &&
        !detailTitle.querySelector('#complete-remaining-btn') &&
        (!detailTitle.querySelector('.done-badge') || !visualComplete)
    ) {
        const heading = detailTitle.querySelector('h2');
        const btnRow = heading?.parentElement;
        if (heading && btnRow) {
            const btn = document.createElement('button');
            btn.id = 'complete-remaining-btn';
            btn.type = 'button';
            btn.className = 'btn btn-sm';
            btn.textContent = '✓ Complete Remaining ($0.00)';
            btn.title =
                'Mark all planned components on this build as Installed at $0.00 so you only edit what needs replacement';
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

function handleReopenBuildOnLoad() {
    const buildName = sessionStorage.getItem(REOPEN_BUILD_KEY);
    if (!buildName) return;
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
}

const root = document.getElementById('root');
if (root) {
    const observer = new MutationObserver(() => injectBuildActions());
    observer.observe(root, { childList: true, subtree: true });
    injectBuildActions();
    handleReopenBuildOnLoad();
}
