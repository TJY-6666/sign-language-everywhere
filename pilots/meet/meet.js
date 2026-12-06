(() => {
  if (!/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/.test(location.pathname)) return;
  const library = globalThis.CompanionBimLibrary;
  globalThis.CompanionBimOrigin = globalThis.CompanionBimSentenceOrigin ?? chrome.runtime.getURL('library');
  const utterance = '.ygicle, [data-caption-text]';
  const captionsOff = () => [...document.querySelectorAll('[aria-pressed="false"][aria-label]')].some(button =>
    /^(?:turn on (?:closed )?captions\b|captions(?:\b\s*\(|$)|closed captions(?:\b\s*\(|$)|开启字幕|打开字幕|hidupkan sari kata)/iu.test(button.getAttribute('aria-label')));
  if (globalThis.CompanionBimSentenceOrigin || chrome.runtime.getManifest().host_permissions?.includes('http://127.0.0.1:4328/*')) {
    const open = document.createElement('button');
    open.type = 'button'; open.textContent = 'Open BIM signing';
    open.style.cssText = 'position:fixed;top:74px;right:16px;z-index:2147483646;padding:8px 12px;min-height:36px;color:#fff;background:#252828;border:1px solid #5c6461;border-radius:6px;font:14px system-ui;cursor:pointer';
    document.body.append(open);
    open.onclick = async () => {
      if (globalThis.CompanionBimSentenceOrigin && !globalThis.CompanionBimOffline && !confirm('BIM signing sends caption text to the demo server. Continue only if you have permission to share these captions.')) return;
      open.disabled = true;
      try {
        const { mountBimLiveCaption } = await import(chrome.runtime.getURL('bim-live-caption.js'));
        mountBimLiveCaption({ id: 'meet-bim-lookup', source: 'Meet',
          readCaption: () => captionsOff() ? null : { text: readCaption() },
          loadIndex: async () => {
            if (!globalThis.CompanionBimSentenceOrigin) return library.index();
            const reply = await chrome.runtime.sendMessage({ type: 'companion.bim.index' });
            return library.validateIndex(reply?.index);
          },
          loadMotion: async (motion, signal) => {
            if (!globalThis.CompanionBimSentenceOrigin) return library.clip(motion.id, { signal, expectedSha256: motion.sha256 });
            const reply = await chrome.runtime.sendMessage({ type: 'companion.bim.clip', id: motion.id, sha256: motion.sha256 });
            signal.throwIfAborted();
            if (!reply?.ok) throw Error('Couldn’t load the BIM motion.');
            return reply.clip;
          },
          onClose: () => { open.hidden = false; open.disabled = false; open.focus(); },
        });
        open.hidden = true;
      } catch {
        open.textContent = 'Retry BIM signing'; open.disabled = false;
      }
    };
    return;
  }
  const host = document.createElement('aside');
  host.id = 'meet-bim-lookup';
  const ui = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
    :host{position:fixed;display:block;right:14px;top:74px;z-index:2147483646;font:14px/1.45 system-ui,sans-serif;color:#f5f8f6}
    [hidden]{display:none!important}section{background:#243332;border-radius:10px;padding:12px;width:min(320px,calc(100vw - 52px));max-height:calc(100dvh - 130px);overflow:auto}
    button{background:#195d4d;color:white;font:inherit;padding:7px 10px;border:1px solid #72988c;border-radius:5px;cursor:pointer}
    button:focus-visible{outline:2px solid #d1f3b4;outline-offset:2px}iframe{display:block;width:100%;height:242px;border:0;background:#303636}
    p{margin:8px 0}.controls{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}.caption{white-space:pre-wrap;overflow-wrap:anywhere}
    .bim-caption-term{padding:2px 0;background:transparent;border:0;text-decoration:underline dotted;text-underline-offset:3px}
    .bim-caption-term[data-available]{text-decoration-style:solid}.bim-caption-term[aria-pressed="true"]{background:#b5f2e4;color:#153937}
    #meanings{display:grid;gap:5px;margin:8px 0}#meanings button{text-align:left}
  `;
  function node(tag, id, text = '') {
    const element = document.createElement(tag);
    if (id) element.id = id;
    if (tag === 'button') element.type = 'button';
    element.textContent = text;
    return element;
  }
  const toggle = node('button', 'toggle', 'Open BIM lookup');
  const box = node('section', 'panel');
  const caption = node('p', 'caption', 'Turn on Meet captions.');
  const meanings = node('div', 'meanings');
  const avatar = node('iframe', 'avatar');
  const status = node('p', 'status', 'Waiting for Meet captions.');
  const controls = node('div');
  const pick = node('button', 'pick', 'Pick caption area');
  const replay = node('button', 'replay', 'Replay');
  toggle.setAttribute('aria-controls', box.id);
  toggle.setAttribute('aria-expanded', 'false');
  box.setAttribute('aria-label', 'Meet BIM lookup');
  caption.className = 'caption';
  meanings.setAttribute('aria-label', 'Choose a meaning');
  avatar.title = '3D BIM signing avatar';
  status.setAttribute('role', 'status');
  controls.className = 'controls';
  pick.setAttribute('aria-pressed', 'false');
  box.hidden = meanings.hidden = replay.hidden = true;
  controls.append(pick, replay);
  box.append(caption, meanings, avatar, status, controls);
  ui.append(style, toggle, box);
  document.body.append(host);
  let index, tools, player, preparing, timer, selectedArea, picking = false, lastText = null, serial = 0, active;

  function stop() {
    active?.controller.abort();
    active = null;
    replay.hidden = true;
    player?.post('reset');
  }

  function visible(node) {
    return node?.isConnected && node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible';
  }

  function captionBody(area) {
    if (area.matches(utterance)) return area.innerText;
    const body = [...area.querySelectorAll(utterance)].findLast(visible);
    if (body) return body.innerText;

    // Meet can change its caption classes. Follow the latest speaker header to its separate text block.
    const speaker = [...area.querySelectorAll('img[data-iml], span')].findLast(part => visible(part) &&
      (part.matches('img, .NWpY1d') || part.innerText.trim() === 'You'));
    for (let part = speaker; part && part !== area; part = part.parentElement) {
      const following = part.nextElementSibling;
      if (part.innerText.trim() && visible(following) && following.innerText.trim()) return following.innerText;
    }
    return area.innerText.replace(/^You[ \t]*\r?\n/u, '');
  }

  function readCaption(pickedArea) {
    if (captionsOff()) return '';
    const nodes = selector => [...document.querySelectorAll(selector)].findLast(visible);
    const region = nodes('[role="region"][aria-label*="caption" i], [role="log"][aria-label*="caption" i], [aria-label="字幕"]');
    const area = visible(pickedArea) ? pickedArea : region ?? nodes(utterance) ?? nodes('.iTTPOb');
    const text = area ? captionBody(area) : '';
    return text.trim() && text.length <= 4000 ? text : '';
  }

  async function lookUp(result, originalText) {
    stop();
    if (!result.motion) { status.textContent = tools.unavailableCaptionSign(result); return; }
    const controller = new AbortController();
    const request = active = { controller, serial: ++serial };
    status.textContent = 'Loading BIM sign…';
    try {
      const [clip] = await Promise.all([library.clip(result.motion.id, { signal: controller.signal, expectedSha256: result.motion.sha256 }), player.prepare()]);
      if (active !== request || box.hidden || readCaption(selectedArea) !== originalText) return;
      if (!clip) throw Error('No motion');
      player.post('load', { clip, serial: request.serial });
    } catch {
      if (active === request) status.textContent = 'Couldn’t load this sign. Select the term to retry.';
    }
  }

  function scan() {
    if (box.hidden || picking) return;
    const text = readCaption(selectedArea);
    if (text === lastText) return;
    lastText = text;
    stop();
    meanings.hidden = true;
    if (!text) {
      caption.textContent = 'Turn on Meet captions.';
      status.textContent = 'Waiting for Meet captions.';
      return;
    }
    const { choices, select } = tools.renderBimCaption(caption, meanings, text, index, (_term, result) => lookUp(result, text));
    status.textContent = choices.some(({ result }) => result.reason !== 'missing-sense') ? 'Select a term in the caption.' : 'No BIM sign available for these terms yet.';
    if (choices.length === 1 && choices[0].result.motion) select(choices[0]);
  }

  function selectArea(event) {
    if (!picking || event.composedPath().includes(host)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    selectedArea = event.target;
    picking = false;
    pick.setAttribute('aria-pressed', 'false');
    lastText = null;
    scan();
  }

  pick.onclick = () => {
    picking = !picking;
    pick.setAttribute('aria-pressed', String(picking));
    if (picking) {
      stop(); status.textContent = 'Click the caption area on the Meet page.';
    } else { lastText = null; scan(); }
  };
  replay.onclick = () => { if (active) player.post('replay'); };
  async function prepare() {
    const [catalog, captionTools, { connectBimPlayer }] = await Promise.all([
      library.index(), import(chrome.runtime.getURL('bim-caption.js')), import(chrome.runtime.getURL('bim-player.js')),
    ]);
    index = catalog;
    tools = captionTools;
    player = connectBimPlayer(avatar, data => {
      if (!active) return;
      if (data.loaded === active.serial) status.textContent = 'Demo sign · Pending BIM user review';
      if (data.ended === active.serial) replay.hidden = false;
      if (data.error && data.serial === active.serial) status.textContent = 'Couldn’t play this sign. Select the term to retry.';
    }, chrome.runtime.getURL('avatar/bim.html'));
    await player.prepare();
  }

  toggle.onclick = async () => {
    box.hidden = !box.hidden;
    toggle.textContent = box.hidden ? 'Open BIM lookup' : 'Close BIM lookup';
    toggle.setAttribute('aria-expanded', String(!box.hidden));
    clearInterval(timer);
    if (box.hidden) {
      document.removeEventListener('click', selectArea, true);
      picking = false;
      pick.setAttribute('aria-pressed', 'false');
      lastText = null;
      stop();
      return;
    }
    status.textContent = 'Loading BIM lookup…';
    try {
      await (preparing ??= prepare());
      if (box.hidden) return;
      document.addEventListener('click', selectArea, true);
      clearInterval(timer);
      timer = setInterval(scan, 200);
      scan();
    } catch {
      preparing = null;
      status.textContent = 'Couldn’t load the BIM library. Close and open the panel to retry.';
    }
  };
})();
