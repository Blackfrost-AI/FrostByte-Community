/**
 * FrostNet community home (P3) — the front page for local AI.
 *
 * Sections: operator news (pinned + announcements + public release notes),
 * recently shared recipes (with memory-fit badges), recipes from creators you
 * follow (signed-in, server graph), creator strip, app-update status, community
 * links, and the offline bundle seed card (kept from P0).
 *
 * Honesty rules:
 * - Hub unreachable → explicit error state + Retry; community links and
 *   Open Search always work (they need no hub).
 * - Signed-out follows are device-local and never sent anywhere; the opt-in
 *   "Add to my account" migration is the ONLY path from device list to server.
 * - All announcement/release bodies are plain text rendered via textContent
 *   or escaped interpolation — never innerHTML of server content.
 */
import { esc, fmtBytes } from './dom.js';
import { fitHint } from './hf-variants.js';

export function createFrostnetHome({ api, toast, getState, goTab, openRecipeInSearch, memoryBytes }) {
  let loaded = false;
  let loading = false;
  let migrateDismissed = false;
  let serverFollows = null; // null = unknown; [] = signed-in with empty graph
  let lastFeed = null;
  // Profile lookups are reviewed by the main process, so fetch each followed
  // creator once per session instead of re-requesting the whole strip on every
  // FrostNet-tab visit.
  const creatorProfiles = new Map();
  const creatorPending = new Set();
  const creatorCard = (key, profile, loading) => {
    if (!profile) return `<div class="fn-home-creator-card" data-creator-key="${esc(key)}"><strong>${esc(key.slice(0, 8))}…</strong><span class="hf-help">${loading ? 'Loading profile…' : 'profile unavailable'}</span></div>`;
    return `<div class="fn-home-creator-card" data-creator-key="${esc(key)}">
          <strong>${esc(profile.name)}</strong>${profile.verified ? ' <span class="fn-verified" title="Bound publisher key">✓</span>' : ''}
          <span class="hf-help">${profile.recipes} recipes · ${profile.followers} followers</span>
        </div>`;
  };

  // Every call goes through preload, which wraps main's result as { ok, data }.
  // Unwrap once here so callers never accidentally read the envelope as the
  // payload (recipes/creators/follows all appeared empty when that happened).
  function unwrap(result) {
    if (!result || result.ok !== true) {
      const error = new Error(result?.error || 'FrostNet is unreachable right now.');
      error.code = result?.code || 'hub_error';
      throw error;
    }
    return result.data;
  }

  const state = () => getState();
  const signedIn = () => Boolean(state().hubAccount?.signedIn);
  const localFollows = () => state().hubConfig?.follows || [];

  function setStatus(text, kind = 'hint') {
    const el = document.getElementById('fn-home-status');
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || '';
    el.className = `hf-help fn-home-status${kind === 'error' ? ' fn-home-error' : ''}`;
  }

  function recipeCard(row) {
    const creator = row.creator || {};
    const who = creator.handle ? `@${creator.handle}` : (creator.displayName || `${String(row.publisher || '').slice(0, 8)}…`);
    const verified = creator.verified ? ' <span class="fn-verified" title="Bound publisher key">✓</span>' : '';
    const bytes = Number(row.totalBytes || 0);
    const fit = bytes > 0 ? fitHint(bytes, memoryBytes()) : null;
    const fitBadge = fit ? `<span class="hf-tag fit-${esc(fit.level)}" title="${esc(fit.detail || fit.text)}">${esc(fit.text)}</span>` : '';
    return `<div class="fn-home-card" role="button" tabindex="0" data-home-recipe="${esc(row.id)}" data-home-pubkey="${esc(row.publisher || '')}">
      <div class="fn-home-card-title">${esc(row.title || row.id)}</div>
      <div class="fn-home-card-meta">
        <span class="fn-home-creator">${esc(who)}${verified}</span>
        ${row.kind ? `<span class="hf-tag">${esc(row.kind)}</span>` : ''}
        ${fitBadge}
        ${bytes > 0 ? `<span class="hf-help">${esc(fmtBytes(bytes))}</span>` : ''}
      </div>
      ${row.description ? `<p class="fn-home-card-desc">${esc(row.description)}</p>` : ''}
    </div>`;
  }

  function newsItem(item, kind) {
    const when = kind === 'release' ? (item.released || '') : String(item.publishedAt || '').slice(0, 10);
    const tag = kind === 'release' ? `v${item.version}` : (item.tag || '');
    return `<article class="fn-home-news-item${item.pinned ? ' fn-home-pinned' : ''}">
      <div class="fn-home-news-head">
        ${item.pinned ? '<span class="hf-tag">Pinned</span>' : ''}
        ${tag ? `<span class="hf-tag">${esc(tag)}</span>` : ''}
        <strong>${esc(item.title)}</strong>
        ${when ? `<span class="hf-help">${esc(when)}</span>` : ''}
      </div>
      <p class="fn-home-news-body">${esc(item.body)}</p>
    </article>`;
  }

  function renderNews(feed) {
    const section = document.getElementById('fn-home-news');
    const list = document.getElementById('fn-home-news-list');
    if (!section || !list) return;
    const items = [
      ...(feed.pinned || []).map(i => newsItem(i, 'announcement')),
      ...(feed.announcements || []).map(i => newsItem(i, 'announcement')),
      ...(feed.releases || []).map(i => newsItem(i, 'release')),
    ];
    section.hidden = items.length === 0;
    list.innerHTML = items.join('');
  }

  function renderRecent(feed) {
    const el = document.getElementById('fn-home-recent');
    if (!el) return;
    const rows = Array.isArray(feed.recipes) ? feed.recipes : [];
    el.innerHTML = rows.length
      ? rows.map(recipeCard).join('')
      : '<p class="hf-help">Nothing shared yet. Publish a recipe from Search → FrostNet and it will appear here.</p>';
  }

  async function renderFollowing() {
    const section = document.getElementById('fn-home-following');
    const list = document.getElementById('fn-home-following-list');
    if (!section || !list) return;
    if (!signedIn()) { section.hidden = true; return; }
    section.hidden = false;
    try {
      const feed = unwrap(await api.hubFeed({ following: true, limit: 10 }));
      const rows = Array.isArray(feed.recipes) ? feed.recipes : [];
      list.innerHTML = rows.length
        ? rows.map(recipeCard).join('')
        : '<p class="hf-help">No shares from creators you follow yet. Follow creators from Search → FrostNet.</p>';
    } catch (err) {
      list.innerHTML = `<p class="hf-help fn-home-error">Following feed unavailable: ${esc(err.message || err.code || 'error')}</p>`;
    }
  }

  async function renderCreators() {
    const el = document.getElementById('fn-home-creators');
    if (!el) return;
    const keys = signedIn() ? (serverFollows || []).map(f => f.pubkey) : localFollows();
    if (!keys.length) {
      el.innerHTML = `<p class="hf-help">${signedIn() ? 'Follow creators from Search to see them here.' : 'Follow creators from Search to see them here. Signed-out follows stay on this device.'}</p>`;
      return;
    }
    const shown = keys.slice(0, 8);
    const more = keys.length > shown.length ? `<p class="hf-help">+${keys.length - shown.length} more</p>` : '';
    const cached = shown.map((key) => creatorCard(key, creatorProfiles.get(key), true));
    el.innerHTML = cached.join('') + more;
    for (const key of shown) {
      if (creatorProfiles.has(key) || creatorPending.has(key)) continue;
      creatorPending.add(key);
      try {
        const data = unwrap(await api.hubCreator(key));
        const c = data.creator || data;
        const stats = data.stats || c.stats || {};
        const profile = {
          name: c.handle ? `@${c.handle}` : (c.displayName || `${key.slice(0, 8)}…`),
          verified: Boolean(c.verified),
          recipes: Number(stats.recipes || 0),
          followers: Number(stats.followers || 0),
        };
        creatorProfiles.set(key, profile);
        const node = el.querySelector(`[data-creator-key="${CSS.escape(key)}"]`);
        if (node) node.outerHTML = creatorCard(key, profile, false);
      } catch {
        const node = el.querySelector(`[data-creator-key="${CSS.escape(key)}"]`);
        if (node) node.outerHTML = creatorCard(key, null, false);
      } finally {
        creatorPending.delete(key);
      }
    }
  }

  // The home page reports the app-binary update status (the same metadata-only
  // checker as Settings → Updates). It is not the Plus/Pro component feed, so
  // nothing here is tier-gated.
  function renderUpdates() {
    const el = document.getElementById('fn-home-updates');
    if (!el) return;
    const update = state().updates || {};
    const latest = update.latest?.version;
    const line = update.status === 'available'
      ? `FrostByte ${latest} is available (you have ${update.current || 'this build'}).`
      : update.status === 'current'
        ? `FrostByte ${update.current || 'this build'} is the latest published build.`
        : update.status === 'ahead'
          ? `Your installed build ${update.current} is newer than the published build.`
          : update.status === 'unsupported'
            ? 'No published update for this platform yet.'
            : update.status === 'error'
              ? update.error || 'Could not check for updates.'
              : 'Check for the latest published build.';
    el.innerHTML = `<button class="btn sm" id="fn-home-check-update">Check for app updates</button>
      <p class="hf-help" id="fn-home-update-note">${esc(line)}</p>
      <p class="hf-help">Checking sends no model, file, or search information. The website sees ordinary connection information such as your IP address.</p>`;
    document.getElementById('fn-home-check-update')?.addEventListener('click', async () => {
      const btn = document.getElementById('fn-home-check-update');
      if (btn) btn.disabled = true;
      try {
        const result = await api.checkUpdates();
        if (result.ok) { state().updates = result.data; renderUpdates(); }
        else toast?.(result.error || 'Could not check for updates.', 'warn');
      } catch (err) {
        toast?.(`Update check failed: ${err.message || err.code || 'error'}`, 'warn');
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }

  function renderMigrateBanner() {
    const banner = document.getElementById('fn-home-migrate');
    const note = document.getElementById('fn-home-migrate-note');
    if (!banner || !note) return;
    const local = localFollows();
    const show = signedIn() && local.length > 0 && !migrateDismissed;
    banner.hidden = !show;
    if (show) note.textContent = `This device follows ${local.length} creator${local.length === 1 ? '' : 's'}. Add them to your account so they follow you across machines? Nothing is sent until you press the button.`;
  }

  async function refreshGraph() {
    if (!signedIn()) { serverFollows = null; return; }
    const result = await api.hubMeFollows();
    if (!result.ok) { serverFollows = serverFollows || []; return; }
    serverFollows = Array.isArray(result.data?.follows) ? result.data.follows : [];
  }

  function renderPreservationAndWire() {
    const pres = state().preservation || {};
    const wireEl = document.getElementById('fn-home-wire-list');
    if (wireEl) {
      const events = Array.isArray(pres.wireFeed) ? pres.wireFeed : [];
      wireEl.innerHTML = events.length
        ? events.slice(0, 12).map(ev => `<div class="fn-wire-row">
            <span class="hf-tag wire-${esc(ev.tier || 'neutral')}">${esc(ev.kind === 'orb' ? 'Orb' : ev.kind === 'rescued' ? 'Rescued' : ev.kind === 'attestation' ? 'Verified' : 'Seeding')}</span>
            <strong class="fn-wire-title">${esc(ev.title)}</strong>
            <span class="hf-help">${esc(ev.detail)}${ev.size > 0 ? ` · ${esc(fmtBytes(ev.size))}` : ''}</span>
          </div>`).join('')
        : '<p class="hf-help">No live swarm events yet. Share a verified model from My Models or join the AEON Orb index in Settings.</p>';
    }
    const impactEl = document.getElementById('fn-home-impact-body');
    if (impactEl) {
      const imp = pres.impact;
      if (!imp) {
        impactEl.innerHTML = '<p class="hf-help">Seed open-source weights to track your verifiable preservation impact.</p>';
      } else {
        impactEl.innerHTML = `<div class="fn-impact-card">
          <div class="fn-impact-rank"><span class="hf-tag fit-good">${esc(imp.rank)}</span> <strong>${esc(imp.totalBytesServedFormatted)} served</strong></div>
          <p class="hf-help">${imp.modelsKeptAlive} kept alive · ${imp.endangeredKeptAlive} endangered${imp.rescuedCount ? ` · ${imp.rescuedCount} rescued` : ''}</p>
          <p class="hf-help">${esc(pres.plan?.summary || '')}</p>
          <button class="btn sm" id="fn-copy-impact">Copy impact line</button>
        </div>`;
        document.getElementById('fn-copy-impact')?.addEventListener('click', async () => {
          try { if (await api.copyText(imp.shareableLine)) toast?.('Preservation impact copied.'); }
          catch { toast?.('Could not copy impact line.', 'error'); }
        });
      }
    }
  }

  async function load({ refresh = false } = {}) {
    renderPreservationAndWire();
    if (loading) return;
    loading = true;
    setStatus('Loading FrostNet…');
    try {
      await refreshGraph();
      const feed = unwrap(await api.hubFeed({ limit: 12, refresh }));
      lastFeed = feed;
      loaded = true;
      setStatus('');
      renderNews(feed);
      renderRecent(feed);
      await renderFollowing();
      await renderCreators();
      renderUpdates();
      renderMigrateBanner();
    } catch (err) {
      const code = err?.code || '';
      const msg = code === 'hub_not_configured'
        ? 'FrostNet needs its hub connection configured. Community links and Search still work.'
        : `FrostNet is unreachable right now (${err.message || code || 'network error'}). Community links and Search still work.`;
      setStatus(msg, 'error');
      const recent = document.getElementById('fn-home-recent');
      if (recent && !loaded) recent.innerHTML = `<p class="hf-help fn-home-error">${esc(msg)} <button class="btn sm" id="fn-home-retry">Retry</button></p>`;
      document.getElementById('fn-home-retry')?.addEventListener('click', () => load({ refresh: true }), { once: true });
      // Side sections that need no hub still render.
      await renderCreators().catch(() => {});
      renderUpdates();
      renderMigrateBanner();
    } finally {
      loading = false;
    }
  }

  function wire() {
    document.getElementById('fn-home-refresh')?.addEventListener('click', () => load({ refresh: true }));
    document.getElementById('hub-coming-search')?.addEventListener('click', () => goTab('hf'));
    document.getElementById('fn-home-migrate-btn')?.addEventListener('click', async () => {
      const btn = document.getElementById('fn-home-migrate-btn');
      if (btn) btn.disabled = true;
      try {
        const result = await api.hubFollowsMigrate();
        if (!result.ok) throw Object.assign(new Error(result.error || 'Migration failed.'), { code: result.code });
        const res = result.data || {};
        toast?.(`Added ${res.migrated} follow${res.migrated === 1 ? '' : 's'} to your account${res.failed ? ` (${res.failed} failed — kept on device)` : ''}.`, res.failed ? 'warn' : 'ok');
        migrateDismissed = true;
        await load({ refresh: true });
      } catch (err) {
        toast?.(`Migration failed: ${err.message || err.code || 'error'}`, 'warn');
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    document.getElementById('fn-home-migrate-dismiss')?.addEventListener('click', () => {
      migrateDismissed = true;
      renderMigrateBanner();
    });
    // Recipe cards open the full signed detail in Search → FrostNet.
    const grid = document.querySelector('.fn-home');
    grid?.addEventListener('click', (e) => {
      const card = e.target.closest('[data-home-recipe]');
      if (card && openRecipeInSearch) openRecipeInSearch(card.dataset.homeRecipe);
    });
    grid?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target.closest('[data-home-recipe]');
      if (card && openRecipeInSearch) { e.preventDefault(); openRecipeInSearch(card.dataset.homeRecipe); }
    });
  }

  return { wire, load, renderMigrateBanner, renderPreservationAndWire, get lastFeed() { return lastFeed; } };
}