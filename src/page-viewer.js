const CONTROL_SCRIPT_TAG_RE = /<script\b[^>]*data-jarvis-control[^>]*>[\s\S]*?<\/script>/gi;

const CONTROL_SCRIPT = `<script data-jarvis-control>
(() => {
  if (window.__jarvisControlReady) return;
  window.__jarvisControlReady = true;

  let hoverOverlay = null;
  const ensureOverlay = () => {
    if (hoverOverlay && hoverOverlay.isConnected) return hoverOverlay;
    hoverOverlay = document.createElement('div');
    Object.assign(hoverOverlay.style, {
      position: 'fixed',
      pointerEvents: 'none',
      zIndex: '2147483647',
      border: '2px solid #FF4FA3',
      boxShadow: '0 0 12px rgba(255,79,163,.6)',
      background: 'rgba(255,79,163,.1)',
      borderRadius: '4px',
      display: 'none',
      transition: 'all .08s ease',
    });
    document.body?.appendChild(hoverOverlay);
    return hoverOverlay;
  };

  const getFieldLabel = el => {
    if (el.id) {
      const byFor = document.querySelector(\`label[for="\${CSS.escape(el.id)}"]\`);
      if (byFor) return byFor.textContent.trim();
    }
    const parentLabel = el.closest('label');
    if (parentLabel) {
      const clone = parentLabel.cloneNode(true);
      clone.querySelectorAll('input, select, textarea').forEach(n => n.remove());
      const txt = clone.textContent.trim();
      if (txt) return txt;
    }
    return el.getAttribute('aria-label') || el.placeholder || el.name || el.id || '';
  };

  const findField = name => {
    const target = String(name || '').trim().toLowerCase();
    const fields = [...document.querySelectorAll('input, select, textarea')].filter(
      el => !['hidden', 'submit', 'button', 'reset'].includes((el.type || '').toLowerCase()),
    );
    return (
      fields.find(el => (el.name || '').toLowerCase() === target) ||
      fields.find(el => (el.id || '').toLowerCase() === target) ||
      fields.find(el => getFieldLabel(el).toLowerCase().includes(target)) ||
      null
    );
  };

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const commands = {
    scrollBy: ({ dy }) => {
      const root = document.documentElement;
      const prev = root.style.scrollBehavior;
      root.style.scrollBehavior = 'auto';
      window.scrollBy({ top: Number(dy) || 0, left: 0, behavior: 'instant' });
      root.style.scrollBehavior = prev;
      const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      return { y: window.scrollY, maxY };
    },

    scrollToSection: ({ name }) => {
      const q = String(name || '').trim().toLowerCase();
      if (!q || q === 'top' || q === 'hero') {
        const hero = document.querySelector('#hero, .hero, main > section:first-of-type, header + section');
        if (hero && q === 'hero') {
          hero.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        return { found: true };
      }
      if (q === 'bottom' || q === 'footer') {
        const footer = document.querySelector('footer');
        if (footer) footer.scrollIntoView({ behavior: 'smooth', block: 'start' });
        else window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
        return { found: true };
      }

      const byId =
        document.getElementById(q) ||
        document.getElementById(q.replace(/\s+/g, '-')) ||
        document.querySelector(\`[data-section*="\${q.replace(/"/g, '')}" i]\`);
      if (byId) {
        byId.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return { found: true };
      }

      const candidates = [
        ...document.querySelectorAll('section, article, footer, nav, header, h1, h2, h3, h4, form'),
      ];
      const match =
        candidates.find(el => {
          const id = (el.id || '').toLowerCase();
          const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
          const heading = el.querySelector('h1, h2, h3, h4')?.textContent?.toLowerCase() || '';
          const self = el.matches('h1,h2,h3,h4') ? el.textContent.toLowerCase() : '';
          return id.includes(q) || cls.includes(q) || heading.includes(q) || self.includes(q);
        }) ||
        candidates.find(el => el.textContent.toLowerCase().includes(q));

      if (match) {
        const section = match.closest('section, footer, header') || match;
        section.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return { found: true };
      }
      return { found: false };
    },

    hover: ({ x, y }) => {
      const ov = ensureOverlay();
      ov.style.display = 'none';
      const el = document.elementFromPoint(Number(x) || 0, Number(y) || 0);
      if (!el) return { clickable: false };
      const clickableEl = el.closest('a, button, input, select, textarea, label, [role="button"]');
      const target = clickableEl || el;
      const r = target.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        Object.assign(ov.style, {
          display: 'block',
          left: r.left + 'px',
          top: r.top + 'px',
          width: r.width + 'px',
          height: r.height + 'px',
        });
      }
      const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      return {
        clickable: Boolean(clickableEl),
        tag: target.tagName.toLowerCase(),
        text: (target.textContent || target.value || '').trim().slice(0, 80),
        y: window.scrollY,
        maxY,
      };
    },

    click: ({ x, y }) => {
      const ov = ensureOverlay();
      ov.style.display = 'none';
      const el = document.elementFromPoint(Number(x) || 0, Number(y) || 0);
      if (!el) return { clicked: false };
      const target = el.closest('a, button, input, select, textarea, label, [role="button"]') || el;
      target.focus?.();
      target.click?.();
      return { clicked: true, tag: target.tagName.toLowerCase() };
    },

    getFields: () => {
      const fields = [...document.querySelectorAll('input, select, textarea')].filter(
        el => !['hidden', 'submit', 'button', 'reset'].includes((el.type || '').toLowerCase()),
      );
      return fields.map(el => ({
        name: el.name || el.id || '',
        label: getFieldLabel(el),
        type: el.tagName === 'SELECT' ? 'select' : (el.type || el.tagName.toLowerCase()),
        options:
          el.tagName === 'SELECT'
            ? [...el.options].map(o => ({ value: o.value, text: o.textContent.trim() }))
            : [],
      }));
    },

    fillField: async ({ name, value }) => {
      const el = findField(name);
      if (!el) return { ok: false, error: 'Field not found' };

      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      const prevShadow = el.style.boxShadow;
      const prevOutline = el.style.outline;
      el.style.outline = '2px solid #FF4FA3';
      el.style.boxShadow = '0 0 18px rgba(255,79,163,.6)';
      el.focus?.();

      try {
        if (el.tagName === 'SELECT') {
          const valStr = String(value ?? '').trim().toLowerCase();
          const opt =
            [...el.options].find(o => o.value.toLowerCase() === valStr) ||
            [...el.options].find(o => o.textContent.trim().toLowerCase() === valStr) ||
            [...el.options].find(o => o.textContent.trim().toLowerCase().includes(valStr));
          if (opt) el.value = opt.value;
          else el.value = String(value ?? '');
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          const text = String(value ?? '');
          el.value = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
          for (const ch of text) {
            el.value += ch;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            await sleep(35);
          }
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } finally {
        setTimeout(() => {
          el.style.boxShadow = prevShadow;
          el.style.outline = prevOutline;
        }, 700);
      }
      return { ok: true };
    },

    submitForm: () => {
      const form = document.querySelector('form');
      if (!form) return { ok: false, error: 'Form not found' };
      form.scrollIntoView({ behavior: 'instant', block: 'center' });
      const submitBtn = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
      if (submitBtn) {
        submitBtn.click();
      } else if (typeof form.requestSubmit === 'function') {
        form.requestSubmit();
      } else {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      }
      return { ok: true };
    },
  };

  window.addEventListener('message', async event => {
    const data = event?.data;
    if (!data || !data.__jarvisControl || !data.cmd) return;
    const handler = commands[data.cmd];
    if (!handler) {
      window.parent.postMessage({ __jarvisControlReply: true, id: data.id, ok: false, error: 'Unknown command' }, '*');
      return;
    }
    try {
      const result = await handler(data.args || {});
      window.parent.postMessage({ __jarvisControlReply: true, id: data.id, ok: true, result }, '*');
    } catch (err) {
      window.parent.postMessage({ __jarvisControlReply: true, id: data.id, ok: false, error: err?.message || 'Failed' }, '*');
    }
  });
})();
</script>`;

export function stripControlScript(html) {
  return String(html || '').replace(CONTROL_SCRIPT_TAG_RE, '').trim();
}

export function injectControlScript(cleanHtml) {
  const clean = stripControlScript(cleanHtml);
  if (/<\/body>/i.test(clean)) {
    return clean.replace(/<\/body>/i, `${CONTROL_SCRIPT}\n</body>`);
  }
  if (/<\/html>/i.test(clean)) {
    return clean.replace(/<\/html>/i, `${CONTROL_SCRIPT}\n</html>`);
  }
  return `${clean}\n${CONTROL_SCRIPT}`;
}

export function createPageViewer() {
  const viewerEl = document.getElementById('viewer');
  const labelEl = document.getElementById('viewerLabel');
  const frameEl = document.getElementById('pageFrame');

  let currentName = '';
  let currentCleanHtml = '';
  let nextCmdId = 1;
  const pendingReplies = new Map();

  window.addEventListener('message', event => {
    if (!frameEl || event.source !== frameEl.contentWindow) return;
    const data = event?.data;
    if (!data || !data.__jarvisControlReply || !data.id) return;
    const entry = pendingReplies.get(data.id);
    if (!entry) return;
    pendingReplies.delete(data.id);
    clearTimeout(entry.timer);
    entry.resolve(data);
  });

  const sendCommand = (cmd, args = {}, timeoutMs = 6000) => {
    if (!frameEl?.contentWindow || !isOpen()) {
      return Promise.resolve({ ok: false, error: 'No page open' });
    }
    const id = `cmd_${Date.now()}_${nextCmdId++}`;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        pendingReplies.delete(id);
        resolve({ ok: false, error: 'Command timed out' });
      }, timeoutMs);
      pendingReplies.set(id, { resolve, timer });
      frameEl.contentWindow.postMessage({ __jarvisControl: true, id, cmd, args }, '*');
    });
  };

  const show = (name, html) => {
    const clean = stripControlScript(html);
    if (!clean) return;
    currentName = name || 'jarvis-page';
    currentCleanHtml = clean;
    if (labelEl) labelEl.textContent = `${currentName}.html`;
    if (frameEl) {
      frameEl.srcdoc = injectControlScript(clean);
    }
    if (viewerEl) viewerEl.hidden = false;
    document.body.dataset.page = 'open';
  };

  const close = () => {
    delete document.body.dataset.page;
    if (viewerEl) viewerEl.hidden = true;
    if (frameEl) frameEl.srcdoc = '';
  };

  const isOpen = () => document.body.dataset.page === 'open';

  const scroll = async directionOrSection => {
    if (!isOpen()) return { ok: false, error: 'No page is currently open' };
    const text = String(directionOrSection || '').trim().toLowerCase();
    if (!text) return { ok: false, error: 'Missing scroll target' };

    const step = Math.round((frameEl?.clientHeight || 700) * 0.65);
    if (/\bdown\b/.test(text) || text === 'next' || text === 'more') {
      return sendCommand('scrollBy', { dy: step });
    }
    if (/\bup\b/.test(text) || text === 'back') {
      return sendCommand('scrollBy', { dy: -step });
    }
    const sectionName = text
      .replace(/^(?:go\s+to|scroll\s+to|jump\s+to|show)\s+/i, '')
      .replace(/^the\s+/i, '')
      .trim();
    return sendCommand('scrollToSection', { name: sectionName || text });
  };

  const setScrollEdge = edge => {
    if (!viewerEl) return;
    if (edge) viewerEl.dataset.scrollEdge = edge;
    else delete viewerEl.dataset.scrollEdge;
  };

  const getFrameRect = () => {
    if (!frameEl || !isOpen()) return null;
    return frameEl.getBoundingClientRect();
  };

  return {
    show,
    close,
    isOpen,
    scroll,
    sendCommand,
    setScrollEdge,
    getFrameRect,
    getName: () => currentName,
    getCleanHtml: () => currentCleanHtml,
  };
}
