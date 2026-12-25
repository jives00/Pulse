// ==UserScript==
// @name         Pulse: HelloFresh recipe import
// @namespace    pulse
// @description  Sends the meals on your HelloFresh account page to Pulse. Pulse skips recipes it already has and imports the rest.
// @match        https://www.hellofresh.com/*
// @run-at       document-start
// @grant        GM.xmlHttpRequest
// @grant        GM.getValue
// @grant        GM.setValue
// @connect      *
// ==/UserScript==

/*
 * Setup: click the "Pulse" button on a HelloFresh page, then "Settings", and enter your Pulse URL
 * (e.g. https://pulse.example.com) and the server's IMPORT_TOKEN. Both are stored by Greasemonkey.
 *
 * How meals are found:
 *   - Upcoming weeks: the menu page marks your picks with "1 in your box". The script finds those cards and matches
 *     each title against the recipes in the week's menu data (loaded by the page itself; a small hook injected
 *     into the page records that JSON), which gives each recipe's URL.
 *   - Delivered weeks: the "past deliveries" data lists the three meals of each week.
 * "Debug" shows what was found, so the matching can be tuned if HelloFresh changes its markup.
 */
(function () {
  'use strict';
  const ID_RE = /[0-9a-f]{24}/i;
  const found = new Map(); // key -> { name, url, source }
  const responses = []; // one entry per JSON response: { path, items: [{name,url}] }
  const BATCH = 10;

  // ISO week string (YYYY-Www) for a date like 2026-12-28 or 2026-12-28T10:00:00Z.
  function isoWeekOf(str) {
    const m = String(str).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    const day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - day);
    const y = d.getUTCFullYear();
    const wk = Math.ceil(((d - Date.UTC(y, 0, 1)) / 86400000 + 1) / 7);
    return y + '-W' + String(wk).padStart(2, '0');
  }

  // Find a week or date on this object (e.g. { week: '2026-W53' } or { deliveryDate: '2026-12-28' }) and return it as an ISO week.
  function weekOf(node) {
    let fallback = null;
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (typeof v !== 'string') continue;
      if (/^\d{4}-W\d{2}$/.test(v)) return v;
      if (/^\d{4}-\d{2}-\d{2}/.test(v) && /deliver|week|date|day/i.test(k) && !/creat|updat|modif|cancel/i.test(k)) fallback = fallback || isoWeekOf(v);
    }
    return fallback;
  }

  // The menu page marks your meals with "1 in your box" on each card. Find those cards and match
  // each card's title to a recipe in this week's menu data, which gives us the recipe URL.
  const norm = (t) => String(t || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim();
  function domPicks(viewWeek) {
    const byName = new Map(); // normalized name -> [{ name, url }]
    const add = (name, url) => {
      const k = norm(name);
      if (!k || !url) return;
      const list = byName.get(k) || [];
      if (!list.some((c) => c.url === url)) list.push({ name, url });
      byName.set(k, list);
    };
    // Prefer recipes from the menu response for the viewed week; fall back to anything seen on the page.
    responses.filter((r) => /my-deliveries\/menu/.test(r.path)).forEach((r) =>
      r.items.forEach((i) => { if (!viewWeek || !i.week || i.week === viewWeek) add(i.name, i.url); }));
    if (!byName.size) found.forEach((c) => add(c.name, c.url));

    const boxNodes = [];
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) if (/\bin your box\b/i.test(w.currentNode.nodeValue)) boxNodes.push(w.currentNode);

    const picks = [];
    const unresolved = [];
    const seen = new Set();
    boxNodes.forEach((node) => {
      let el = node.parentElement;
      for (let i = 0; i < 10 && el; i++, el = el.parentElement) {
        const inner = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let hit = null;
        while (inner.nextNode()) {
          const k = norm(inner.currentNode.nodeValue);
          if (k.length > 5 && byName.has(k)) { hit = k; break; }
        }
        if (hit) {
          if (!seen.has(hit)) { seen.add(hit); picks.push({ name: byName.get(hit)[0].name, url: byName.get(hit)[0].url, candidates: byName.get(hit).length, cards: 1 }); }
          else picks.find((p) => norm(p.name) === hit).cards++;
          return;
        }
      }
      unresolved.push(((node.parentElement && node.parentElement.closest('li,article,section,div') || node.parentElement || {}).innerText || '').replace(/\s+/g, ' ').slice(0, 120));
    });
    return { picks, unresolved, boxCount: boxNodes.length, menuNames: byName.size };
  }

  function slugify(name) {
    return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }

  let currentGroup = null;
  function addCandidate(name, url, source, week) {
    if (currentGroup) currentGroup.items.push({ name: name || null, url: url || null, week: week || null });
    const m = url && url.match(ID_RE);
    const key = m ? m[0].toLowerCase() : (name || '').toLowerCase();
    if (!key) return;
    const prev = found.get(key);
    if (prev && prev.url) return;
    found.set(key, { name: name || null, url: url || null, source });
  }

  // Walk any JSON value and collect objects that look like a HelloFresh recipe.
  function walk(node, source, depth, week) {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) { node.forEach(n => walk(n, source, depth + 1, week)); return; }
    week = weekOf(node) || week;
    const id = typeof node.id === 'string' && ID_RE.test(node.id) ? node.id.match(ID_RE)[0] : null;
    const name = typeof node.name === 'string' ? node.name : null;
    const direct = node.websiteURL || node.websiteUrl || node.url || node.canonical;
    if (typeof direct === 'string' && /\/recipes\//.test(direct) && ID_RE.test(direct)) {
      addCandidate(name, direct.startsWith('http') ? direct : 'https://www.hellofresh.com' + direct, source, week);
    } else if (id && name && typeof node.slug === 'string' && (node.ingredients || node.steps || node.prepTime || node.headline)) {
      addCandidate(name, `https://www.hellofresh.com/recipes/${node.slug}-${id}`, source + ':slug', week);
    } else if (id && name && (node.ingredients || node.steps || node.prepTime || node.headline)) {
      // Recipe-shaped but no URL fields: build one; HelloFresh resolves recipes by the trailing id.
      addCandidate(name, `https://www.hellofresh.com/recipes/${slugify(name)}-${id}`, source + ':built', week);
    }
    for (const k of Object.keys(node)) walk(node[k], source, depth + 1, week);
  }

  // Hook fetch/XHR in the page's own context and forward JSON responses to this script.
  const hook = document.createElement('script');
  hook.textContent = '(' + function () {
    const send = (data, path) => { try { window.postMessage({ __pulseHF: true, data, path }, '*'); } catch (e) {} };
    const origFetch = window.fetch;
    window.fetch = function () {
      return origFetch.apply(this, arguments).then((resp) => {
        try {
          if ((resp.headers.get('content-type') || '').includes('json')) resp.clone().json().then((d) => send(d, new URL(resp.url, location.href).pathname), () => {});
        } catch (e) {}
        return resp;
      });
    };
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function () {
      this.addEventListener('load', function () {
        try { if ((this.getResponseHeader('content-type') || '').includes('json')) send(JSON.parse(this.responseText), new URL(this.responseURL, location.href).pathname); } catch (e) {}
      });
      return origSend.apply(this, arguments);
    };
  }.toString() + ')();';
  (document.documentElement || document).appendChild(hook);
  hook.remove();
  window.addEventListener('message', (ev) => {
    if (ev.source === window && ev.data && ev.data.__pulseHF) {
      currentGroup = { path: String(ev.data.path || '?'), items: [] };
      walk(ev.data.data, 'network', 0, null);
      if (currentGroup.items.length) responses.push(currentGroup);
      currentGroup = null;
    }
  });

  function scanDom() {
    document.querySelectorAll('a[href*="/recipes/"]').forEach((a) => {
      const href = new URL(a.getAttribute('href'), location.href).toString();
      if (ID_RE.test(href)) addCandidate((a.textContent || '').trim() || null, href.split(/[?#]/)[0], 'link');
    });
    const nd = document.getElementById('__NEXT_DATA__');
    if (nd) { try { walk(JSON.parse(nd.textContent), 'next', 0); } catch (e) {} }
  }

  function post(url, token, body) {
    return new Promise((resolve, reject) => {
      GM.xmlHttpRequest({
        method: 'POST',
        url: url.replace(/\/+$/, '') + '/api/import/recipes',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        data: JSON.stringify(body),
        onload: (r) => {
          try { const j = JSON.parse(r.responseText); r.status < 300 ? resolve(j) : reject(new Error(j.error || r.status)); }
          catch (e) { reject(new Error('HTTP ' + r.status)); }
        },
        onerror: () => reject(new Error('Could not reach Pulse')),
      });
    });
  }

  function ui() {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;font:13px system-ui;background:#111;color:#eee;padding:8px;border-radius:8px;max-width:340px;box-shadow:0 2px 10px #0008';
    const out = document.createElement('div');
    out.style.cssText = 'white-space:pre-wrap;margin-top:6px;max-height:240px;overflow:auto';
    const mk = (label, fn) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = 'margin-right:6px;padding:3px 8px;cursor:pointer';
      b.onclick = fn;
      return b;
    };
    let debugOpen = false;
    const copyBtn = mk('Copy', async () => {
      const text = out.textContent;
      try { await navigator.clipboard.writeText(text); }
      catch (e) {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
    });
    copyBtn.style.display = 'none';
    box.append(
      mk('Send to Pulse', async () => {
        debugOpen = false; copyBtn.style.display = 'none';
        scanDom();
        const url = await GM.getValue('pulseUrl', '');
        const token = await GM.getValue('pulseToken', '');
        if (!url || !token) { out.textContent = 'Click Settings first.'; return; }
        scanDom();
        const viewWeek = new URLSearchParams(location.search).get('week');
        const picked = new Map();
        const take = (name, recipeUrl) => {
          const m = recipeUrl && recipeUrl.match(ID_RE);
          const key = m ? m[0].toLowerCase() : norm(name);
          if (key && !picked.has(key)) picked.set(key, { name, url: recipeUrl });
        };
        // 1) Meals marked "in your box" on this page (upcoming weeks).
        domPicks(viewWeek).picks.forEach((p) => take(p.name, p.url));
        // 2) Delivered meals for this exact week, from past deliveries.
        if (viewWeek) responses.filter((r) => /past-deliveries/.test(r.path)).forEach((r) =>
          r.items.forEach((i) => { if (i.week === viewWeek) take(i.name, i.url); }));
        const recipes = [...picked.values()];
        if (!recipes.length) {
          out.textContent = `No meals marked "in your box" found on this page${viewWeek ? ' for ' + viewWeek : ''}. Let the page finish loading and try again, or click Debug.`;
          return;
        }
        const total = { added: 0, exists: 0, needs_url: 0, error: 0 };
        const notes = [];
        try {
          for (let i = 0; i < recipes.length; i += BATCH) {
            out.textContent = `Sending ${Math.min(i + BATCH, recipes.length)} of ${recipes.length}...`;
            const r = await post(url, token, { recipes: recipes.slice(i, i + BATCH) });
            Object.keys(total).forEach(k => { total[k] += r.summary[k] || 0; });
            r.results.filter(x => x.status !== 'exists').forEach(x => notes.push(`${x.status}: ${x.name || x.url}${x.error ? ' (' + x.error + ')' : ''}`));
          }
          out.textContent = `Added ${total.added}, already in Pulse ${total.exists}, need a URL ${total.needs_url}, errors ${total.error}\n` + notes.join('\n');
        } catch (e) { out.textContent = 'Failed: ' + e.message; }
      }),
      mk('Settings', async () => {
        const url = prompt('Pulse URL', await GM.getValue('pulseUrl', ''));
        if (url !== null) await GM.setValue('pulseUrl', url.trim());
        const token = prompt('Pulse IMPORT_TOKEN', await GM.getValue('pulseToken', ''));
        if (token !== null) await GM.setValue('pulseToken', token.trim());
      }),
      mk('Debug', () => {
        if (debugOpen) { debugOpen = false; out.textContent = ''; copyBtn.style.display = 'none'; return; }
        debugOpen = true;
        copyBtn.style.display = '';
        scanDom();
        const viewWeek = new URLSearchParams(location.search).get('week');
        const d = domPicks(viewWeek);
        const lines = [`${found.size} unique recipes found in ${responses.length} responses.`, `Viewing week: ${viewWeek || '(none)'}`, '',
          `PICKS FROM PAGE ("in your box" cards: ${d.boxCount}, menu names known: ${d.menuNames}):`];
        d.picks.forEach((p) => lines.push(`   - ${p.name}${p.cards > 1 ? ` (on ${p.cards} cards)` : ''}${p.candidates > 1 ? ` (${p.candidates} candidates, using the first)` : ''}\n       ${p.url}`));
        d.unresolved.forEach((u) => lines.push(`   ? could not match a recipe name near: ${u}`));
        lines.push('', 'DELIVERED MEALS FOR THIS WEEK (past deliveries):');
        responses.filter((r) => /past-deliveries/.test(r.path)).forEach((r) =>
          r.items.filter((i) => viewWeek && i.week === viewWeek).forEach((i) => lines.push(`   - ${i.name}`)));
        out.textContent = lines.join('\n');
      }),
      copyBtn,
      out
    );
    document.body.appendChild(box);
  }

  const start = () => { if (document.body) ui(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
