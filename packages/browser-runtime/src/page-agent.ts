/**
 * Source of the script the runtime installs in an isolated world of every page. It is a fixed, reviewed piece of
 * the application — never model-generated — and it only reads the DOM and reports geometry; it does not click or
 * type. Input is dispatched as trusted CDP events by the executor.
 *
 * Exposed as window.__sqa in the isolated world (invisible to page scripts):
 *   observe(opts)       → structured observation, assigning stable element ids (data stored in a WeakMap)
 *   resolve(id)         → { ok, box, reason } actionability check for the element id
 *   fieldState(id)      → { value, checked, focused }
 *   textMatches(text)   → whether the page's visible text includes the string
 * and reports short-lived messages (toasts, status/alert/live regions) to the runtime as they appear.
 */
export const PAGE_AGENT_SOURCE = String.raw`(() => {
if (window.__sqa) return;
const ids = new WeakMap();
const byId = new Map();
let counter = 0;
let lastSignature = new Map();

const INTERACTIVE = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=switch],[role=combobox],[role=option],[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"])';

function idFor(el) {
  let id = ids.get(el);
  if (!id) { id = 'e' + (++counter); ids.set(el, id); }
  byId.set(id, new WeakRef(el));
  return id;
}

function deepQueryAll(root, selector, out) {
  root.querySelectorAll(selector).forEach((el) => out.push(el));
  root.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) deepQueryAll(el.shadowRoot, selector, out); });
  return out;
}

function isVisible(el) {
  if (!el.isConnected) return false;
  const style = getComputedStyle(el);
  if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function text(s) { return (s || '').replace(/\s+/g, ' ').trim(); }

function labelFor(el) {
  const aria = el.getAttribute('aria-label');
  if (aria) return text(aria);
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const t = by.split(/\s+/).map((i) => document.getElementById(i)).filter(Boolean).map((n) => n.textContent).join(' ');
    if (text(t)) return text(t);
  }
  if (el.labels && el.labels.length) return text([...el.labels].map((l) => l.textContent).join(' '));
  const wrap = el.closest('label');
  if (wrap) return text(wrap.textContent);
  return '';
}

function roleOf(el) {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === 'a') return 'link';
  if (tag === 'button' || tag === 'summary') return 'button';
  if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'input') {
    const t = (el.type || 'text').toLowerCase();
    if (t === 'checkbox') return 'checkbox';
    if (t === 'radio') return 'radio';
    if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
    if (t === 'file') return 'file';
    if (t === 'range') return 'slider';
    if (t === 'search') return 'searchbox';
    return 'textbox';
  }
  if (el.isContentEditable) return 'textbox';
  return 'generic';
}

function nameOf(el, role) {
  const label = labelFor(el);
  if (label) return label;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const t = (el.type || '').toLowerCase();
    if (t === 'submit' || t === 'button' || t === 'reset') return text(el.value) || (t === 'submit' ? 'Submit' : '');
    return text(el.placeholder) || text(el.getAttribute('title')) || text(el.name);
  }
  if (tag === 'select' || tag === 'textarea') return text(el.getAttribute('title')) || text(el.name);
  if (role === 'link' || role === 'button' || role === 'tab' || role === 'menuitem' || role === 'option' || tag === 'summary')
    return text(el.innerText || el.textContent).slice(0, 120) || text(el.getAttribute('title'));
  return text(el.getAttribute('title')) || text(el.innerText).slice(0, 80);
}

function isSensitiveField(el) {
  if (el.tagName !== 'INPUT') return false;
  const t = (el.type || '').toLowerCase();
  const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
  const n = ((el.name || '') + ' ' + (el.id || '')).toLowerCase();
  return t === 'password' || ac === 'one-time-code' || ac.startsWith('cc-') || /otp|passcode|pin|cvv|cvc|card/.test(n);
}

function inViewport(r) {
  return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
}

function formIdFor(el) {
  const f = el.form || el.closest('form');
  return f ? idFor(f) : undefined;
}

function collectElements(limit) {
  const all = deepQueryAll(document, INTERACTIVE, []);
  const items = [];
  for (const el of all) {
    if (el.tagName === 'INPUT' && el.type === 'hidden') continue;
    const fileInput = el.tagName === 'INPUT' && el.type === 'file';
    if (!fileInput && !isVisible(el)) continue;
    const role = roleOf(el);
    const r = el.getBoundingClientRect();
    const sensitive = isSensitiveField(el);
    const item = {
      id: idFor(el),
      role,
      name: nameOf(el, role).slice(0, 160),
      tag: el.tagName.toLowerCase(),
      enabled: !(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      inViewport: inViewport(r),
    };
    if (el.tagName === 'INPUT') item.inputType = (el.type || 'text').toLowerCase();
    if (el.required || el.getAttribute('aria-required') === 'true') item.required = true;
    if (role === 'checkbox' || role === 'radio' || role === 'switch') item.checked = el.checked === true || el.getAttribute('aria-checked') === 'true';
    if (sensitive) item.sensitive = true;
    if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && !fileInput && role !== 'button' && role !== 'checkbox' && role !== 'radio')
      item.value = sensitive ? (el.value ? '[REDACTED]' : '') : String(el.value).slice(0, 200);
    if (el.tagName === 'SELECT') {
      item.options = [...el.options].slice(0, 50).map((o) => text(o.textContent) || o.value);
      item.value = el.selectedOptions[0] ? text(el.selectedOptions[0].textContent) : '';
    }
    if (el.tagName === 'A') item.href = el.href;
    const fid = formIdFor(el);
    if (fid) item.formId = fid;
    items.push(item);
  }
  items.sort((a, b) => Number(b.inViewport) - Number(a.inViewport));
  return { items: items.slice(0, limit), truncated: items.length > limit };
}

function collectForms(elements) {
  return [...document.forms].filter((f) => isVisible(f) || f.querySelector('input[type=file]')).map((f) => {
    const id = idFor(f);
    const mine = elements.filter((e) => e.formId === id);
    return {
      id,
      name: text(f.getAttribute('aria-label') || f.getAttribute('name') || f.id || (f.querySelector('h1,h2,h3,legend') || {}).textContent || ''),
      method: (f.getAttribute('method') || 'get').toUpperCase(),
      action: f.action,
      fieldIds: mine.filter((e) => e.role !== 'button').map((e) => e.id),
      submitIds: mine.filter((e) => e.role === 'button').map((e) => e.id),
      hasPassword: !!f.querySelector('input[type=password]'),
      hasFileInput: !!f.querySelector('input[type=file]'),
    };
  });
}

function visibleText(maxLines) {
  const lines = [];
  const seen = new Set();
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
  let node = walker.currentNode;
  while (node && lines.length < maxLines) {
    const el = node;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) { node = walker.nextSibling() || walker.nextNode(); continue; }
    const direct = [...el.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent).join(' ');
    const t = text(direct);
    if (t && isVisible(el) && !seen.has(t)) {
      let shown = t;
      if (el.closest('input[type=password]')) shown = '[REDACTED]';
      seen.add(t);
      lines.push(shown.slice(0, 200));
    }
    node = walker.nextNode();
  }
  return lines;
}

function signature(el) {
  return [el.name, el.value, el.enabled, el.checked].join('|');
}

// Short-lived messages (toasts, status and alert regions, live regions) are reported the moment they appear, through a
// binding that exists only in this isolated world, so a message that is gone before a check (or a page that navigates
// right after it) is still on record. Only the text is sent.
const TRANSIENT = '[role=status],[role=alert],[aria-live]:not([aria-live=off]),output,[class*=toast],[class*=snackbar],[class*=flash],[class*=notification]';
const reported = new Map();
function reportTransient(el) {
  const report = globalThis.__sqaTransient;
  if (typeof report !== 'function' || !isVisible(el)) return;
  const t = text(el.innerText || el.textContent).slice(0, 300);
  if (!t) return;
  const last = reported.get(el);
  if (last === t) return;
  reported.set(el, t);
  try { report(JSON.stringify({ text: t, role: el.getAttribute('role') || el.getAttribute('aria-live') || el.tagName.toLowerCase() })); } catch {}
}
function scanTransient(node) {
  const el = node.nodeType === 1 ? node : node.parentElement;
  if (!el) return;
  const host = el.closest(TRANSIENT);
  if (host) reportTransient(host);
  if (el.querySelectorAll) el.querySelectorAll(TRANSIENT).forEach(reportTransient);
}
function watchTransient() {
  if (!document.documentElement) return;
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'characterData') scanTransient(r.target);
      else if (r.type === 'attributes') scanTransient(r.target);
      else r.addedNodes.forEach(scanTransient);
      if (r.type === 'childList') scanTransient(r.target);
    }
  }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'role'] });
  scanTransient(document.documentElement);
}
if (document.documentElement) watchTransient();
else document.addEventListener('readystatechange', watchTransient, { once: true });

window.__sqa = {
  observe(opts) {
    const limit = (opts && opts.maxElements) || 150;
    const { items, truncated } = collectElements(limit);
    const forms = collectForms(items);
    const sig = new Map(items.map((e) => [e.id, signature(e)]));
    const changed = lastSignature.size === 0 ? [] : items.filter((e) => lastSignature.get(e.id) !== sig.get(e.id)).map((e) => e.id);
    lastSignature = sig;
    const active = document.activeElement && document.activeElement !== document.body ? ids.get(document.activeElement) : undefined;
    return {
      url: location.href,
      title: document.title,
      visibleText: visibleText((opts && opts.maxTextLines) || 80),
      headings: [...document.querySelectorAll('h1,h2,h3')].filter(isVisible).map((h) => text(h.textContent)).slice(0, 30),
      elements: items,
      forms,
      focusedElementId: active,
      scroll: { x: scrollX, y: scrollY, maxY: Math.max(0, document.documentElement.scrollHeight - innerHeight) },
      changedElementIds: changed,
      truncated,
    };
  },

  element(id) {
    const ref = byId.get(id);
    const el = ref && ref.deref();
    return el && el.isConnected ? el : null;
  },

  describe(id) {
    const el = this.element(id);
    if (!el) return null;
    const role = roleOf(el);
    const form = el.form || el.closest('form');
    let submits = null;
    const t = (el.type || '').toLowerCase();
    const isSubmit = form && ((el.tagName === 'BUTTON' && (t === 'submit' || t === '')) || (el.tagName === 'INPUT' && (t === 'submit' || t === 'image')));
    if (isSubmit) submits = { method: (form.getAttribute('method') || 'get').toUpperCase(), action: form.action };
    const authForm = !!form && !!form.querySelector('input[type=password],input[autocomplete=one-time-code]');
    return { role, name: nameOf(el, role), tag: el.tagName.toLowerCase(), inputType: el.tagName === 'INPUT' ? t || 'text' : undefined, sensitive: isSensitiveField(el), submitsForm: submits, authForm, href: el.tagName === 'A' ? el.href : undefined };
  },

  scrollIntoView(id) {
    const el = this.element(id);
    if (el) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  },

  /** Actionability: attached, visible, enabled, and the hit-test point lands on the element or its descendant. */
  actionability(id, needs) {
    const el = this.element(id);
    if (!el) return { ok: false, reason: 'detached' };
    if (needs.visible && !isVisible(el)) return { ok: false, reason: 'not visible' };
    if (needs.enabled && (el.disabled || el.getAttribute('aria-disabled') === 'true')) return { ok: false, reason: 'disabled' };
    if (needs.editable && (el.readOnly || (!('value' in el) && !el.isContentEditable))) return { ok: false, reason: 'not editable' };
    const r = el.getBoundingClientRect();
    const box = { x: r.left, y: r.top, width: r.width, height: r.height };
    if (!needs.hitTest) return { ok: true, box };
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) return { ok: false, reason: 'outside viewport', box };
    let hit = document.elementFromPoint(cx, cy);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(cx, cy);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    const label = el.labels && [...el.labels].some((l) => l.contains(hit));
    if (!hit || (hit !== el && !el.contains(hit) && !label)) {
      const blocker = hit ? hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') : 'nothing';
      return { ok: false, reason: 'covered by ' + blocker, box };
    }
    return { ok: true, box };
  },

  focus(id) { const el = this.element(id); if (el) el.focus(); return !!el && document.activeElement === el; },

  clearValue(id) {
    const el = this.element(id);
    if (!el) return false;
    if (el.isContentEditable) { el.textContent = ''; }
    else {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  },

  selectOption(id, wanted) {
    const el = this.element(id);
    if (!el || el.tagName !== 'SELECT') return { ok: false, reason: 'not a select element' };
    const want = wanted.map((w) => w.trim().toLowerCase());
    const matched = [...el.options].filter((o) => want.includes(text(o.textContent).toLowerCase()) || want.includes(o.value.toLowerCase()));
    if (matched.length === 0) return { ok: false, reason: 'no option matches', options: [...el.options].map((o) => text(o.textContent)) };
    for (const o of el.options) o.selected = matched.includes(o);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, selected: matched.map((o) => text(o.textContent)) };
  },

  fieldState(id) {
    const el = this.element(id);
    if (!el) return null;
    return { value: 'value' in el ? String(el.value) : text(el.textContent), checked: el.checked === true, focused: document.activeElement === el };
  },

  textPresent(needle) {
    return text(document.body ? document.body.innerText : '').toLowerCase().includes(text(needle).toLowerCase());
  },

  elementText(id) {
    const el = this.element(id);
    return el ? text(el.innerText || el.textContent || el.value) : null;
  },

  isFileInput(id) {
    const el = this.element(id);
    return !!el && el.tagName === 'INPUT' && el.type === 'file';
  },

  /** For uploads to a non-input target (button/dropzone): the nearest file input in the same form or container. */
  nearestFileInput(id) {
    const el = this.element(id);
    if (!el) return null;
    const scope = el.closest('form') || el.parentElement || document;
    const input = el.tagName === 'INPUT' && el.type === 'file' ? el : (el.querySelector('input[type=file]') || scope.querySelector('input[type=file]'));
    return input ? idFor(input) : null;
  },

  fileInputAccept(id) {
    const el = this.element(id);
    return el ? { accept: el.accept || '', multiple: !!el.multiple } : null;
  },

  readyState() { return document.readyState; },

  /** Blurs sensitive fields (passwords, one-time codes, card data) for screenshots; returns how many. */
  maskSensitive(on) {
    let n = 0;
    for (const el of deepQueryAll(document, 'input', [])) {
      if (!isSensitiveField(el)) continue;
      n++;
      if (on) { el.dataset.sqaPrevFilter = el.style.filter || ''; el.style.filter = 'blur(6px)'; }
      else if ('sqaPrevFilter' in el.dataset) { el.style.filter = el.dataset.sqaPrevFilter; delete el.dataset.sqaPrevFilter; }
    }
    return n;
  },
};
})();`;

/** Isolated world name. Page scripts cannot see objects created in it. */
export const ISOLATED_WORLD = "__sqa_runtime";
