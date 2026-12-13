// Pure UI progressive-disclosure organizer for toolbar groups.
// Preserves original DOM element instances and event handlers attached by main.js.

const subbarLeft = document.getElementById('subbarLeft');
const modePills = document.getElementById('modePills');
const modeFoldBtn = document.getElementById('modeFoldBtn');
const modeFold = document.getElementById('modeFold');

const openGroups = new Set();
let modeUnfolded = false;
let isApplying = false;
let prevPlacingActive = false;
let prevHlActive = false;
let prevPencilActive = false;
let lastModeUiKey = '';

const EYE_OPEN_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

function updateModeFoldUi() {
  if (!modePills || !modeFoldBtn || !modeFold) return;
  const hidden = modePills.style.display === 'none';
  const active = modePills.querySelector('.mode-pill.active');
  const label = active ? active.textContent.trim() : 'Smart';
  const key = `${hidden}|${label}|${modeUnfolded}`;
  if (key === lastModeUiKey) return;
  lastModeUiKey = key;

  modeFold.style.display = hidden ? 'none' : 'inline-flex';
  modeFoldBtn.innerHTML = `<span class="fold-icon">◫</span><span>View: ${label}</span><span class="fold-caret">${modeUnfolded ? '▴' : '▾'}</span>`;
  modeFold.classList.toggle('open', modeUnfolded);
}

if (modeFoldBtn && modePills) {
  modeFoldBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    modeUnfolded = !modeUnfolded;
    updateModeFoldUi();
  });

  modePills.addEventListener('click', (e) => {
    if (e.target.closest('.mode-pill')) {
      modeUnfolded = false;
      updateModeFoldUi();
    }
  });

  document.addEventListener('click', (e) => {
    if (modeUnfolded && !modeFold.contains(e.target)) {
      modeUnfolded = false;
      updateModeFoldUi();
    }
  });

  const modeObserver = new MutationObserver(() => updateModeFoldUi());
  modeObserver.observe(modePills, {
    attributes: true,
    attributeFilter: ['style']
  });
  for (const pill of modePills.querySelectorAll('.mode-pill')) {
    modeObserver.observe(pill, { attributes: true, attributeFilter: ['class'] });
  }
  updateModeFoldUi();
}

function classifySubbarNodes(nodes) {
  const groups = {
    zoom: [],
    addText: [],
    pencil: [],
    highlight: [],
    view: [],
    loose: []
  };
  let summaryText = '';

  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    if (el.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = el.tagName;
    const txt = (el.textContent || '').trim();

    if (el.classList.contains('eraser-size-wrap')) {
      groups.pencil.push(el);
      continue;
    }

    if (el.classList.contains('hl-swatch')) {
      groups.highlight.push(el);
      continue;
    }

    if (tag === 'SPAN') {
      if (txt === 'Highlight:') {
        continue; // Replaced by Highlight group label
      }
      if (txt.includes('pages') && txt.includes('Ctrl+Scroll')) {
        summaryText = txt.replace(/\s*\(Ctrl\+Scroll.*\)$/, '');
        continue;
      }
      if (txt.startsWith('Editing ') || txt.startsWith('Writing plain text')) {
        el.classList.add('subbar-hint-chip');
        groups.loose.push(el);
        continue;
      }
      groups.loose.push(el);
      continue;
    }

    if (tag === 'SELECT') {
      const optText = el.options?.[0]?.textContent || '';
      if (optText.includes('pt') || optText.startsWith('Text:') || optText.startsWith('Bg:')) {
        groups.addText.push(el);
      } else if (optText.startsWith('Stroke:') || optText.startsWith('Pencil:')) {
        groups.pencil.push(el);
      } else {
        groups.view.push(el);
      }
      continue;
    }

    if (
      txt === 'Zoom -' ||
      txt === 'Zoom +' ||
      txt === 'Reset' ||
      txt === 'Pan / Move' ||
      txt === 'Pan: ON' ||
      txt === 'Rotate 90°' ||
      txt === 'Grid'
    ) {
      groups.zoom.push(el);
      continue;
    }

    if (
      txt.includes('Add Plain Text') ||
      txt.includes('Placing Text') ||
      txt === 'A-' ||
      txt === 'A+' ||
      (txt === 'B' && el.style.fontWeight === '700') ||
      (txt === 'I' && el.style.fontStyle === 'italic')
    ) {
      groups.addText.push(el);
      continue;
    }

    if (
      txt === 'Draw: Pencil' ||
      txt === 'Drawing (Pencil)' ||
      txt === 'Eraser' ||
      txt === 'Eraser: ON' ||
      txt === 'Clear Drawing'
    ) {
      groups.pencil.push(el);
      continue;
    }

    if (txt === 'Clear Highlight' || txt === 'Clear Highlights' || txt === 'Export Highlighted HTML') {
      groups.highlight.push(el);
      continue;
    }

    if (txt === '×' && el.classList.contains('btn-danger')) {
      const prevTxt = (nodes[i - 1]?.textContent || '').trim();
      if (prevTxt.includes('Placing Text')) {
        groups.addText.push(el);
      } else if (prevTxt.includes('Pencil') || prevTxt.includes('Eraser')) {
        groups.pencil.push(el);
      } else {
        groups.highlight.push(el);
      }
      continue;
    }

    if (
      txt === 'Text & Sections' ||
      txt === 'View Pages' ||
      txt === 'Toggle Plain Text' ||
      txt === 'Paper Theme' ||
      txt === 'Copy All Text' ||
      txt === 'Copy All' ||
      txt.startsWith('Wrap:') ||
      txt === 'View Raw Source' ||
      txt === 'View Rendered' ||
      txt === 'View HTML Source' ||
      txt === 'View Rendered Page' ||
      txt === 'Raw JSON' ||
      txt === 'Pretty JSON'
    ) {
      groups.view.push(el);
      continue;
    }

    groups.loose.push(el);
  }

  return { groups, summaryText };
}

function syncOpenFoldDom() {
  if (!subbarLeft) return;
  for (const fold of subbarLeft.querySelectorAll('.tool-fold')) {
    const isOpen = openGroups.has(fold.dataset.foldId);
    fold.classList.toggle('open', isOpen);
    const t = fold.querySelector('.tool-fold-toggle');
    if (t) {
      t.classList.toggle('active', isOpen);
      const caret = t.querySelector('.fold-caret');
      if (caret) caret.textContent = isOpen ? '▴' : '▾';
    }
  }
}

function buildFoldGroup({ id, icon, label, badge, items, forceOpen, accentClass, hideBodyClass, eyeTitle }) {
  const wrap = document.createElement('div');
  const isOpen = forceOpen || openGroups.has(id);
  wrap.className = `tool-fold${isOpen ? ' open' : ''}${accentClass ? ` ${accentClass}` : ''}`;
  wrap.dataset.foldId = id;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = `tool-fold-toggle${isOpen ? ' active' : ''}`;
  toggle.innerHTML = `<span class="fold-icon">${icon}</span><span>${label}</span>${badge ? `<span class="fold-badge">${badge}</span>` : ''}<span class="fold-caret">${isOpen ? '▴' : '▾'}</span>`;

  const body = document.createElement('div');
  body.className = 'tool-fold-body';
  for (const item of items) {
    body.appendChild(item);
  }

  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = openGroups.has(id);
    openGroups.clear();
    if (!wasOpen) openGroups.add(id);
    syncOpenFoldDom();
  });

  wrap.appendChild(toggle);

  if (hideBodyClass) {
    const eyeBtn = document.createElement('button');
    eyeBtn.type = 'button';
    const syncEye = () => {
      const hidden = document.body.classList.contains(hideBodyClass);
      eyeBtn.className = `fold-eye-btn${hidden ? ' is-hidden' : ''}`;
      eyeBtn.innerHTML = hidden ? EYE_OFF_SVG : EYE_OPEN_SVG;
      eyeBtn.title = hidden ? `Show ${eyeTitle}` : `Hide ${eyeTitle}`;
    };
    eyeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      document.body.classList.toggle(hideBodyClass);
      syncEye();
    });
    syncEye();
    wrap.appendChild(eyeBtn);
  }

  wrap.appendChild(body);
  return wrap;
}

function organizeSubbar() {
  if (!subbarLeft || isApplying) return;
  const rawChildren = Array.from(subbarLeft.children);
  if (rawChildren.length === 0) return;
  // Already organized by us
  if (rawChildren.some(el => el.classList.contains('tool-fold'))) return;

  isApplying = true;
  try {
    const { groups, summaryText } = classifySubbarNodes(rawChildren);
    const totalGrouped =
      groups.zoom.length + groups.addText.length + groups.pencil.length + groups.highlight.length + groups.view.length;
    if (totalGrouped === 0) return;

    subbarLeft.innerHTML = '';

    // Loose controls (e.g., Undo, Back, Prev/Next chunk) stay directly clickable first
    for (const el of groups.loose) {
      subbarLeft.appendChild(el);
    }

    if (groups.zoom.length > 0) {
      const pctMatch = summaryText.match(/\d+%/);
      subbarLeft.appendChild(
        buildFoldGroup({
          id: 'zoom',
          icon: '⌕',
          label: 'Zoom',
          badge: pctMatch ? pctMatch[0] : '',
          items: groups.zoom,
          forceOpen: false
        })
      );
    }

    if (groups.view.length > 0) {
      subbarLeft.appendChild(
        buildFoldGroup({
          id: 'view',
          icon: '◧',
          label: 'View Tools',
          badge: '',
          items: groups.view
        })
      );
    }

    if (groups.addText.length > 0) {
      const placingActive = groups.addText.some(el => (el.textContent || '').includes('Placing Text'));
      if (placingActive && !prevPlacingActive) {
        openGroups.clear();
        openGroups.add('addText');
      }
      prevPlacingActive = placingActive;
      subbarLeft.appendChild(
        buildFoldGroup({
          id: 'addText',
          icon: 'T+',
          label: 'Add Text',
          badge: placingActive ? 'Active' : '',
          items: groups.addText,
          forceOpen: false,
          accentClass: placingActive ? 'has-active' : '',
          hideBodyClass: 'hide-text-edits',
          eyeTitle: 'all added text'
        })
      );
    } else {
      prevPlacingActive = false;
    }

    if (groups.pencil.length > 0) {
      const pencilActive = groups.pencil.some(el => {
        const t = (el.textContent || '').trim();
        return t === 'Drawing (Pencil)' || t === 'Eraser: ON';
      });
      if (pencilActive && !prevPencilActive) {
        openGroups.clear();
        openGroups.add('pencil');
      }
      prevPencilActive = pencilActive;
      subbarLeft.appendChild(
        buildFoldGroup({
          id: 'pencil',
          icon: '✏',
          label: 'Pencil',
          badge: pencilActive ? 'Active' : '',
          items: groups.pencil,
          forceOpen: false,
          accentClass: pencilActive ? 'has-active' : '',
          hideBodyClass: 'hide-pencil-edits',
          eyeTitle: 'all pencil drawings'
        })
      );
    } else {
      prevPencilActive = false;
    }

    if (groups.highlight.length > 0) {
      const activeSw = groups.highlight.find(el => el.classList.contains('active'));
      const activeLabel = activeSw ? activeSw.textContent.trim() : '';
      if (activeSw && !prevHlActive) {
        openGroups.clear();
        openGroups.add('highlight');
      }
      prevHlActive = Boolean(activeSw);
      subbarLeft.appendChild(
        buildFoldGroup({
          id: 'highlight',
          icon: '🖍',
          label: 'Highlights',
          badge: activeLabel,
          items: groups.highlight,
          forceOpen: false,
          accentClass: activeSw ? 'has-active' : '',
          hideBodyClass: 'hide-highlight-edits',
          eyeTitle: 'all highlights'
        })
      );
    } else {
      prevHlActive = false;
    }

    if (summaryText) {
      const chip = document.createElement('span');
      chip.className = 'subbar-meta-chip';
      chip.textContent = summaryText;
      subbarLeft.appendChild(chip);
    }
  } finally {
    isApplying = false;
  }
}

if (subbarLeft) {
  const observer = new MutationObserver(() => {
    if (isApplying) return;
    queueMicrotask(organizeSubbar);
  });
  observer.observe(subbarLeft, { childList: true });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openGroups.size > 0) {
      openGroups.clear();
      syncOpenFoldDom();
    }
  });
  organizeSubbar();
}
