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
 * How recipes are found (HelloFresh shows meals in a popup with no URL of its own):
 *   1. /recipes/... links in the page,
 *   2. recipe objects in the JSON the page itself loads (a hook injected into the page records them),
 *   3. __NEXT_DATA__ embedded in the page.
 * "Debug" shows exactly what was found, so the matching can be tuned if HelloFresh changes its markup.
 */
(function () {
  'use strict';
  const ID_RE = /[0-9a-f]{24}/i;
  const found = new Map(); // key -> { name, url, source }

  function slugify(name) {
    return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }

  function addCandidate(name, url, source) {
    const m = url && url.match(ID_RE);
    const key = m ? m[0].toLowerCase() : (name || '').toLowerCase();
    if (!key) return;
    const prev = found.get(key);
    if (prev && prev.url) return;
    found.set(key, { name: name || null, url: url || null, source });
  }

  // Walk any JSON value and collect objects that look like a HelloFresh recipe.
  function walk(node, source, depth) {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) { node.forEach(n => walk(n, source, depth + 1)); return; }
    const id = typeof node.id === 'string' && ID_RE.test(node.id) ? node.id.match(ID_RE)[0] : null;
    const name = typeof node.name === 'string' ? node.name : null;
    const direct = node.websiteURL || node.websiteUrl || node.url || node.canonical;
    if (typeof direct === 'string' && /\/recipes\//.test(direct) && ID_RE.test(direct)) {
      addCandidate(name, direct.startsWith('http') ? direct : 'https://www.hellofresh.com' + direct, source);
    } else if (id && name && typeof node.slug === 'string') {
      addCandidate(name, `https://www.hellofresh.com/recipes/${node.slug}-${id}`, source + ':slug');
    } else if (id && name && (node.ingredients || node.steps || node.prepTime || node.headline)) {
      // Recipe-shaped but no URL fields: build one; HelloFresh resolves recipes by the trailing id.
      addCandidate(name, `https://www.hellofresh.com/recipes/${slugify(name)}-${id}`, source + ':built');
    }
    for (const k of Object.keys(node)) walk(node[k], source, depth + 1);
  }

  // Hook fetch/XHR in the page's own context and forward JSON responses to this script.
  const hook = document.createElement('script');
  hook.textContent = '(' + function () {
    const send = (data) => { try { window.postMessage({ __pulseHF: true, data }, '*'); } catch (e) {} };
    const origFetch = window.fetch;
    window.fetch = function () {
      return origFetch.apply(this, arguments).then((resp) => {
        try {
          if ((resp.headers.get('content-type') || '').includes('json')) resp.clone().json().then(send, () => {});
        } catch (e) {}
        return resp;
      });
    };
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function () {
      this.addEventListener('load', function () {
        try { if ((this.getResponseHeader('content-type') || '').includes('json')) send(JSON.parse(this.responseText)); } catch (e) {}
      });
      return origSend.apply(this, arguments);
    };
  }.toString() + ')();';
  (document.documentElement || document).appendChild(hook);
  hook.remove();
  window.addEventListener('message', (ev) => {
    if (ev.source === window && ev.data && ev.data.__pulseHF) walk(ev.data.data, 'network', 0);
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
    box.append(
      mk('Send to Pulse', async () => {
        scanDom();
        const url = await GM.getValue('pulseUrl', '');
        const token = await GM.getValue('pulseToken', '');
        if (!url || !token) { out.textContent = 'Click Settings first.'; return; }
        const recipes = [...found.values()].map(({ name, url }) => ({ name, url }));
        if (!recipes.length) { out.textContent = 'No recipes found on this page yet. Open a meal popup, then try Debug.'; return; }
        out.textContent = `Sending ${recipes.length}...`;
        try {
          const r = await post(url, token, { recipes });
          const s = r.summary;
          out.textContent = `Added ${s.added}, already in Pulse ${s.exists}, need a URL ${s.needs_url}, errors ${s.error}\n` +
            r.results.filter(x => x.status !== 'exists').map(x => `${x.status}: ${x.name || x.url}${x.error ? ' (' + x.error + ')' : ''}`).join('\n');
        } catch (e) { out.textContent = 'Failed: ' + e.message; }
      }),
      mk('Settings', async () => {
        const url = prompt('Pulse URL', await GM.getValue('pulseUrl', ''));
        if (url !== null) await GM.setValue('pulseUrl', url.trim());
        const token = prompt('Pulse IMPORT_TOKEN', await GM.getValue('pulseToken', ''));
        if (token !== null) await GM.setValue('pulseToken', token.trim());
      }),
      mk('Debug', () => {
        scanDom();
        out.textContent = found.size
          ? [...found.values()].map(c => `[${c.source}] ${c.name || '?'}\n  ${c.url || '(no url)'}`).join('\n')
          : 'Nothing found. Open the page with your meals (click a meal so its popup loads), then try again.';
      }),
      out
    );
    document.body.appendChild(box);
  }

  const start = () => { if (document.body) ui(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
