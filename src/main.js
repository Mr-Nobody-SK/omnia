import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import * as pdfjsLib from 'pdfjs-dist';
import { PDFDocument, StandardFonts, rgb, LineCapStyle } from 'pdf-lib';
import { marked } from 'marked';
import hljs from 'highlight.js/lib/common';
import 'highlight.js/styles/github-dark.min.css';
import initSqlJs from 'sql.js';
import {
  escapeHtml,
  sanitizeHtml,
  stripRtf,
  parseInWorker,
  extractPageParagraphs,
  uint8ArrayToBase64,
  updateDocxWithEdits
} from './parsers.js';

async function openDialog({ multiple = false, title = 'Open File' } = {}) {
  const paths = await invoke('pick_open_files', { title, multiple: Boolean(multiple) });
  return multiple ? paths : (paths[0] || null);
}

async function saveDialog({ title = 'Save File', defaultPath = 'file', filters = [] } = {}) {
  const f = filters[0] || {};
  return await invoke('pick_save_file', {
    title,
    defaultName: String(defaultPath || 'file'),
    filterName: f.name || 'All Files',
    filterExts: Array.isArray(f.extensions) ? f.extensions : ['*']
  });
}

pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.mjs';

const CODING_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.pyw', '.pyi',
  '.rb', '.php', '.phtml', '.java', '.kt', '.kts', '.scala', '.c', '.h',
  '.cpp', '.hpp', '.cc', '.cxx', '.hh', '.cs', '.go', '.rs', '.swift',
  '.dart', '.lua', '.r', '.pl', '.pm', '.sh', '.bash', '.zsh', '.fish',
  '.ps1', '.psm1', '.psd1', '.bat', '.cmd', '.sql', '.graphql', '.gql',
  '.html', '.htm', '.xhtml', '.css', '.scss', '.sass', '.less', '.vue',
  '.svelte', '.astro', '.json', '.jsonc', '.json5', '.xml', '.xsd', '.xsl',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env', '.properties',
  '.reg', '.inf', '.lock', '.gradle', '.cmake', '.asm', '.s', '.v', '.sv',
  '.vhd', '.vhdl', '.clj', '.cljs', '.ex', '.exs', '.erl', '.hrl', '.hs',
  '.lhs', '.ml', '.mli', '.fs', '.fsx', '.nim', '.zig', '.sol', '.tf',
  '.tfvars', '.proto'
]);

const CODING_FILENAMES = new Set([
  'makefile', 'dockerfile', 'gemfile', 'rakefile', 'procfile', 'cmakelists.txt'
]);

function isCodingFile(meta) {
  if (!meta) return false;
  const ext = (meta.extension || '').toLowerCase();
  const name = (meta.name || '').toLowerCase();
  return CODING_EXTENSIONS.has(ext) || CODING_FILENAMES.has(name);
}

const HL_PDF_COLORS = {
  yellow: { r: 253 / 255, g: 224 / 255, b: 71 / 255 },
  green:  { r: 74 / 255,  g: 222 / 255, b: 128 / 255 },
  red:    { r: 248 / 255, g: 113 / 255, b: 113 / 255 },
  purple: { r: 192 / 255, g: 132 / 255, b: 252 / 255 }
};

function scrollChildIntoViewSafe(el, block = 'center') {
  if (!el) return;
  let container = el.parentElement;
  while (container && container !== document.body) {
    if (
      container.classList.contains('pdf-canvas-area') ||
      container.classList.contains('paper-wrap') ||
      container.classList.contains('code-viewer') ||
      container.classList.contains('edit-canvas-wrap') ||
      container.classList.contains('reader-scroll') ||
      container.classList.contains('grid-scroll') ||
      container.classList.contains('split-pane-body')
    ) {
      break;
    }
    const cs = getComputedStyle(container);
    if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && container.scrollHeight > container.clientHeight + 2) {
      break;
    }
    if (container === els.workspace || container === els.viewerHost || container.classList.contains('app-shell')) {
      container = null;
      break;
    }
    container = container.parentElement;
  }
  if (container && container !== document.body) {
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    const relTop = eRect.top - cRect.top + container.scrollTop;
    const targetTop = block === 'start'
      ? Math.max(0, relTop - 8)
      : Math.max(0, relTop - Math.max(0, (container.clientHeight - eRect.height) / 2));
    container.scrollTo({ top: targetTop, behavior: 'smooth' });
  }
  window.scrollTo(0, 0);
}

function createDomSearcher(getRoot) {
  let hits = [];
  let idx = 0;

  const clearMarks = (root) => {
    if (!root) return;
    for (const m of root.querySelectorAll('mark.find-hit')) {
      const parent = m.parentNode;
      if (parent) {
        parent.replaceChild(document.createTextNode(m.textContent), m);
        parent.normalize();
      }
    }
    hits = [];
    idx = 0;
  };

  const focusHit = () => {
    for (const h of hits) h.classList.remove('current');
    if (!hits.length) return;
    const h = hits[idx];
    h.classList.add('current');
    scrollChildIntoViewSafe(h, 'center');
    els.findCount.textContent = `${idx + 1} / ${hits.length}`;
  };

  return {
    onQuery(q) {
      const root = getRoot();
      clearMarks(root);
      const query = (q || '').trim().toLowerCase();
      if (!root || !query) {
        els.findCount.textContent = '';
        return;
      }
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (!node.nodeValue || !node.parentElement) return NodeFilter.FILTER_REJECT;
          if (node.parentElement.closest('script, style, button')) return NodeFilter.FILTER_REJECT;
          return node.nodeValue.toLowerCase().includes(query) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        }
      });
      const textNodes = [];
      let n;
      while ((n = walker.nextNode())) textNodes.push(n);

      for (const tn of textNodes) {
        const val = tn.nodeValue;
        const lower = val.toLowerCase();
        let pos = 0;
        const frag = document.createDocumentFragment();
        while (true) {
          const hitPos = lower.indexOf(query, pos);
          if (hitPos === -1) {
            if (pos < val.length) frag.appendChild(document.createTextNode(val.slice(pos)));
            break;
          }
          if (hitPos > pos) frag.appendChild(document.createTextNode(val.slice(pos, hitPos)));
          const mark = document.createElement('mark');
          mark.className = 'find-hit';
          mark.textContent = val.slice(hitPos, hitPos + query.length);
          frag.appendChild(mark);
          hits.push(mark);
          pos = hitPos + query.length;
        }
        tn.parentNode.replaceChild(frag, tn);
      }

      if (hits.length) {
        idx = 0;
        focusHit();
      } else {
        els.findCount.textContent = '0 matches';
      }
    },
    onNext() {
      if (!hits.length) return;
      idx = (idx + 1) % hits.length;
      focusHit();
    },
    onPrev() {
      if (!hits.length) return;
      idx = (idx - 1 + hits.length) % hits.length;
      focusHit();
    },
    stepIfMore(delta) {
      if (!hits.length) return false;
      const next = idx + delta;
      if (next >= 0 && next < hits.length) {
        idx = next;
        focusHit();
        return true;
      }
      return false;
    }
  };
}

const state = {
  tabs: [],
  activeTabId: null,
  splitMode: false,
  splitTabId: null,
  splitFilePath: null,
  splitArchiveEntry: null,
  splitSelectedPane: null,
  splitSearchCtrl: null,
  splitSyncScroll: true,
  splitScale: 1.15,
  splitRatioPct: 50,
  filePath: null,
  archiveParent: null,
  archiveEntry: null,
  archiveStack: [],
  modeCache: new Map(),
  mode: 'auto',
  encoding: 'auto',
  resp: null,
  parsed: null,
  docxRawBytes: null,
  editMode: false,
  isDirty: false,
  activeHlColor: null, // 'yellow' | 'green' | 'red' | 'purple' | null
  editableText: null,
  textHighlights: [], // [{ start, end, color }]
  docTextAnnotations: [], // [{ normX, normY, normW, normH, fontSize, color, bg, bold, italic, text }]
  docPencilAnnotations: [], // [{ color, width, points: [{ nx, ny }] }]
  pdfState: null,     // { savePdfFn, applyHighlightFromSelection }
  findQuery: '',
  hexOffset: 0,
  hexPageSize: 4096,
  wordWrap: false,
  paperLight: false,
  activeScrollEl: null,
  undoFn: null,
  readerFullscreen: false,
  readerTextZoom: 1.0,
  zoomInFn: null,
  zoomOutFn: null,
  zoomResetFn: null,
  getZoomLabelFn: null,
  onReaderFullscreenChange: null,
  searchCtrl: null,
  eraserRadiusPx: 14,
  trustedHtmlFiles: new Set(),
  blockedHtmlFiles: new Set()
};

const els = {
  btnOpen: document.getElementById('btnOpen'),
  btnOpenHero: document.getElementById('btnOpenHero'),
  btnEdit: document.getElementById('btnEdit'),
  btnSave: document.getElementById('btnSave'),
  btnCloseFile: document.getElementById('btnCloseFile'),
  btnBackArchive: document.getElementById('btnBackArchive'),
  btnSubBackArchive: document.getElementById('btnSubBackArchive'),
  btnReveal: document.getElementById('btnReveal'),
  btnSplit: document.getElementById('btnSplit'),
  btnReaderMode: document.getElementById('btnReaderMode'),
  btnExitReader: document.getElementById('btnExitReader'),
  readerHud: document.getElementById('readerHud'),
  hudZoomOut: document.getElementById('hudZoomOut'),
  hudZoomIn: document.getElementById('hudZoomIn'),
  hudZoomFit: document.getElementById('hudZoomFit'),
  hudZoomLabel: document.getElementById('hudZoomLabel'),
  themeFold: document.getElementById('themeFold'),
  themeFoldBtn: document.getElementById('themeFoldBtn'),
  themeFoldLabel: document.getElementById('themeFoldLabel'),
  themeMenu: document.getElementById('themeMenu'),
  tabBarWrap: document.getElementById('tabBarWrap'),
  tabBar: document.getElementById('tabBar'),
  tabScrollLeft: document.getElementById('tabScrollLeft'),
  tabScrollRight: document.getElementById('tabScrollRight'),
  tabAddPinned: document.getElementById('tabAddPinned'),
  fileName: document.getElementById('fileName'),
  dirtyDot: document.getElementById('dirtyDot'),
  formatPill: document.getElementById('formatPill'),
  modePills: document.getElementById('modePills'),
  subbar: document.getElementById('subbar'),
  subbarLeft: document.getElementById('subbarLeft'),
  findBox: document.getElementById('findBox'),
  findInput: document.getElementById('findInput'),
  findCount: document.getElementById('findCount'),
  findPrev: document.getElementById('findPrev'),
  findNext: document.getElementById('findNext'),
  findClear: document.getElementById('findClear'),
  workspace: document.getElementById('workspace'),
  welcomeView: document.getElementById('welcomeView'),
  splitContainer: document.getElementById('splitContainer'),
  viewerHost: document.getElementById('viewerHost'),
  splitResizer: document.getElementById('splitResizer'),
  splitPane: document.getElementById('splitPane'),
  splitSubControls: document.getElementById('splitSubControls'),
  splitSourceSelect: document.getElementById('splitSourceSelect'),
  splitBrowseBtn: document.getElementById('splitBrowseBtn'),
  splitZoomOut: document.getElementById('splitZoomOut'),
  splitZoomLbl: document.getElementById('splitZoomLbl'),
  splitZoomIn: document.getElementById('splitZoomIn'),
  splitFitBtn: document.getElementById('splitFitBtn'),
  splitFindGroup: document.getElementById('splitFindGroup'),
  splitFindCount: document.getElementById('splitFindCount'),
  splitFindPrev: document.getElementById('splitFindPrev'),
  splitFindNext: document.getElementById('splitFindNext'),
  splitSyncBtn: document.getElementById('splitSyncBtn'),
  splitCloseBtn: document.getElementById('splitCloseBtn'),
  recentBox: document.getElementById('recentBox'),
  recentList: document.getElementById('recentList'),
  statusLeft: document.getElementById('statusLeft'),
  dragOverlay: document.getElementById('dragOverlay'),
  selectionPopup: document.getElementById('selectionPopup'),
  popCopyBtn: document.getElementById('popCopyBtn'),
  popHlGroup: document.getElementById('popHlGroup'),
  unsavedModal: document.getElementById('unsavedModal'),
  unsavedMsg: document.getElementById('unsavedMsg'),
  modalKeep: document.getElementById('modalKeep'),
  modalDiscard: document.getElementById('modalDiscard'),
  modalCancel: document.getElementById('modalCancel')
};

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, i);
  return `${val >= 10 || i === 0 ? val.toFixed(i === 0 ? 0 : 1) : val.toFixed(2)} ${units[i]}`;
}

function setDirty(dirty) {
  state.isDirty = dirty;
  const tab = getActiveTab();
  if (tab) tab.isDirty = dirty;
  els.dirtyDot.style.display = dirty ? 'inline-block' : 'none';
  if (state.filePath) {
    els.btnSave.style.display = (state.editMode || dirty) ? 'inline-flex' : 'none';
  }
  renderTabBar();
}

function showUnsavedPrompt(fileNameLabel) {
  return new Promise((resolve) => {
    els.unsavedMsg.textContent = `You have unsaved text or highlight changes in "${fileNameLabel || 'this file'}". Do you want to keep (save) them or discard them?`;
    els.unsavedModal.style.display = 'grid';

    const cleanup = (choice) => {
      els.unsavedModal.style.display = 'none';
      els.modalKeep.onclick = null;
      els.modalDiscard.onclick = null;
      els.modalCancel.onclick = null;
      resolve(choice);
    };

    els.modalKeep.onclick = () => cleanup('keep');
    els.modalDiscard.onclick = () => cleanup('discard');
    els.modalCancel.onclick = () => cleanup('cancel');
  });
}

async function ensureSafeToLeave() {
  if (!state.isDirty) return true;
  const choice = await showUnsavedPrompt(state.resp?.meta?.name);
  if (choice === 'cancel') return false;
  if (choice === 'keep') {
    const saved = await saveCurrentFile();
    return saved;
  }
  setDirty(false);
  return true;
}

function getRecents() {
  try { return JSON.parse(localStorage.getItem('ufr_rust_recents') || '[]'); } catch { return []; }
}

function addRecent(p) {
  if (!p || p.includes('::')) return;
  const list = getRecents().filter(x => x !== p);
  list.unshift(p);
  localStorage.setItem('ufr_rust_recents', JSON.stringify(list.slice(0, 8)));
  renderRecents();
}

function renderRecents() {
  const list = getRecents();
  if (list.length === 0) {
    els.recentBox.style.display = 'none';
    return;
  }
  els.recentBox.style.display = 'block';
  els.recentList.innerHTML = '';
  for (const p of list) {
    const item = document.createElement('div');
    item.className = 'recent-item';
    const base = p.split(/[\\/]/).pop();
    item.innerHTML = `<div><div><strong>${escapeHtml(base)}</strong></div><div class="recent-path">${escapeHtml(p)}</div></div><span class="format-chip">Open</span>`;
    item.onclick = () => openPath(p);
    els.recentList.appendChild(item);
  }
}

async function openFilePicker() {
  const selected = await openDialog({
    multiple: true,
    title: 'Open Any Files',
    filters: [{ name: 'All Files (*.*)', extensions: ['*'] }]
  });
  const paths = Array.isArray(selected) ? selected : (selected ? [selected] : []);
  for (const p of paths) {
    if (p) await openPath(p);
  }
}

function getActiveTab() {
  return state.tabs.find(t => t.id === state.activeTabId) || null;
}

function snapshotActiveTab() {
  const tab = getActiveTab();
  if (!tab) return;
  tab.filePath = state.filePath;
  tab.archiveParent = state.archiveParent;
  tab.archiveEntry = state.archiveEntry;
  tab.archiveStack = state.archiveStack;
  tab.modeCache = state.modeCache;
  tab.mode = state.mode;
  tab.encoding = state.encoding;
  tab.resp = state.resp;
  tab.parsed = state.parsed;
  tab.docxRawBytes = state.docxRawBytes;
  tab.editMode = state.editMode;
  tab.isDirty = state.isDirty;
  tab.activeHlColor = state.activeHlColor;
  tab.editableText = state.editableText;
  tab.textHighlights = state.textHighlights;
  tab.docTextAnnotations = state.docTextAnnotations;
  tab.docPencilAnnotations = state.docPencilAnnotations;
  tab.findQuery = state.findQuery;
  tab.hexOffset = state.hexOffset;
  tab.wordWrap = state.wordWrap;
  tab.paperLight = state.paperLight;
  if (state.resp?.meta?.name) tab.title = state.resp.meta.name;
  if (state.activeScrollEl && document.body.contains(state.activeScrollEl)) {
    tab.scrollTop = state.activeScrollEl.scrollTop;
    tab.scrollLeft = state.activeScrollEl.scrollLeft;
  }
}

function applyTabToState(tab) {
  state.activeTabId = tab.id;
  state.filePath = tab.filePath;
  state.archiveParent = tab.archiveParent;
  state.archiveEntry = tab.archiveEntry;
  state.archiveStack = tab.archiveStack;
  state.modeCache = tab.modeCache;
  state.mode = tab.mode;
  state.encoding = tab.encoding;
  state.resp = tab.resp;
  state.parsed = tab.parsed;
  state.docxRawBytes = tab.docxRawBytes;
  state.editMode = tab.editMode;
  state.isDirty = tab.isDirty;
  state.activeHlColor = tab.activeHlColor;
  state.editableText = tab.editableText;
  state.textHighlights = tab.textHighlights;
  state.docTextAnnotations = tab.docTextAnnotations || [];
  state.docPencilAnnotations = tab.docPencilAnnotations || [];
  state.findQuery = tab.findQuery || '';
  state.hexOffset = tab.hexOffset || 0;
  state.wordWrap = Boolean(tab.wordWrap);
  state.paperLight = Boolean(tab.paperLight);
  els.findInput.value = state.findQuery;
  els.dirtyDot.style.display = state.isDirty ? 'inline-block' : 'none';
}

function updateTabScrollArrows() {
  if (!els.tabBar || !els.tabScrollLeft || !els.tabScrollRight) return;
  const overflows = els.tabBar.scrollWidth > els.tabBar.clientWidth + 2;
  els.tabScrollLeft.style.display = overflows ? 'inline-flex' : 'none';
  els.tabScrollRight.style.display = overflows ? 'inline-flex' : 'none';
  if (overflows) {
    els.tabScrollLeft.disabled = els.tabBar.scrollLeft <= 1;
    els.tabScrollRight.disabled = els.tabBar.scrollLeft + els.tabBar.clientWidth >= els.tabBar.scrollWidth - 1;
  }
}

if (els.tabScrollLeft) {
  els.tabScrollLeft.onclick = () => {
    els.tabBar?.scrollBy({ left: -240, behavior: 'smooth' });
  };
}
if (els.tabScrollRight) {
  els.tabScrollRight.onclick = () => {
    els.tabBar?.scrollBy({ left: 240, behavior: 'smooth' });
  };
}
if (els.tabAddPinned) {
  els.tabAddPinned.onclick = openFilePicker;
}
if (els.tabBar) {
  els.tabBar.addEventListener('scroll', updateTabScrollArrows, { passive: true });
  els.tabBar.addEventListener('wheel', (e) => {
    if (els.tabBar.scrollWidth > els.tabBar.clientWidth + 2 && (Math.abs(e.deltaY) > 0 || Math.abs(e.deltaX) > 0)) {
      e.preventDefault();
      els.tabBar.scrollLeft += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      updateTabScrollArrows();
    }
  }, { passive: false });
}
window.addEventListener('resize', updateTabScrollArrows);

function renderTabBar() {
  if (!els.tabBar) return;
  if (state.tabs.length === 0) {
    if (els.tabBarWrap) els.tabBarWrap.style.display = 'none';
    els.tabBar.innerHTML = '';
    updateTabScrollArrows();
    return;
  }
  if (els.tabBarWrap) els.tabBarWrap.style.display = 'flex';
  els.tabBar.innerHTML = '';
  let activeEl = null;
  for (const tab of state.tabs) {
    const el = document.createElement('div');
    el.className = `file-tab${tab.id === state.activeTabId ? ' active' : ''}`;
    el.title = tab.filePath || tab.title;
    if (tab.id === state.activeTabId) activeEl = el;

    const title = document.createElement('span');
    title.className = 'tab-title';
    title.textContent = tab.title || 'Untitled';
    el.appendChild(title);

    if (tab.isDirty) {
      const dot = document.createElement('span');
      dot.className = 'tab-dirty-dot';
      dot.title = 'Unsaved changes';
      el.appendChild(dot);
    }

    const closeBtn = document.createElement('button');
    closeBtn.className = 'tab-close';
    closeBtn.type = 'button';
    closeBtn.title = 'Close tab';
    closeBtn.textContent = '×';
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    };
    el.appendChild(closeBtn);

    el.onclick = () => switchToTab(tab.id);
    el.onauxclick = (e) => {
      if (e.button === 1) {
        e.preventDefault();
        closeTab(tab.id);
      }
    };
    els.tabBar.appendChild(el);
  }

  requestAnimationFrame(() => {
    if (activeEl && els.tabBar) {
      const left = activeEl.offsetLeft;
      const right = left + activeEl.offsetWidth;
      if (left < els.tabBar.scrollLeft) {
        els.tabBar.scrollLeft = Math.max(0, left - 8);
      } else if (right > els.tabBar.scrollLeft + els.tabBar.clientWidth) {
        els.tabBar.scrollLeft = right - els.tabBar.clientWidth + 8;
      }
    }
    updateTabScrollArrows();
  });

  if (typeof saveSessionToStorage === 'function') {
    saveSessionToStorage();
  }
  if (typeof syncSplitSourceSelect === 'function') {
    syncSplitSourceSelect();
  }
}

function showWelcomeScreen() {
  state.filePath = null;
  state.archiveParent = null;
  state.archiveEntry = null;
  state.archiveStack = [];
  state.modeCache = new Map();
  state.resp = null;
  state.parsed = null;
  state.docxRawBytes = null;
  state.editableText = null;
  state.docTextAnnotations = [];
  state.docPencilAnnotations = [];
  state.editMode = false;
  state.pdfState = null;
  state.activeHlColor = null;
  state.isDirty = false;
  state.splitMode = false;
  document.body.classList.remove('split-reading-mode');

  els.dirtyDot.style.display = 'none';
  els.welcomeView.style.display = 'flex';
  if (els.splitContainer) els.splitContainer.style.display = 'none';
  if (els.splitResizer) els.splitResizer.style.display = 'none';
  if (els.splitPane) els.splitPane.style.display = 'none';
  els.viewerHost.style.display = 'none';
  els.viewerHost.innerHTML = '';
  if (els.splitSubControls) els.splitSubControls.style.display = 'none';
  if (els.splitFindGroup) els.splitFindGroup.style.display = 'none';
  els.subbar.style.display = 'none';
  els.modePills.style.display = 'none';
  els.btnEdit.style.display = 'none';
  els.btnSave.style.display = 'none';
  els.btnCloseFile.style.display = 'none';
  els.btnBackArchive.style.display = 'none';
  els.btnSubBackArchive.style.display = 'none';
  els.btnReveal.style.display = 'none';
  if (els.btnSplit) els.btnSplit.style.display = 'none';
  els.btnReaderMode.style.display = 'none';
  els.formatPill.style.display = 'none';
  els.fileName.textContent = 'No file opened';
  els.statusLeft.textContent = 'Ready — drop any file or press Ctrl+O';
  hideSelectionPopup();
  renderTabBar();
}

async function switchToTab(tabId) {
  if (tabId === state.activeTabId) return;
  const target = state.tabs.find(t => t.id === tabId);
  if (!target) return;
  hideSelectionPopup();
  snapshotActiveTab();
  applyTabToState(target);
  renderTabBar();
  if (target.resp && target.parsed) {
    renderCurrent();
    setTimeout(() => {
      if (state.activeScrollEl && document.body.contains(state.activeScrollEl)) {
        state.activeScrollEl.scrollTop = target.scrollTop || 0;
        state.activeScrollEl.scrollLeft = target.scrollLeft || 0;
      }
    }, 30);
  } else {
    await loadCurrent();
  }
}

async function closeTab(tabId) {
  const idx = state.tabs.findIndex(t => t.id === tabId);
  if (idx === -1) return;
  if (tabId !== state.activeTabId && state.tabs[idx].isDirty) {
    await switchToTab(tabId);
  }
  if (tabId === state.activeTabId && !(await ensureSafeToLeave())) return;

  const closingActive = tabId === state.activeTabId;
  state.tabs.splice(idx, 1);

  if (state.splitTabId === tabId) {
    state.splitTabId = null;
  }

  if (state.tabs.length === 0) {
    state.activeTabId = null;
    if (state.readerFullscreen) await setReaderFullscreen(false);
    showWelcomeScreen();
    return;
  }

  if (closingActive) {
    const nextTab = state.tabs[Math.min(idx, state.tabs.length - 1)];
    applyTabToState(nextTab);
    renderTabBar();
    renderCurrent();
  } else {
    renderTabBar();
  }
}

async function closeCurrentFile() {
  if (state.activeTabId) {
    await closeTab(state.activeTabId);
  } else {
    if (!(await ensureSafeToLeave())) return;
    if (state.readerFullscreen) await setReaderFullscreen(false);
    showWelcomeScreen();
  }
}

async function openPath(filePath, mode = 'auto', encoding = 'auto') {
  const existing = state.tabs.find(t => t.filePath === filePath && !t.archiveEntry && mode === 'auto' && encoding === 'auto');
  if (existing) {
    await switchToTab(existing.id);
    return;
  }

  snapshotActiveTab();
  const id = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const newTab = {
    id,
    title: filePath.split(/[\\/]/).pop() || 'File',
    filePath,
    archiveParent: null,
    archiveEntry: null,
    archiveStack: [],
    modeCache: new Map(),
    mode,
    encoding,
    resp: null,
    parsed: null,
    docxRawBytes: null,
    editMode: false,
    isDirty: false,
    activeHlColor: null,
    editableText: null,
    textHighlights: [],
    docTextAnnotations: [],
    docPencilAnnotations: [],
    findQuery: '',
    hexOffset: 0,
    wordWrap: state.wordWrap,
    paperLight: state.paperLight,
    pdfDraft: null,
    scrollTop: 0,
    scrollLeft: 0
  };
  state.tabs.push(newTab);
  applyTabToState(newTab);
  renderTabBar();
  await loadCurrent();
  addRecent(filePath);
}

async function openArchiveEntry(archivePath, entryPath) {
  if (!(await ensureSafeToLeave())) return;
  if (state.resp && state.parsed) {
    state.archiveStack.push({
      filePath: state.filePath,
      archiveParent: state.archiveParent,
      archiveEntry: state.archiveEntry,
      mode: state.mode,
      encoding: state.encoding,
      resp: state.resp,
      parsed: state.parsed,
      docxRawBytes: state.docxRawBytes,
      editableText: state.editableText,
      textHighlights: state.textHighlights,
      docTextAnnotations: state.docTextAnnotations,
      docPencilAnnotations: state.docPencilAnnotations
    });
  }
  const tab = getActiveTab();
  if (tab) tab.pdfDraft = null;
  state.archiveParent = archivePath;
  state.archiveEntry = entryPath;
  state.filePath = archivePath;
  state.mode = 'auto';
  state.encoding = 'auto';
  state.docxRawBytes = null;
  state.editableText = null;
  state.docTextAnnotations = [];
  state.docPencilAnnotations = [];
  state.editMode = false;
  state.activeHlColor = null;
  state.hexOffset = 0;
  state.findQuery = '';
  els.findInput.value = '';
  setDirty(false);
  await loadCurrent();
}

async function goBackArchive() {
  if (!(await ensureSafeToLeave())) return;
  const prev = state.archiveStack.pop();
  if (prev) {
    state.filePath = prev.filePath;
    state.archiveParent = prev.archiveParent;
    state.archiveEntry = prev.archiveEntry;
    state.mode = prev.mode;
    state.encoding = prev.encoding;
    state.resp = prev.resp;
    state.parsed = prev.parsed;
    state.docxRawBytes = prev.docxRawBytes;
    state.editableText = prev.editableText;
    state.textHighlights = prev.textHighlights || [];
    state.docTextAnnotations = prev.docTextAnnotations || [];
    state.docPencilAnnotations = prev.docPencilAnnotations || [];
    state.pdfState = null;
    const tab = getActiveTab();
    if (tab) {
      tab.pdfDraft = null;
      tab.title = prev.resp?.meta?.name || tab.title;
    }
    state.editMode = false;
    state.activeHlColor = null;
    state.findQuery = '';
    els.findInput.value = '';
    setDirty(false);
    renderCurrent();
  } else if (state.archiveParent) {
    await openPath(state.archiveParent);
  }
}

async function loadCurrent() {
  hideSelectionPopup();
  const reqPath = state.archiveParent || state.filePath;
  const reqEntry = state.archiveEntry || null;
  const cacheKey = `${reqPath}::${reqEntry || ''}::${state.mode}::${state.encoding}`;

  if (state.modeCache.has(cacheKey)) {
    const cached = state.modeCache.get(cacheKey);
    state.resp = cached.resp;
    state.parsed = cached.parsed;
    state.docxRawBytes = cached.docxRawBytes;
    state.editableText = cached.editableText;
    state.textHighlights = cached.textHighlights;
    state.docTextAnnotations = cached.docTextAnnotations || [];
    state.docPencilAnnotations = cached.docPencilAnnotations || [];
    state.pdfState = null;
    renderCurrent();
    return;
  }

  els.statusLeft.textContent = 'Reading file...';
  try {
    const resp = await invoke('open_and_read_file', {
      req: {
        filePath: reqPath,
        mode: state.mode,
        encoding: state.encoding,
        archiveEntry: reqEntry
      }
    });
    state.resp = resp;
    state.pdfState = null;
    state.docxRawBytes = null;

    let parsed = null;
    if (resp.kind === 'zip_or_office') {
      const rawBuf = await invoke('read_file_bytes', { filePath: reqPath, archiveEntry: reqEntry, offset: null, length: null });
      const u8 = new Uint8Array(rawBuf);
      parsed = await parseInWorker('zip_or_office', { bytes: u8, resp });
      if (parsed?.isDocx) state.docxRawBytes = u8;
    } else if (resp.kind === 'spreadsheet') {
      const rawBuf = await invoke('read_file_bytes', { filePath: reqPath, archiveEntry: reqEntry, offset: null, length: null });
      parsed = await parseInWorker('spreadsheet', { bytes: new Uint8Array(rawBuf), formatLabel: resp.formatLabel });
    } else if (resp.kind === 'sqlite' || resp.kind === 'image') {
      const rawBuf = await invoke('read_file_bytes', { filePath: reqPath, archiveEntry: reqEntry, offset: null, length: null });
      resp.rawBytes = new Uint8Array(rawBuf);
      parsed = { viewer: resp.kind, ...resp };
    } else if (resp.kind === 'csv') {
      parsed = await parseInWorker('csv', { text: resp.text || '', isTsv: resp.meta.extension === '.tsv' });
    } else if (resp.kind === 'rtf') {
      parsed = { viewer: 'document-text', formatLabel: resp.formatLabel, text: stripRtf(resp.text || ''), rawText: resp.text || '' };
    } else {
      parsed = { viewer: resp.kind, ...resp };
    }

    state.parsed = parsed;
    // Defer heavy flattening of spreadsheets/EPUBs/presentations until Edit is actually opened
    state.editableText = typeof resp.text === 'string' ? resp.text : null;
    if (!state.archiveEntry && resp.kind !== 'pdf') {
      try {
        state.textHighlights = await invoke('load_file_highlights', { filePath: resp.meta.path });
      } catch {
        state.textHighlights = [];
      }
      try {
        const annRes = await invoke('load_file_annotations', { filePath: resp.meta.path });
        state.docTextAnnotations = Array.isArray(annRes?.textNotes) ? annRes.textNotes : [];
        state.docPencilAnnotations = Array.isArray(annRes?.pencilStrokes) ? annRes.pencilStrokes : [];
      } catch {
        state.docTextAnnotations = [];
        state.docPencilAnnotations = [];
      }
    } else {
      state.textHighlights = [];
      state.docTextAnnotations = [];
      state.docPencilAnnotations = [];
    }

    state.modeCache.set(cacheKey, {
      resp: state.resp,
      parsed: state.parsed,
      docxRawBytes: state.docxRawBytes,
      editableText: state.editableText,
      textHighlights: state.textHighlights,
      docTextAnnotations: state.docTextAnnotations,
      docPencilAnnotations: state.docPencilAnnotations
    });

    const curTab = getActiveTab();
    if (curTab && resp?.meta?.name) {
      curTab.title = state.archiveEntry ? `${resp.meta.name} (ZIP)` : resp.meta.name;
    }
    renderTabBar();
    renderCurrent();
  } catch (err) {
    els.welcomeView.style.display = 'none';
    if (els.splitContainer) els.splitContainer.style.display = 'flex';
    els.viewerHost.style.display = 'flex';
    const msg = err?.message ? err.message : String(err);
    els.viewerHost.innerHTML = `<div class="reader-scroll"><div class="info-card" style="max-width:640px;margin:40px auto;border-color:#ef4444;"><h3 style="color:#fca5a5;">Unable to read file</h3><p>${escapeHtml(msg)}</p></div></div>`;
    els.statusLeft.textContent = 'Error opening file';
    renderTabBar();
  }
}

function ensureEditableText() {
  if (state.editableText === null || state.editableText === undefined) {
    state.editableText = state.resp ? extractPlainTextForEdit(state.resp, state.parsed) : '';
  }
  return state.editableText;
}

function syncParsedTextAfterEdit() {
  if (!state.parsed || state.editableText === null) return;
  if (state.parsed.viewer === 'document-html' || state.parsed.viewer === 'document-text') {
    state.parsed.plainText = state.editableText;
    if (state.parsed.isDocx || state.textHighlights.length > 0 || state.isDirty) {
      const paras = state.editableText.split(/\n/).map(line => `<p>${buildHighlightedHtml(line, [])}</p>`);
      state.parsed.html = sanitizeHtml(
        state.textHighlights.length > 0
          ? `<div class="edit-plain-surface" style="border:none;padding:0;min-height:auto;background:transparent;">${buildHighlightedHtml(state.editableText, state.textHighlights)}</div>`
          : paras.join('\n')
      );
      state.parsed.text = state.editableText;
    }
  }
  for (const cached of state.modeCache.values()) {
    if (cached.resp?.meta?.path === state.resp?.meta?.path) {
      cached.docxRawBytes = state.docxRawBytes;
      cached.editableText = state.editableText;
      cached.textHighlights = state.textHighlights;
      cached.docTextAnnotations = state.docTextAnnotations;
      cached.docPencilAnnotations = state.docPencilAnnotations;
      cached.parsed = state.parsed;
    }
  }
}

function extractPlainTextForEdit(resp, parsed) {
  if (typeof resp.text === 'string') return resp.text;
  if (parsed?.plainText) return parsed.plainText;
  if (parsed?.rawText) return parsed.rawText;
  if (parsed?.slides) {
    return parsed.slides.map(s => `--- Slide ${s.number} ---\n${s.paragraphs.join('\n')}${s.notes ? `\n[Notes] ${s.notes}` : ''}`).join('\n\n');
  }
  if (parsed?.sheets) {
    return parsed.sheets.map(sh => `=== ${sh.name} ===\n` + sh.rows.map(r => r.join('\t')).join('\n')).join('\n\n');
  }
  if (parsed?.chapters) {
    return parsed.chapters.map((c, i) => `=== Chapter ${i + 1} ===\n${c.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}`).join('\n\n');
  }
  if (resp.strings && resp.strings.length > 0) {
    return resp.strings.map(s => s.text).join('\n');
  }
  return '';
}

function canEditCurrentFile(resp, parsed) {
  if (!resp || !parsed) return false;
  if (state.mode === 'hex' || state.mode === 'info' || state.mode === 'strings') return false;
  if (parsed.viewer === 'pdf' || isCodingFile(resp.meta)) return true;
  if (['archive', 'image', 'sqlite', 'binary-smart', 'hex', 'info', 'strings'].includes(parsed.viewer)) {
    return state.mode === 'text';
  }
  return Boolean(
    parsed.isDocx ||
    ['code', 'markdown', 'document-html', 'document-text', 'presentation', 'epub', 'spreadsheet'].includes(parsed.viewer) ||
    ['code', 'markdown', 'csv', 'rtf'].includes(resp.kind) ||
    state.mode === 'text'
  );
}

function isNativeTextEditable(resp, parsed = state.parsed) {
  if (!resp || state.archiveEntry) return false;
  if (parsed?.isDocx) return true;
  if (isCodingFile(resp.meta)) return false;
  if (resp.meta?.partialRead) return false;
  return ['code', 'markdown', 'csv', 'rtf'].includes(resp.kind) || state.mode === 'text';
}

function updateReaderHudLabel() {
  if (!els.hudZoomLabel) return;
  els.hudZoomLabel.textContent = state.getZoomLabelFn
    ? state.getZoomLabelFn()
    : `${Math.round(state.readerTextZoom * 100)}%`;
}

function applyDefaultTextZoom(next) {
  state.readerTextZoom = Math.max(0.6, Math.min(2.4, Math.round(next * 100) / 100));
  document.documentElement.style.setProperty('--reader-zoom', String(state.readerTextZoom));
  updateReaderHudLabel();
}

function renderCurrent() {
  state.activeScrollEl = null;
  state.undoFn = null;
  state.onReaderFullscreenChange = null;
  state.zoomInFn = () => applyDefaultTextZoom(state.readerTextZoom + 0.12);
  state.zoomOutFn = () => applyDefaultTextZoom(state.readerTextZoom - 0.12);
  state.zoomResetFn = () => applyDefaultTextZoom(1.0);
  state.getZoomLabelFn = () => `${Math.round(state.readerTextZoom * 100)}%`;
  state.searchCtrl = null;
  const resp = state.resp;
  const parsed = state.parsed;
  const meta = resp.meta;
  const editable = canEditCurrentFile(resp, parsed);
  if (!editable && state.editMode) state.editMode = false;
  const inArchiveEntry = state.archiveStack.length > 0 || Boolean(state.archiveEntry);

  els.welcomeView.style.display = 'none';
  if (els.splitContainer) els.splitContainer.style.display = 'flex';
  els.viewerHost.style.display = 'flex';
  els.modePills.style.display = 'flex';
  if (state.splitMode) {
    els.btnEdit.style.display = (editable && state.splitSelectedPane) ? 'inline-flex' : 'none';
    document.body.classList.toggle('split-has-selection', Boolean(state.splitSelectedPane));
    document.body.classList.toggle('split-editing', Boolean(state.editMode));
  } else {
    els.btnEdit.style.display = editable ? 'inline-flex' : 'none';
    document.body.classList.remove('split-has-selection', 'split-editing');
  }
  els.btnCloseFile.style.display = 'inline-flex';
  els.btnReveal.style.display = state.filePath ? 'inline-flex' : 'none';
  if (els.btnSplit) {
    els.btnSplit.style.display = 'inline-flex';
    els.btnSplit.classList.toggle('btn-primary', state.splitMode);
  }
  els.btnReaderMode.style.display = 'inline-flex';
  els.btnBackArchive.style.display = inArchiveEntry ? 'inline-flex' : 'none';
  els.btnSubBackArchive.style.display = inArchiveEntry ? 'inline-flex' : 'none';

  els.btnEdit.classList.toggle('btn-primary', state.editMode);
  els.btnEdit.textContent = state.editMode
    ? 'Editing (Done)'
    : state.splitMode
      ? (state.splitSelectedPane === 'right' ? 'Edit Right PDF' : state.splitSelectedPane === 'left' ? 'Edit Left PDF' : 'Edit')
      : 'Edit';
  els.btnSave.style.display = ((editable && state.editMode) || state.isDirty) ? 'inline-flex' : 'none';

  els.fileName.textContent = state.archiveEntry
    ? `${meta.name} (inside ${state.archiveParent.split(/[\\/]/).pop()})`
    : meta.name;

  els.formatPill.textContent = parsed.formatLabel || resp.formatLabel || 'File';
  els.formatPill.style.display = 'inline-block';

  for (const btn of els.modePills.querySelectorAll('.mode-pill')) {
    btn.classList.toggle('active', btn.dataset.mode === state.mode);
  }

  els.subbar.style.display = 'flex';
  els.subbarLeft.innerHTML = '';

  els.findBox.style.display = 'none';
  els.findCount.textContent = '';

  const partial = meta.partialRead ? ` • Previewing first ${formatBytes(meta.sampleSize)} (use Hex mode for full file)` : '';
  els.statusLeft.textContent = `${meta.name} — ${formatBytes(meta.size)}${meta.magicLabel ? ` • ${meta.magicLabel}` : ''}${partial}`;

  els.viewerHost.innerHTML = '';

  // Respect explicit Hex/Strings/Info mode switches even on PDF or parsed files
  const activeView = state.mode === 'hex' ? 'hex'
    : state.mode === 'info' ? 'info'
    : state.mode === 'strings' ? 'strings'
    : parsed.viewer;

  // PDF always uses the dedicated PDF viewer in Smart mode (handles View & Edit+Highlight+AddText natively)
  if (activeView === 'pdf') {
    renderPdf(meta, resp);
    return;
  }

  // Non-PDF Edit Mode: Plain-text editor + Yellow/Green/Red/Purple Highlighter!
  if (state.editMode) {
    renderPlainTextEditor(meta, resp);
    return;
  }

  switch (activeView) {
    case 'code':
    case 'json':
    case 'markdown':
    case 'html':
      renderCodeOrRichText(meta, resp);
      break;
    case 'document-html':
    case 'document-text':
      renderDocument(parsed);
      break;
    case 'presentation':
      renderPresentation(parsed);
      break;
    case 'epub':
      renderEpub(parsed);
      break;
    case 'spreadsheet':
      renderSpreadsheet(parsed);
      break;
    case 'sqlite':
      renderSqlite(resp);
      break;
    case 'archive':
      renderArchive(meta, parsed);
      break;
    case 'image':
      renderImage(meta, resp);
      break;
    case 'strings':
    case 'binary-smart':
      renderBinarySmart(resp);
      break;
    case 'hex':
      renderHexViewer(meta);
      break;
    case 'info':
    default:
      renderInfo(meta);
  }
}

/* ---------- PLAIN TEXT & HIGHLIGHT EDITOR (ANY FILE) ---------- */
function isRangeCoveredByColor(list, start, end, color) {
  if (!color || color === 'clear' || start >= end) return false;
  const segs = list
    .filter(h => h.color === color && h.end > start && h.start < end)
    .sort((a, b) => a.start - b.start);
  let cursor = start;
  for (const s of segs) {
    if (s.start > cursor) return false;
    cursor = Math.max(cursor, s.end);
    if (cursor >= end) return true;
  }
  return cursor >= end;
}

function mergeHighlights(list, start, end, color) {
  if (start >= end) return list;
  const effectiveColor = (color !== 'clear' && isRangeCoveredByColor(list, start, end, color))
    ? 'clear'
    : color;

  const next = [];
  for (const h of list) {
    if (h.end <= start || h.start >= end) {
      next.push(h);
    } else {
      if (h.start < start) next.push({ start: h.start, end: start, color: h.color });
      if (h.end > end) next.push({ start: end, end: h.end, color: h.color });
    }
  }
  if (effectiveColor !== 'clear') {
    next.push({ start, end, color: effectiveColor });
  }
  next.sort((a, b) => a.start - b.start);

  // Merge adjacent touching highlights of the same color so ranges stay clean
  const coalesced = [];
  for (const h of next) {
    const prev = coalesced[coalesced.length - 1];
    if (prev && prev.color === h.color && prev.end >= h.start) {
      prev.end = Math.max(prev.end, h.end);
    } else {
      coalesced.push({ ...h });
    }
  }
  return coalesced;
}

function buildHighlightedHtml(text, highlights) {
  if (!highlights || highlights.length === 0) return escapeHtml(text);
  const sorted = [...highlights]
    .filter(h => h.start < h.end && h.start < text.length)
    .sort((a, b) => a.start - b.start);
  let html = '';
  let cursor = 0;
  for (const h of sorted) {
    const s = Math.max(cursor, h.start);
    const e = Math.min(text.length, h.end);
    if (s > cursor) html += escapeHtml(text.slice(cursor, s));
    if (e > s) html += `<mark class="hl-${escapeHtml(h.color)}" data-hl="${escapeHtml(h.color)}">${escapeHtml(text.slice(s, e))}</mark>`;
    cursor = Math.max(cursor, e);
  }
  if (cursor < text.length) html += escapeHtml(text.slice(cursor));
  return html;
}

function getSelectionOffsetsIn(container) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return null;

  const preStart = document.createRange();
  preStart.selectNodeContents(container);
  preStart.setEnd(range.startContainer, range.startOffset);
  const start = preStart.toString().length;

  const preEnd = document.createRange();
  preEnd.selectNodeContents(container);
  preEnd.setEnd(range.endContainer, range.endOffset);
  const end = preEnd.toString().length;

  return start < end ? { start, end } : null;
}

function extractHighlightsFromDom(container) {
  const marks = [];
  let offset = 0;
  const walk = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      offset += node.nodeValue.length;
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.tagName === 'BR') {
        offset += 1;
        return;
      }
      const start = offset;
      for (const child of node.childNodes) walk(child);
      const end = offset;
      const col = node.dataset?.hl;
      if (col && end > start) marks.push({ start, end, color: col });
    }
  };
  walk(container);
  return marks;
}

function updateEraserCursorCss(radiusPx) {
  const r = Math.max(4, Math.min(36, Number(radiusPx) || 14));
  const box = Math.max(14, Math.min(64, Math.round(r * 2 + 4)));
  const c = Math.round(box / 2);
  const cr = Math.max(4, Math.round(r));
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${box}' height='${box}' viewBox='0 0 ${box} ${box}'><circle cx='${c}' cy='${c}' r='${cr}' fill='rgba(255,255,255,0.6)' stroke='%23ef4444' stroke-width='2'/></svg>`;
  document.documentElement.style.setProperty('--eraser-cursor', `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}") ${c} ${c}, cell`);
}
updateEraserCursorCss(state.eraserRadiusPx);

function buildEraserSizeControl() {
  const wrap = document.createElement('div');
  wrap.className = 'eraser-size-wrap';
  wrap.title = 'Adjust eraser size';
  const lbl = document.createElement('span');
  lbl.textContent = 'Size';
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.className = 'eraser-slider';
  slider.min = '4';
  slider.max = '36';
  slider.step = '1';
  slider.value = String(state.eraserRadiusPx);
  const valSpan = document.createElement('span');
  valSpan.className = 'eraser-size-val';
  valSpan.textContent = `${state.eraserRadiusPx}px`;
  slider.addEventListener('input', () => {
    state.eraserRadiusPx = Number(slider.value);
    valSpan.textContent = `${state.eraserRadiusPx}px`;
    updateEraserCursorCss(state.eraserRadiusPx);
  });
  wrap.appendChild(lbl);
  wrap.appendChild(slider);
  wrap.appendChild(valSpan);
  return wrap;
}

function distPointToSegSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  const ex = px - projX;
  const ey = py - projY;
  return ex * ex + ey * ey;
}

function erasePencilStrokesSwept(pencilAnnotations, pageIndexOrNull, sweepPairs, rectW, rectH, scaleFactor = 1, rubberRadiusPx = 14) {
  if (!sweepPairs.length) return false;
  let sMinX = Infinity, sMinY = Infinity, sMaxX = -Infinity, sMaxY = -Infinity;
  for (const [x1, y1, x2, y2] of sweepPairs) {
    if (x1 < sMinX) sMinX = x1;
    if (x2 < sMinX) sMinX = x2;
    if (x1 > sMaxX) sMaxX = x1;
    if (x2 > sMaxX) sMaxX = x2;
    if (y1 < sMinY) sMinY = y1;
    if (y2 < sMinY) sMinY = y2;
    if (y1 > sMaxY) sMaxY = y1;
    if (y2 > sMaxY) sMaxY = y2;
  }

  let pageChanged = false;
  const nextList = [];
  const pushValidFrag = (frag, strokeTemplate, wasSplit) => {
    if (frag.length === 0) return;
    if (wasSplit) {
      if (frag.length < 2) return;
      let arcLen = 0;
      for (let i = 1; i < frag.length; i++) {
        arcLen += Math.hypot((frag[i].nx - frag[i - 1].nx) * rectW, (frag[i].ny - frag[i - 1].ny) * rectH);
        if (arcLen >= 4.5) break;
      }
      if (arcLen < 4.5) return;
    }
    nextList.push({ ...strokeTemplate, points: frag });
  };

  for (const s of pencilAnnotations) {
    const matchPage = pageIndexOrNull === null || s.pageIndex === pageIndexOrNull;
    if (!matchPage || !s.points || s.points.length === 0) {
      nextList.push(s);
      continue;
    }

    const hitRadius = rubberRadiusPx + (s.width || 3.5) * scaleFactor * 0.45;
    const hitSq = hitRadius * hitRadius;

    let bMinX = Infinity, bMinY = Infinity, bMaxX = -Infinity, bMaxY = -Infinity;
    for (const pt of s.points) {
      const px = pt.nx * rectW;
      const py = pt.ny * rectH;
      if (px < bMinX) bMinX = px;
      if (px > bMaxX) bMaxX = px;
      if (py < bMinY) bMinY = py;
      if (py > bMaxY) bMaxY = py;
    }
    if (bMaxX < sMinX - hitRadius || bMinX > sMaxX + hitRadius || bMaxY < sMinY - hitRadius || bMinY > sMaxY + hitRadius) {
      nextList.push(s);
      continue;
    }

    const stepPx = Math.max(3, hitRadius * 0.38);
    let curSeg = [];
    let strokeHit = false;
    const nPts = s.points.length;

    const testHit = (px, py) => {
      for (let k = 0; k < sweepPairs.length; k++) {
        const seg = sweepPairs[k];
        if (distPointToSegSq(px, py, seg[0], seg[1], seg[2], seg[3]) <= hitSq) return true;
      }
      return false;
    };

    for (let i = 0; i < nPts; i++) {
      const a = s.points[i];
      const ax = a.nx * rectW;
      const ay = a.ny * rectH;
      if (testHit(ax, ay)) {
        strokeHit = true;
        if (curSeg.length > 0) {
          pushValidFrag(curSeg, s, true);
          curSeg = [];
        }
      } else {
        curSeg.push(a);
      }

      if (i + 1 < nPts) {
        const b = s.points[i + 1];
        const bx = b.nx * rectW;
        const by = b.ny * rectH;
        const segLen = Math.hypot(bx - ax, by - ay);
        if (segLen > stepPx) {
          const steps = Math.min(48, Math.ceil(segLen / stepPx));
          for (let st = 1; st < steps; st++) {
            const t = st / steps;
            const mx = ax + (bx - ax) * t;
            const my = ay + (by - ay) * t;
            if (testHit(mx, my)) {
              strokeHit = true;
              if (curSeg.length > 0) {
                pushValidFrag(curSeg, s, true);
                curSeg = [];
              }
            } else {
              curSeg.push({ nx: a.nx + (b.nx - a.nx) * t, ny: a.ny + (b.ny - a.ny) * t });
            }
          }
        }
      }
    }

    if (!strokeHit) {
      nextList.push(s);
    } else {
      pageChanged = true;
      pushValidFrag(curSeg, s, true);
    }
  }

  if (pageChanged) {
    pencilAnnotations.length = 0;
    pencilAnnotations.push(...nextList);
  }
  return pageChanged;
}

function startSweptEraserSession({ e, targetEl, pencilAnnotations, pageIndexOrNull, getScale, onRender, onCommit }) {
  let erasedAny = false;
  let lastX = e.clientX;
  let lastY = e.clientY;
  let pendingClientSweeps = [[e.clientX, e.clientY, e.clientX, e.clientY]];
  let rafId = 0;

  const flush = () => {
    rafId = 0;
    if (!pendingClientSweeps.length) return;
    const rect = targetEl.getBoundingClientRect();
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    const localSweeps = pendingClientSweeps.map(([x1, y1, x2, y2]) => [
      x1 - rect.left, y1 - rect.top, x2 - rect.left, y2 - rect.top
    ]);
    pendingClientSweeps = [];
    if (erasePencilStrokesSwept(pencilAnnotations, pageIndexOrNull, localSweeps, w, h, getScale(), state.eraserRadiusPx)) {
      erasedAny = true;
      onRender();
    }
  };

  flush();

  const onEraseMove = (mv) => {
    pendingClientSweeps.push([lastX, lastY, mv.clientX, mv.clientY]);
    lastX = mv.clientX;
    lastY = mv.clientY;
    if (!rafId) rafId = requestAnimationFrame(flush);
  };

  const onEraseUp = () => {
    window.removeEventListener('mousemove', onEraseMove);
    window.removeEventListener('mouseup', onEraseUp);
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    flush();
    onCommit(erasedAny);
  };

  window.addEventListener('mousemove', onEraseMove);
  window.addEventListener('mouseup', onEraseUp);
}

function renderDocAnnotationsReadOnly(container, textNotes, pencilStrokes) {
  if (!container) return;
  for (const old of container.querySelectorAll('.pdf-text-note, svg.pdf-pencil-layer')) old.remove();
  if (pencilStrokes && pencilStrokes.length > 0) {
    const w = Math.max(1, container.clientWidth || 720);
    const h = Math.max(1, container.clientHeight || 480);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'pdf-pencil-layer');
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    for (const s of pencilStrokes) {
      if (!s.points || s.points.length === 0) continue;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      const d = s.points.length === 1
        ? `M ${(s.points[0].nx * w).toFixed(1)} ${(s.points[0].ny * h).toFixed(1)} l 0.1 0`
        : 'M ' + s.points.map(pt => `${(pt.nx * w).toFixed(1)} ${(pt.ny * h).toFixed(1)}`).join(' L ');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', s.color || '#000000');
      path.setAttribute('stroke-width', String(s.width || 3.5));
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
    }
    container.appendChild(svg);
  }
  for (const ann of textNotes || []) {
    const note = document.createElement('div');
    const bgClass = ann.bg && ann.bg !== 'transparent' ? ` bg-${ann.bg}` : '';
    note.className = `pdf-text-note${bgClass}`;
    note.style.left = `${ann.normX * 100}%`;
    note.style.top = `${ann.normY * 100}%`;
    if (ann.normW) note.style.width = `${ann.normW * 100}%`;
    if (ann.normH) note.style.minHeight = `${ann.normH * 100}%`;
    note.style.fontSize = `${ann.fontSize || 14}px`;
    note.style.color = ann.color || '#000000';
    note.style.fontWeight = ann.bold ? '700' : '400';
    note.style.fontStyle = ann.italic ? 'italic' : 'normal';
    note.style.cursor = 'text';
    note.textContent = ann.text || '';
    container.appendChild(note);
  }
}

function renderPlainTextEditor(meta, resp) {
  ensureEditableText();
  const allowTextEdits = !isCodingFile(meta);
  const undoStack = [];
  let lastTypedPushAt = 0;
  let activeTextHlColor = null;
  let addTextMode = false;
  let pencilMode = false;
  let eraserMode = false;
  let nextFontSize = 14;
  let nextTextColor = '#000000';
  let nextTextBg = 'transparent';
  let nextBold = false;
  let nextItalic = false;
  let pencilColor = '#000000';
  let pencilWidth = 3.5;
  let activeNote = null;

  const textAnnotations = state.docTextAnnotations;
  const pencilAnnotations = state.docPencilAnnotations;

  const snapshotState = () => ({
    text: surface.isConnected ? surface.innerText.replace(/\r\n/g, '\n') : state.editableText,
    highlights: state.textHighlights.map(h => ({ ...h })),
    texts: textAnnotations.map(a => ({ ...a })),
    pencils: pencilAnnotations.map(s => ({ ...s, points: s.points.map(pt => ({ ...pt })) }))
  });

  const pushSnapshot = () => {
    undoStack.push(snapshotState());
    if (undoStack.length > 80) undoStack.shift();
  };

  const wrap = document.createElement('div');
  wrap.className = 'edit-canvas-wrap';
  state.activeScrollEl = wrap;

  const sheetWrap = document.createElement('div');
  sheetWrap.className = 'edit-sheet-wrap';

  const surface = document.createElement('div');
  surface.className = 'edit-plain-surface';
  surface.contentEditable = allowTextEdits ? 'true' : 'false';
  surface.spellcheck = false;
  surface.innerHTML = buildHighlightedHtml(state.editableText, state.textHighlights);
  sheetWrap.appendChild(surface);
  wrap.appendChild(sheetWrap);

  const updateCursorClasses = () => {
    sheetWrap.classList.toggle('add-text-cursor', allowTextEdits && addTextMode);
    sheetWrap.classList.toggle('pencil-cursor', pencilMode);
    sheetWrap.classList.toggle('eraser-cursor', eraserMode);
    sheetWrap.querySelector('.pdf-pencil-layer')?.classList.toggle('eraser-active', eraserMode);
    surface.contentEditable = (allowTextEdits && !addTextMode && !pencilMode && !eraserMode) ? 'true' : 'false';
  };

  let syncNoteToolbarFn = null;
  const selectNote = (ann, noteEl, editableEl) => {
    for (const el of sheetWrap.querySelectorAll('.pdf-text-note.selected')) {
      el.classList.remove('selected');
    }
    if (noteEl) noteEl.classList.add('selected');
    activeNote = ann && noteEl ? { ann, noteEl, editableEl } : null;
    if (ann) {
      nextFontSize = Math.round(ann.fontSize || 14);
      nextTextColor = ann.color || '#000000';
      nextTextBg = ann.bg || 'transparent';
      nextBold = Boolean(ann.bold);
      nextItalic = Boolean(ann.italic);
    }
    syncNoteToolbarFn?.();
  };

  function renderSheetPencilLayer() {
    const oldSvg = sheetWrap.querySelector('svg.pdf-pencil-layer');
    if (oldSvg) oldSvg.remove();
    const w = Math.max(1, sheetWrap.clientWidth || 720);
    const h = Math.max(1, sheetWrap.clientHeight || 480);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', `pdf-pencil-layer${eraserMode ? ' eraser-active' : ''}`);
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

    for (const s of pencilAnnotations) {
      if (!s.points || s.points.length === 0) continue;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      const d = s.points.length === 1
        ? `M ${(s.points[0].nx * w).toFixed(1)} ${(s.points[0].ny * h).toFixed(1)} l 0.1 0`
        : 'M ' + s.points.map(pt => `${(pt.nx * w).toFixed(1)} ${(pt.ny * h).toFixed(1)}`).join(' L ');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', s.color || '#000000');
      path.setAttribute('stroke-width', String(s.width || 3.5));
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
    }
    sheetWrap.appendChild(svg);
  }

  function createDocNoteElement(ann) {
    const note = document.createElement('div');
    const bgClass = ann.bg && ann.bg !== 'transparent' ? ` bg-${ann.bg}` : '';
    note.className = `pdf-text-note${bgClass}${activeNote?.ann === ann ? ' selected' : ''}`;
    note.style.left = `${ann.normX * 100}%`;
    note.style.top = `${ann.normY * 100}%`;
    if (ann.normW) note.style.width = `${ann.normW * 100}%`;
    if (ann.normH) note.style.minHeight = `${ann.normH * 100}%`;
    note.style.fontSize = `${ann.fontSize}px`;
    note.style.color = ann.color;
    note.style.fontWeight = ann.bold ? '700' : '400';
    note.style.fontStyle = ann.italic ? 'italic' : 'normal';

    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    editable.style.outline = 'none';
    editable.style.minWidth = '48px';
    editable.textContent = ann.text;
    editable.addEventListener('focus', () => selectNote(ann, note, editable));
    let noteTypedAt = 0;
    editable.addEventListener('beforeinput', () => {
      const now = Date.now();
      if (now - noteTypedAt > 700) {
        pushSnapshot();
        noteTypedAt = now;
        drawToolbar();
      }
    });
    editable.oninput = () => {
      ann.text = editable.innerText;
      setDirty(true);
    };
    editable.onmousedown = (e) => {
      selectNote(ann, note, editable);
      e.stopPropagation();
    };

    const delBtn = document.createElement('button');
    delBtn.className = 'pdf-note-del';
    delBtn.textContent = '×';
    delBtn.onclick = (e) => {
      e.stopPropagation();
      pushSnapshot();
      const idx = textAnnotations.indexOf(ann);
      if (idx !== -1) textAnnotations.splice(idx, 1);
      if (activeNote?.ann === ann) activeNote = null;
      note.remove();
      setDirty(true);
      drawToolbar();
    };

    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'pdf-note-resize';
    resizeHandle.title = 'Drag corner to scale box & text size';
    resizeHandle.onmousedown = (e) => {
      e.stopPropagation();
      e.preventDefault();
      selectNote(ann, note, editable);
      const sx = e.clientX, sy = e.clientY;
      const sheetRect = sheetWrap.getBoundingClientRect();
      const noteRect = note.getBoundingClientRect();
      const startW = noteRect.width;
      const startH = noteRect.height;
      const startFontSize = ann.fontSize || 14;
      const preResize = snapshotState();
      let resized = false;
      const onMove = (mv) => {
        resized = true;
        const newW = Math.max(48, Math.min(sheetRect.width * (1 - ann.normX), startW + (mv.clientX - sx)));
        const newH = Math.max(20, Math.min(sheetRect.height * (1 - ann.normY), startH + (mv.clientY - sy)));
        ann.normW = newW / sheetRect.width;
        ann.normH = newH / sheetRect.height;
        note.style.width = `${ann.normW * 100}%`;
        note.style.minHeight = `${ann.normH * 100}%`;
        const scaleFactor = Math.sqrt((newW / Math.max(24, startW)) * (newH / Math.max(18, startH)));
        ann.fontSize = Math.max(8, Math.min(96, Math.round(startFontSize * scaleFactor)));
        note.style.fontSize = `${ann.fontSize}px`;
        setDirty(true);
      };
      const onUp = () => {
        if (resized) {
          undoStack.push(preResize);
          if (undoStack.length > 80) undoStack.shift();
          nextFontSize = ann.fontSize;
          syncNoteToolbarFn?.();
          drawToolbar();
        }
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };

    note.onmousedown = (e) => {
      selectNote(ann, note, editable);
      if (e.target === editable && document.activeElement === editable) return;
      if (e.target === delBtn || e.target === resizeHandle) return;
      const sx = e.clientX, sy = e.clientY;
      const rect = sheetWrap.getBoundingClientRect();
      const ox = ann.normX, oy = ann.normY;
      const preDrag = snapshotState();
      let moved = false;
      const onMove = (mv) => {
        moved = true;
        ann.normX = Math.max(0, Math.min(0.95, ox + (mv.clientX - sx) / Math.max(1, rect.width)));
        ann.normY = Math.max(0, Math.min(0.95, oy + (mv.clientY - sy) / Math.max(1, rect.height)));
        note.style.left = `${ann.normX * 100}%`;
        note.style.top = `${ann.normY * 100}%`;
        setDirty(true);
      };
      const onUp = () => {
        if (moved) {
          undoStack.push(preDrag);
          if (undoStack.length > 80) undoStack.shift();
          drawToolbar();
        }
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };

    note.appendChild(delBtn);
    note.appendChild(resizeHandle);
    note.appendChild(editable);
    sheetWrap.appendChild(note);
    return { note, editable };
  }

  const refreshOverlays = () => {
    for (const oldNote of sheetWrap.querySelectorAll('.pdf-text-note')) oldNote.remove();
    renderSheetPencilLayer();
    for (const ann of textAnnotations) createDocNoteElement(ann);
  };

  const performUndo = () => {
    const prev = undoStack.pop();
    if (!prev) {
      els.statusLeft.textContent = 'Nothing to undo.';
      return;
    }
    state.editableText = prev.text;
    state.textHighlights = prev.highlights;
    textAnnotations.length = 0;
    if (prev.texts) textAnnotations.push(...prev.texts);
    pencilAnnotations.length = 0;
    if (prev.pencils) pencilAnnotations.push(...prev.pencils);
    surface.innerHTML = buildHighlightedHtml(state.editableText, state.textHighlights);
    refreshOverlays();
    setDirty(true);
    drawToolbar();
    els.statusLeft.textContent = 'Undid last edit.';
  };

  function drawToolbar() {
    els.subbarLeft.innerHTML = '';

    const undoBtn = makeBtn('Undo (Ctrl+Z)', performUndo);
    undoBtn.disabled = undoStack.length === 0;
    els.subbarLeft.appendChild(undoBtn);

    let sizeSelRef = null;
    let tColRef = null;
    let bgSelRef = null;
    let boldBtnRef = null;
    let italicBtnRef = null;

    syncNoteToolbarFn = () => {
      const refAnn = activeNote && activeNote.noteEl?.isConnected ? activeNote.ann : null;
      const curSize = refAnn ? Math.round(refAnn.fontSize) : nextFontSize;
      const curColor = refAnn ? refAnn.color : nextTextColor;
      const curBg = refAnn ? (refAnn.bg || 'transparent') : nextTextBg;
      const curBold = refAnn ? Boolean(refAnn.bold) : nextBold;
      const curItalic = refAnn ? Boolean(refAnn.italic) : nextItalic;
      if (sizeSelRef) {
        const valStr = String(curSize);
        if (!Array.from(sizeSelRef.options).some(o => o.value === valStr)) {
          const customOpt = document.createElement('option');
          customOpt.value = valStr;
          customOpt.textContent = `${valStr}pt`;
          sizeSelRef.appendChild(customOpt);
        }
        sizeSelRef.value = valStr;
      }
      if (tColRef) tColRef.value = curColor;
      if (bgSelRef) bgSelRef.value = curBg;
      if (boldBtnRef) boldBtnRef.classList.toggle('btn-primary', curBold);
      if (italicBtnRef) italicBtnRef.classList.toggle('btn-primary', curItalic);
    };

    if (allowTextEdits) {
      const addBtn = makeBtn(addTextMode ? 'Placing Text (Click Page)' : '+ Add Plain Text', () => {
        addTextMode = !addTextMode;
        if (addTextMode) {
          activeTextHlColor = null;
          pencilMode = false;
          eraserMode = false;
        }
        updateCursorClasses();
        drawToolbar();
        els.statusLeft.textContent = addTextMode
          ? 'Click anywhere on the document to place a plain text box.'
          : 'Add Plain Text off.';
      });
      if (addTextMode) addBtn.classList.add('btn-primary');
      els.subbarLeft.appendChild(addBtn);

      if (addTextMode) {
        const exitAddBtn = makeBtn('×', () => {
          addTextMode = false;
          updateCursorClasses();
          drawToolbar();
          els.statusLeft.textContent = 'Exited Add Plain Text mode.';
        });
        exitAddBtn.classList.add('btn-danger');
        exitAddBtn.title = 'Exit Add Plain Text mode';
        els.subbarLeft.appendChild(exitAddBtn);
      }

      const applyStyleToActiveNote = (mutator) => {
        if (!activeNote || !activeNote.noteEl?.isConnected) return false;
        pushSnapshot();
        const { ann, noteEl } = activeNote;
        mutator(ann);
        noteEl.style.fontSize = `${ann.fontSize}px`;
        noteEl.style.color = ann.color;
        noteEl.style.fontWeight = ann.bold ? '700' : '400';
        noteEl.style.fontStyle = ann.italic ? 'italic' : 'normal';
        noteEl.classList.remove('bg-white', 'bg-black', 'bg-half-white');
        if (ann.bg && ann.bg !== 'transparent') noteEl.classList.add(`bg-${ann.bg}`);
        setDirty(true);
        syncNoteToolbarFn();
        return true;
      };

      const curSizeVal = Math.round(activeNote?.noteEl?.isConnected ? activeNote.ann.fontSize : nextFontSize);
      const sizeOpts = [8, 10, 12, 14, 16, 18, 22, 26, 32, 40, 48, 60, 72];
      if (!sizeOpts.includes(curSizeVal)) sizeOpts.push(curSizeVal);
      sizeOpts.sort((a, b) => a - b);

      const sizeDownBtn = makeBtn('A-', () => {
        const nextSz = Math.max(8, (activeNote?.noteEl?.isConnected ? activeNote.ann.fontSize : nextFontSize) - 2);
        nextFontSize = nextSz;
        applyStyleToActiveNote((a) => { a.fontSize = nextSz; });
        syncNoteToolbarFn();
      });
      sizeDownBtn.title = 'Decrease text size';
      els.subbarLeft.appendChild(sizeDownBtn);

      const sizeSel = document.createElement('select');
      sizeSel.className = 'select-input';
      for (const sz of sizeOpts) {
        const o = document.createElement('option');
        o.value = String(sz); o.textContent = `${sz}pt`;
        if (sz === curSizeVal) o.selected = true;
        sizeSel.appendChild(o);
      }
      sizeSel.onchange = () => {
        nextFontSize = Number(sizeSel.value);
        applyStyleToActiveNote((a) => { a.fontSize = nextFontSize; });
      };
      sizeSelRef = sizeSel;
      els.subbarLeft.appendChild(sizeSel);

      const sizeUpBtn = makeBtn('A+', () => {
        const nextSz = Math.min(96, (activeNote?.noteEl?.isConnected ? activeNote.ann.fontSize : nextFontSize) + 2);
        nextFontSize = nextSz;
        applyStyleToActiveNote((a) => { a.fontSize = nextSz; });
        syncNoteToolbarFn();
      });
      sizeUpBtn.title = 'Increase text size';
      els.subbarLeft.appendChild(sizeUpBtn);

      const boldBtn = makeBtn('B', () => {
        const cur = activeNote?.noteEl?.isConnected ? Boolean(activeNote.ann.bold) : nextBold;
        nextBold = !cur;
        applyStyleToActiveNote((a) => { a.bold = nextBold; });
        syncNoteToolbarFn();
      });
      boldBtn.style.fontWeight = '700';
      boldBtn.title = 'Bold text';
      if (activeNote?.noteEl?.isConnected ? activeNote.ann.bold : nextBold) boldBtn.classList.add('btn-primary');
      boldBtnRef = boldBtn;
      els.subbarLeft.appendChild(boldBtn);

      const italicBtn = makeBtn('I', () => {
        const cur = activeNote?.noteEl?.isConnected ? Boolean(activeNote.ann.italic) : nextItalic;
        nextItalic = !cur;
        applyStyleToActiveNote((a) => { a.italic = nextItalic; });
        syncNoteToolbarFn();
      });
      italicBtn.style.fontStyle = 'italic';
      italicBtn.style.fontFamily = 'Georgia, serif';
      italicBtn.title = 'Italic text';
      if (activeNote?.noteEl?.isConnected ? activeNote.ann.italic : nextItalic) italicBtn.classList.add('btn-primary');
      italicBtnRef = italicBtn;
      els.subbarLeft.appendChild(italicBtn);

      const tCol = document.createElement('select');
      tCol.className = 'select-input';
      for (const [hex, lbl] of [
        ['#000000', 'Text: Black'],
        ['#ffffff', 'Text: White'],
        ['#1d4ed8', 'Text: Blue'],
        ['#dc2626', 'Text: Red'],
        ['#16a34a', 'Text: Green'],
        ['#7e22ce', 'Text: Purple'],
        ['#eab308', 'Text: Yellow'],
        ['#4b5563', 'Text: Gray']
      ]) {
        const o = document.createElement('option');
        o.value = hex; o.textContent = lbl;
        if (hex === (activeNote?.noteEl?.isConnected ? activeNote.ann.color : nextTextColor)) o.selected = true;
        tCol.appendChild(o);
      }
      tCol.onchange = () => {
        nextTextColor = tCol.value;
        applyStyleToActiveNote((a) => { a.color = nextTextColor; });
      };
      tColRef = tCol;
      els.subbarLeft.appendChild(tCol);

      const bgSel = document.createElement('select');
      bgSel.className = 'select-input';
      for (const [bgVal, lbl] of [
        ['transparent', 'Bg: Transparent'],
        ['white', 'Bg: White'],
        ['black', 'Bg: Black'],
        ['half-white', 'Bg: Half White']
      ]) {
        const o = document.createElement('option');
        o.value = bgVal; o.textContent = lbl;
        if (bgVal === (activeNote?.noteEl?.isConnected ? (activeNote.ann.bg || 'transparent') : nextTextBg)) o.selected = true;
        bgSel.appendChild(o);
      }
      bgSel.onchange = () => {
        nextTextBg = bgSel.value;
        applyStyleToActiveNote((a) => { a.bg = nextTextBg; });
      };
      bgSelRef = bgSel;
      els.subbarLeft.appendChild(bgSel);
    }

    const pencilBtn = makeBtn(pencilMode ? 'Drawing (Pencil)' : 'Draw: Pencil', () => {
      pencilMode = !pencilMode;
      if (pencilMode) {
        eraserMode = false;
        addTextMode = false;
        activeTextHlColor = null;
      }
      updateCursorClasses();
      drawToolbar();
      els.statusLeft.textContent = pencilMode
        ? 'Pencil tool active — drag anywhere on the document to draw.'
        : 'Pencil tool off.';
    });
    if (pencilMode) pencilBtn.classList.add('btn-primary');
    els.subbarLeft.appendChild(pencilBtn);

    if (pencilMode) {
      const exitPencilBtn = makeBtn('×', () => {
        pencilMode = false;
        updateCursorClasses();
        drawToolbar();
        els.statusLeft.textContent = 'Exited Pencil mode.';
      });
      exitPencilBtn.classList.add('btn-danger');
      exitPencilBtn.title = 'Exit Pencil mode';
      els.subbarLeft.appendChild(exitPencilBtn);
    }

    const strokeSel = document.createElement('select');
    strokeSel.className = 'select-input';
    for (const [wVal, lbl] of [
      ['1.6', 'Stroke: Thin'],
      ['3.5', 'Stroke: Middle'],
      ['7.5', 'Stroke: Large']
    ]) {
      const o = document.createElement('option');
      o.value = wVal;
      o.textContent = lbl;
      if (Math.abs(pencilWidth - Number(wVal)) < 0.2) o.selected = true;
      strokeSel.appendChild(o);
    }
    strokeSel.onchange = () => { pencilWidth = Number(strokeSel.value); };
    els.subbarLeft.appendChild(strokeSel);

    const pColSel = document.createElement('select');
    pColSel.className = 'select-input';
    for (const [hex, lbl] of [
      ['#000000', 'Pencil: Black'],
      ['#ffffff', 'Pencil: White'],
      ['#2563eb', 'Pencil: Blue'],
      ['#dc2626', 'Pencil: Red'],
      ['#16a34a', 'Pencil: Green'],
      ['#eab308', 'Pencil: Yellow'],
      ['#9333ea', 'Pencil: Purple'],
      ['#ea580c', 'Pencil: Orange']
    ]) {
      const o = document.createElement('option');
      o.value = hex;
      o.textContent = lbl;
      if (hex === pencilColor) o.selected = true;
      pColSel.appendChild(o);
    }
    pColSel.onchange = () => { pencilColor = pColSel.value; };
    els.subbarLeft.appendChild(pColSel);

    const eraserBtn = makeBtn(eraserMode ? 'Eraser: ON' : 'Eraser', () => {
      eraserMode = !eraserMode;
      if (eraserMode) {
        pencilMode = false;
        addTextMode = false;
        activeTextHlColor = null;
      }
      updateCursorClasses();
      drawToolbar();
      els.statusLeft.textContent = eraserMode
        ? 'Rubber Eraser ON — drag across pencil strokes to erase smoothly.'
        : 'Eraser OFF.';
    });
    if (eraserMode) eraserBtn.classList.add('btn-danger');
    els.subbarLeft.appendChild(eraserBtn);
    els.subbarLeft.appendChild(buildEraserSizeControl());

    const clearDrawBtn = makeBtn('Clear Drawing', () => {
      if (pencilAnnotations.length === 0) {
        els.statusLeft.textContent = 'No drawings to clear.';
        return;
      }
      pushSnapshot();
      pencilAnnotations.length = 0;
      renderSheetPencilLayer();
      setDirty(true);
      drawToolbar();
      els.statusLeft.textContent = 'Cleared all pencil drawings.';
    });
    els.subbarLeft.appendChild(clearDrawBtn);

    for (const [col, label] of [['yellow', 'Yellow'], ['green', 'Green'], ['red', 'Red'], ['purple', 'Purple']]) {
      const btn = document.createElement('button');
      btn.className = `hl-swatch${activeTextHlColor === col ? ' active' : ''}`;
      btn.innerHTML = `<span class="hl-dot ${col}"></span>${label}`;
      btn.onmousedown = (e) => e.preventDefault();
      btn.onclick = () => {
        addTextMode = false;
        pencilMode = false;
        eraserMode = false;
        updateCursorClasses();
        if (getSelectionOffsetsIn(surface)) {
          activeTextHlColor = col;
          applyTextEditorHighlight(col);
          return;
        }
        activeTextHlColor = activeTextHlColor === col ? null : col;
        drawToolbar();
        els.statusLeft.textContent = activeTextHlColor
          ? `Highlight brush (${label}) picked — drag across text to highlight.`
          : 'Highlight brush off.';
      };
      els.subbarLeft.appendChild(btn);
    }

    if (activeTextHlColor) {
      const exitHl = makeBtn('×', () => {
        activeTextHlColor = null;
        drawToolbar();
        els.statusLeft.textContent = 'Exited Highlight mode.';
      });
      exitHl.classList.add('btn-danger');
      exitHl.title = 'Exit Highlight mode';
      els.subbarLeft.appendChild(exitHl);
    }

    const clearBtn = makeBtn('Clear Highlights', () => {
      if (state.textHighlights.length === 0) {
        els.statusLeft.textContent = 'No highlights to clear.';
        return;
      }
      pushSnapshot();
      state.editableText = surface.innerText.replace(/\r\n/g, '\n');
      state.textHighlights = [];
      surface.innerHTML = buildHighlightedHtml(state.editableText, state.textHighlights);
      setDirty(true);
      drawToolbar();
      hideSelectionPopup();
      els.statusLeft.textContent = 'Cleared all highlights.';
    });
    clearBtn.onmousedown = (e) => e.preventDefault();
    els.subbarLeft.appendChild(clearBtn);
    els.subbarLeft.appendChild(makeBtn('Export Highlighted HTML', async () => {
      const outPath = await saveDialog({
        title: 'Export Highlighted HTML',
        defaultPath: `${meta.name.replace(/\.[^.]+$/, '')}-highlighted.html`,
        filters: [{ name: 'HTML File (*.html)', extensions: ['html'] }]
      });
      if (!outPath) return;
      const htmlDoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(meta.name)}</title><style>body{font-family:Consolas,monospace;background:#111827;color:#f3f4f6;padding:32px;white-space:pre-wrap;line-height:1.65;}mark.hl-yellow{background:#fde047;color:#111;}mark.hl-green{background:#86efac;color:#111;}mark.hl-red{background:#fca5a5;color:#111;}mark.hl-purple{background:#d8b4fe;color:#111;}</style></head><body>${buildHighlightedHtml(state.editableText, state.textHighlights)}</body></html>`;
      await invoke('save_text_file', { filePath: outPath, text: htmlDoc });
      els.statusLeft.textContent = `Exported highlighted HTML to ${outPath}`;
    }));
  }

  sheetWrap.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.pdf-text-note, .pdf-note-del, .pdf-note-resize')) return;

    if (eraserMode) {
      e.preventDefault();
      e.stopPropagation();
      const preErase = snapshotState();
      startSweptEraserSession({
        e,
        targetEl: sheetWrap,
        pencilAnnotations,
        pageIndexOrNull: null,
        getScale: () => 1,
        onRender: () => renderSheetPencilLayer(),
        onCommit: (erasedAny) => {
          if (erasedAny) {
            undoStack.push(preErase);
            if (undoStack.length > 80) undoStack.shift();
            setDirty(true);
            drawToolbar();
          }
        }
      });
      return;
    }

    if (!pencilMode) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = sheetWrap.getBoundingClientRect();
    const cw = Math.max(1, sheetWrap.clientWidth || rect.width);
    const ch = Math.max(1, sheetWrap.clientHeight || rect.height);
    const toNorm = (cx, cy) => ({
      nx: Math.max(0, Math.min(1, (cx - rect.left) / rect.width)),
      ny: Math.max(0, Math.min(1, (cy - rect.top) / rect.height))
    });
    const preStroke = snapshotState();
    const stroke = { color: pencilColor, width: pencilWidth, points: [toNorm(e.clientX, e.clientY)] };
    let svg = sheetWrap.querySelector('svg.pdf-pencil-layer');
    if (!svg) {
      renderSheetPencilLayer();
      svg = sheetWrap.querySelector('svg.pdf-pencil-layer');
    }
    const livePath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    livePath.setAttribute('fill', 'none');
    livePath.setAttribute('stroke', stroke.color);
    livePath.setAttribute('stroke-width', String(stroke.width));
    livePath.setAttribute('stroke-linecap', 'round');
    livePath.setAttribute('stroke-linejoin', 'round');
    const updateLiveD = () => {
      const pts = stroke.points;
      const d = pts.length === 1
        ? `M ${(pts[0].nx * cw).toFixed(1)} ${(pts[0].ny * ch).toFixed(1)} l 0.1 0`
        : 'M ' + pts.map(pt => `${(pt.nx * cw).toFixed(1)} ${(pt.ny * ch).toFixed(1)}`).join(' L ');
      livePath.setAttribute('d', d);
    };
    updateLiveD();
    svg.appendChild(livePath);

    const onDrawMove = (mv) => {
      const nextPt = toNorm(mv.clientX, mv.clientY);
      const prev = stroke.points[stroke.points.length - 1];
      if (Math.hypot((nextPt.nx - prev.nx) * rect.width, (nextPt.ny - prev.ny) * rect.height) >= 1.5) {
        stroke.points.push(nextPt);
        updateLiveD();
      }
    };
    const onDrawUp = () => {
      window.removeEventListener('mousemove', onDrawMove);
      window.removeEventListener('mouseup', onDrawUp);
      undoStack.push(preStroke);
      if (undoStack.length > 80) undoStack.shift();
      pencilAnnotations.push(stroke);
      setDirty(true);
      drawToolbar();
    };
    window.addEventListener('mousemove', onDrawMove);
    window.addEventListener('mouseup', onDrawUp);
  });

  sheetWrap.addEventListener('click', (e) => {
    if (!allowTextEdits || !addTextMode) return;
    if (e.target.closest('.pdf-text-note')) return;
    const rect = sheetWrap.getBoundingClientRect();
    const ann = {
      normX: Math.max(0, Math.min(0.9, (e.clientX - rect.left) / Math.max(1, rect.width))),
      normY: Math.max(0, Math.min(0.92, (e.clientY - rect.top) / Math.max(1, rect.height))),
      normW: null,
      normH: null,
      fontSize: nextFontSize,
      color: nextTextColor,
      bg: nextTextBg,
      bold: nextBold,
      italic: nextItalic,
      text: 'New text'
    };
    pushSnapshot();
    textAnnotations.push(ann);
    setDirty(true);
    const created = createDocNoteElement(ann);
    selectNote(ann, created.note, created.editable);
    drawToolbar();
    created.editable.focus();
    const range = document.createRange();
    range.selectNodeContents(created.editable);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  });

  surface.addEventListener('beforeinput', () => {
    const now = Date.now();
    if (now - lastTypedPushAt > 600 || undoStack.length === 0) {
      pushSnapshot();
      lastTypedPushAt = now;
      drawToolbar();
    }
  });

  surface.addEventListener('input', () => {
    state.editableText = surface.innerText.replace(/\r\n/g, '\n');
    state.textHighlights = extractHighlightsFromDom(surface);
    setDirty(true);
  });

  surface.addEventListener('mouseup', () => {
    if (activeTextHlColor) {
      setTimeout(() => {
        if (getSelectionOffsetsIn(surface)) applyTextEditorHighlight(activeTextHlColor);
      }, 10);
    }
  });

  function applyTextEditorHighlight(color) {
    const offsets = getSelectionOffsetsIn(surface);
    if (!offsets) {
      els.statusLeft.textContent = 'Select text in the editor first to apply a highlight color.';
      return;
    }
    pushSnapshot();
    state.editableText = surface.innerText.replace(/\r\n/g, '\n');
    state.textHighlights = mergeHighlights(state.textHighlights, offsets.start, offsets.end, color);
    surface.innerHTML = buildHighlightedHtml(state.editableText, state.textHighlights);
    setDirty(true);
    drawToolbar();
    hideSelectionPopup();
  }

  state.applyEditorHighlight = applyTextEditorHighlight;
  state.undoFn = performUndo;
  els.findBox.style.display = 'flex';
  let edFindPos = 0;
  const findInEditor = (q, delta = 0) => {
    const clean = (q || '').toLowerCase();
    if (!clean) { els.findCount.textContent = ''; return; }
    const full = surface.innerText.replace(/\r\n/g, '\n');
    const lower = full.toLowerCase();
    const matches = [];
    let p = 0;
    while (true) {
      const hit = lower.indexOf(clean, p);
      if (hit === -1) break;
      matches.push(hit);
      p = hit + clean.length;
    }
    if (!matches.length) { els.findCount.textContent = '0 matches'; return; }
    edFindPos = delta === 0 ? 0 : (edFindPos + delta + matches.length) % matches.length;
    const startOff = matches[edFindPos];
    const endOff = startOff + clean.length;
    // Select range in contentEditable without altering highlight DOM
    const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT);
    let cur = 0, tn, rStart = null, rEnd = null;
    while ((tn = walker.nextNode())) {
      const len = tn.nodeValue.length;
      if (!rStart && cur + len >= startOff) rStart = { node: tn, offset: startOff - cur };
      if (!rEnd && cur + len >= endOff) { rEnd = { node: tn, offset: endOff - cur }; break; }
      cur += len;
    }
    if (rStart && rEnd) {
      const range = document.createRange();
      range.setStart(rStart.node, rStart.offset);
      range.setEnd(rEnd.node, rEnd.offset);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      scrollChildIntoViewSafe(rStart.node.parentElement, 'center');
    }
    els.findCount.textContent = `${edFindPos + 1} / ${matches.length}`;
  };
  state.searchCtrl = {
    onQuery: (q) => findInEditor(q, 0),
    onNext: () => findInEditor(state.findQuery, 1),
    onPrev: () => findInEditor(state.findQuery, -1)
  };
  els.viewerHost.appendChild(wrap);
  const ro = new ResizeObserver(() => {
    if (sheetWrap.isConnected) renderSheetPencilLayer();
  });
  ro.observe(sheetWrap);
  refreshOverlays();
  drawToolbar();
}

/* ---------- READ-ONLY CODE / MARKDOWN / HTML / JSON ---------- */
function renderCodeOrRichText(meta, resp) {
  ensureEditableText();
  let activeSubView = resp.kind === 'markdown' ? 'rendered'
    : resp.kind === 'html' ? 'preview'
    : resp.kind === 'json' ? 'formatted'
    : 'source';

  let textValue = state.editableText;
  if (resp.kind === 'json' && textValue.length < 400000) {
    try { textValue = JSON.stringify(JSON.parse(textValue), null, 2); } catch {}
  }

  const TEXT_CHUNK = 256 * 1024;
  const LINES_PER_PAGE = 500;
  let chunkOffset = meta.chunkOffset || 0;
  let linePage = 0;

  const loadTextChunkAt = async (newOffset) => {
    const res = await invoke('read_text_chunk', {
      filePath: meta.path,
      offset: Math.max(0, newOffset),
      length: TEXT_CHUNK,
      encoding: state.encoding
    });
    chunkOffset = res.offset;
    linePage = 0;
    textValue = res.text;
    state.editableText = res.text;
    drawSubbar();
    drawBody();
    els.statusLeft.textContent = `${meta.name} — viewing ${formatBytes(res.offset)} to ${formatBytes(res.offset + res.bytesRead)} of ${formatBytes(res.totalSize)}`;
  };

  const drawSubbar = () => {
    els.subbarLeft.innerHTML = '';

    if (meta.partialRead && !state.archiveEntry) {
      els.subbarLeft.appendChild(makeBtn('◀ Prev 256KB', () => loadTextChunkAt(Math.max(0, chunkOffset - TEXT_CHUNK))));
      els.subbarLeft.appendChild(makeBtn('Next 256KB ▶', () => {
        if (chunkOffset + TEXT_CHUNK < meta.size) loadTextChunkAt(chunkOffset + TEXT_CHUNK);
      }));
    }
    const allLines = textValue.split(/\r?\n/);
    const totalLinePages = Math.max(1, Math.ceil(allLines.length / LINES_PER_PAGE));
    if (totalLinePages > 1 && !(resp.kind === 'markdown' && activeSubView === 'rendered') && !(resp.kind === 'html' && activeSubView === 'preview')) {
      const prevL = makeBtn('◀ Prev Lines', () => {
        if (linePage > 0) { linePage--; drawBody(); drawSubbar(); }
      });
      prevL.disabled = linePage === 0;
      const nextL = makeBtn('Next Lines ▶', () => {
        if (linePage + 1 < totalLinePages) { linePage++; drawBody(); drawSubbar(); }
      });
      nextL.disabled = linePage + 1 >= totalLinePages;
      const pgInfo = document.createElement('span');
      const startL = linePage * LINES_PER_PAGE + 1;
      const endL = Math.min(allLines.length, (linePage + 1) * LINES_PER_PAGE);
      pgInfo.textContent = `Lines ${startL}-${endL} of ${allLines.length.toLocaleString()}`;
      els.subbarLeft.appendChild(prevL);
      els.subbarLeft.appendChild(nextL);
      els.subbarLeft.appendChild(pgInfo);
    }
    if (resp.kind === 'markdown') {
      els.subbarLeft.appendChild(makeBtn(activeSubView === 'rendered' ? 'View Raw Source' : 'View Rendered', () => {
        activeSubView = activeSubView === 'rendered' ? 'source' : 'rendered';
        drawBody(); drawSubbar();
      }));
    } else if (resp.kind === 'html') {
      els.subbarLeft.appendChild(makeBtn(activeSubView === 'preview' ? 'View HTML Source' : 'View Rendered Page', () => {
        activeSubView = activeSubView === 'preview' ? 'source' : 'preview';
        drawBody(); drawSubbar();
      }));
    } else if (resp.kind === 'json') {
      els.subbarLeft.appendChild(makeBtn(activeSubView === 'formatted' ? 'Raw JSON' : 'Pretty JSON', () => {
        activeSubView = activeSubView === 'formatted' ? 'raw' : 'formatted';
        textValue = activeSubView === 'formatted' ? safePrettyJson(state.editableText) : state.editableText;
        drawBody(); drawSubbar();
      }));
    }

    els.subbarLeft.appendChild(makeBtn(state.wordWrap ? 'Wrap: ON' : 'Wrap: OFF', () => {
      state.wordWrap = !state.wordWrap;
      drawBody(); drawSubbar();
    }));

    els.subbarLeft.appendChild(makeBtn('Copy All', async () => {
      await navigator.clipboard.writeText(textValue);
      els.statusLeft.textContent = 'Copied contents to clipboard!';
    }));

    const encSelect = document.createElement('select');
    encSelect.className = 'select-input';
    for (const [val, lbl] of [
      ['auto', `Encoding: Auto (${resp.detectedEncoding || 'utf8'})`],
      ['utf8', 'UTF-8'], ['utf16le', 'UTF-16 LE'], ['utf16be', 'UTF-16 BE'],
      ['win1252', 'Windows-1252'], ['latin1', 'Latin-1']
    ]) {
      const o = document.createElement('option');
      o.value = val; o.textContent = lbl;
      if (state.encoding === val) o.selected = true;
      encSelect.appendChild(o);
    }
    encSelect.onchange = async () => {
      state.encoding = encSelect.value;
      state.mode = 'text';
      await loadCurrent();
    };
    els.subbarLeft.appendChild(encSelect);
    els.findBox.style.display = 'flex';
  };

  const drawBody = () => {
    els.viewerHost.innerHTML = '';
    if (resp.kind === 'markdown' && activeSubView === 'rendered') {
      const wrap = document.createElement('div');
      wrap.className = 'paper-wrap';
      const paper = document.createElement('div');
      paper.className = `paper${state.paperLight ? ' light-paper' : ''}`;
      paper.innerHTML = sanitizeHtml(marked.parse(state.editableText || ''));
      wrap.appendChild(paper);
      els.viewerHost.appendChild(wrap);
      state.activeScrollEl = wrap;
      const domSearch = createDomSearcher(() => paper);
      state.searchCtrl = domSearch;
      if (state.findQuery) domSearch.onQuery(state.findQuery);
      return;
    }
    if (resp.kind === 'html' && activeSubView === 'preview') {
      const htmlKey = state.archiveEntry ? `${meta.path}::${state.archiveEntry}` : meta.path;
      const makeHtmlBtn = (label, cls, onClick, title = '') => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = cls;
        b.textContent = label;
        if (title) b.title = title;
        b.addEventListener('click', onClick);
        return b;
      };

      const isTrusted = state.trustedHtmlFiles.has(htmlKey);
      const isBlocked = state.blockedHtmlFiles.has(htmlKey);

      if (!isTrusted) {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'flex:1;width:100%;height:100%;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--paper-wrap-bg);overflow:auto;';

        const card = document.createElement('div');
        card.style.cssText = 'max-width:520px;width:100%;background:var(--bg-elevated);border:1px solid var(--border);border-radius:14px;padding:24px 26px;box-shadow:var(--shadow-md);display:flex;flex-direction:column;gap:14px;';

        const badge = document.createElement('div');
        badge.style.cssText = 'display:inline-flex;align-items:center;align-self:flex-start;padding:4px 10px;border-radius:999px;font-size:11.5px;font-weight:600;background:var(--accent-soft);color:var(--accent-text);';
        badge.textContent = isBlocked ? 'HTML Preview Blocked' : 'Security Check';

        const heading = document.createElement('h2');
        heading.style.cssText = 'margin:0;font-size:18px;font-weight:700;color:var(--text);';
        heading.textContent = isBlocked ? 'Preview blocked for this HTML file' : 'Do you trust this file?';

        const fileTag = document.createElement('div');
        fileTag.style.cssText = 'font-family:var(--mono);font-size:12px;color:var(--text-muted);background:var(--bg-panel);border:1px solid var(--border);border-radius:8px;padding:8px 10px;word-break:break-all;';
        fileTag.textContent = meta.name || htmlKey;

        const desc = document.createElement('p');
        desc.style.cssText = 'margin:0;font-size:13px;line-height:1.55;color:var(--text-muted);';
        desc.textContent = isBlocked
          ? 'HTML rendering is currently blocked. You can safely inspect HTML Source, Text, Strings, Hex, or Info without running or rendering web content.'
          : 'HTML files can come from websites or exports. Choose Yes to preview the static page safely (scripts stay blocked), or No to block the preview and read Source, Text, Strings, Hex, or Info instead.';

        const actions = document.createElement('div');
        actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin-top:4px;';

        if (!isBlocked) {
          actions.appendChild(makeHtmlBtn('Yes, Preview Safely', 'btn btn-primary', () => {
            state.blockedHtmlFiles.delete(htmlKey);
            state.trustedHtmlFiles.add(htmlKey);
            drawSubbar();
            drawBody();
          }));
          actions.appendChild(makeHtmlBtn('No, Block Preview', 'btn', () => {
            state.trustedHtmlFiles.delete(htmlKey);
            state.blockedHtmlFiles.add(htmlKey);
            drawSubbar();
            drawBody();
          }));
        } else {
          actions.appendChild(makeHtmlBtn('Trust & Preview Safely', 'btn', () => {
            state.blockedHtmlFiles.delete(htmlKey);
            state.trustedHtmlFiles.add(htmlKey);
            drawSubbar();
            drawBody();
          }));
        }

        actions.appendChild(makeHtmlBtn('View HTML Source', isBlocked ? 'btn btn-primary' : 'btn btn-ghost', () => {
          activeSubView = 'source';
          drawSubbar();
          drawBody();
        }));

        card.appendChild(badge);
        card.appendChild(heading);
        card.appendChild(fileTag);
        card.appendChild(desc);
        card.appendChild(actions);
        wrap.appendChild(card);
        els.viewerHost.appendChild(wrap);
        return;
      }

      const shell = document.createElement('div');
      shell.style.cssText = 'flex:1;width:100%;height:100%;display:flex;flex-direction:column;min-height:0;';

      const banner = document.createElement('div');
      banner.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:7px 14px;background:var(--subbar-bg);border-bottom:1px solid var(--border);font-size:12px;color:var(--text-muted);';

      const note = document.createElement('span');
      note.textContent = 'Safe static HTML preview (scripts stay blocked here). If this page needs JavaScript to display, open it in your browser.';

      const bannerActions = document.createElement('div');
      bannerActions.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';

      if (!state.archiveEntry && meta.path && !meta.path.includes('::')) {
        bannerActions.appendChild(makeHtmlBtn(
          'Open in Browser',
          'btn btn-primary',
          async () => {
            try {
              await invoke('open_html_in_browser', { filePath: meta.path });
              els.statusLeft.textContent = `Opened ${meta.name} in your default browser.`;
            } catch (err) {
              els.statusLeft.textContent = `Could not open in browser: ${err}`;
            }
          },
          'Open this trusted HTML file in your default web browser (required for JavaScript-based pages)'
        ));
      }

      bannerActions.appendChild(makeHtmlBtn('View HTML Source', 'btn', () => {
        activeSubView = 'source';
        drawSubbar();
        drawBody();
      }));

      bannerActions.appendChild(makeHtmlBtn('Block Preview', 'btn btn-ghost', () => {
        state.trustedHtmlFiles.delete(htmlKey);
        state.blockedHtmlFiles.add(htmlKey);
        drawSubbar();
        drawBody();
      }));

      banner.appendChild(note);
      banner.appendChild(bannerActions);

      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', '');
      iframe.style.cssText = 'flex:1;width:100%;min-height:0;border:none;background:#fff;';
      iframe.srcdoc = state.editableText || '';

      shell.appendChild(banner);
      shell.appendChild(iframe);
      els.viewerHost.appendChild(shell);
      return;
    }

    // If user saved highlights or text-box/pencil annotations on this text file, render with overlays visible!
    if ((state.textHighlights.length > 0 || state.docTextAnnotations.length > 0 || state.docPencilAnnotations.length > 0) && !state.findQuery) {
      const wrap = document.createElement('div');
      wrap.className = 'edit-canvas-wrap';
      const sheetWrap = document.createElement('div');
      sheetWrap.className = 'edit-sheet-wrap';
      const pre = document.createElement('div');
      pre.className = 'edit-plain-surface';
      pre.innerHTML = buildHighlightedHtml(state.editableText, state.textHighlights);
      sheetWrap.appendChild(pre);
      wrap.appendChild(sheetWrap);
      els.viewerHost.appendChild(wrap);
      state.activeScrollEl = wrap;
      requestAnimationFrame(() => renderDocAnnotationsReadOnly(sheetWrap, state.docTextAnnotations, state.docPencilAnnotations));
      return;
    }

    const container = document.createElement('div');
    container.className = `code-viewer${state.wordWrap ? ' wrap' : ''}`;
    state.activeScrollEl = container;
    const lines = textValue.split(/\r?\n/);
    const query = (state.findQuery || '').toLowerCase();

    let displayEntries;
    if (query) {
      displayEntries = [];
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(query)) {
          displayEntries.push({ lineNo: i + 1, text: lines[i] });
          if (displayEntries.length >= LINES_PER_PAGE) break;
        }
      }
    } else {
      const startIdx = linePage * LINES_PER_PAGE;
      const slice = lines.slice(startIdx, startIdx + LINES_PER_PAGE);
      displayEntries = slice.map((t, k) => ({ lineNo: startIdx + k + 1, text: t }));
    }

    let highlightedLines = null;
    const pageRaw = displayEntries.map(e => e.text).join('\n');
    if (!query && (isCodingFile(meta) || resp.kind === 'json') && pageRaw.length < 40000) {
      try { highlightedLines = hljs.highlightAuto(pageRaw).value.split('\n'); } catch {}
    }

    const table = document.createElement('table');
    table.className = 'code-table';
    const tbody = document.createElement('tbody');
    const frag = document.createDocumentFragment();

    for (let i = 0; i < displayEntries.length; i++) {
      const entry = displayEntries[i];
      const tr = document.createElement('tr');
      const ln = document.createElement('td');
      ln.className = 'ln';
      ln.textContent = String(entry.lineNo);
      const lc = document.createElement('td');
      lc.className = 'lc';

      if (query) {
        const raw = entry.text;
        const lower = raw.toLowerCase();
        let idx = 0, out = '';
        while (true) {
          const pos = lower.indexOf(query, idx);
          if (pos === -1) { out += escapeHtml(raw.slice(idx)); break; }
          out += escapeHtml(raw.slice(idx, pos)) + `<mark class="find-hit">${escapeHtml(raw.slice(pos, pos + query.length))}</mark>`;
          idx = pos + query.length;
        }
        lc.innerHTML = out;
      } else if (highlightedLines && highlightedLines[i] !== undefined) {
        lc.innerHTML = highlightedLines[i] || ' ';
      } else {
        lc.textContent = entry.text;
      }
      tr.appendChild(ln);
      tr.appendChild(lc);
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
    table.appendChild(tbody);
    container.appendChild(table);
    const hits = Array.from(table.querySelectorAll('mark.find-hit'));
    let hitIdx = 0;
    const stepHit = (delta) => {
      if (!hits.length) return;
      hits[hitIdx]?.classList.remove('current');
      hitIdx = (hitIdx + delta + hits.length) % hits.length;
      hits[hitIdx].classList.add('current');
      scrollChildIntoViewSafe(hits[hitIdx], 'center');
      els.findCount.textContent = `${hitIdx + 1} / ${hits.length}`;
    };
    if (hits.length) {
      hits[0].classList.add('current');
      scrollChildIntoViewSafe(hits[0], 'center');
      els.findCount.textContent = `1 / ${hits.length}`;
    } else {
      els.findCount.textContent = query ? '0 matches' : `${lines.length.toLocaleString()} lines`;
    }
    els.viewerHost.appendChild(container);
    state.searchCtrl = {
      onQuery: (q) => { state.findQuery = q; linePage = 0; drawBody(); },
      onNext: () => stepHit(1),
      onPrev: () => stepHit(-1)
    };
  };

  state.searchCtrl = {
    onQuery: (q) => { state.findQuery = q; drawBody(); },
    onNext: () => {},
    onPrev: () => {}
  };
  drawSubbar();
  drawBody();
}

function safePrettyJson(s) { try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; } }

/* ---------- DOCUMENT / PPTX / EPUB / SPREADSHEET ---------- */
function renderDocument(parsed) {
  let plainMode = parsed.viewer === 'document-text';
  if (parsed.html) els.subbarLeft.appendChild(makeBtn('Toggle Plain Text', () => { plainMode = !plainMode; draw(); }));
  els.subbarLeft.appendChild(makeBtn('Paper Theme', () => { state.paperLight = !state.paperLight; draw(); }));
  els.subbarLeft.appendChild(makeBtn('Copy All Text', async () => {
    await navigator.clipboard.writeText(parsed.plainText || parsed.text || '');
    els.statusLeft.textContent = 'Document text copied!';
  }));
  els.findBox.style.display = 'flex';
  let paperEl = null;
  const domSearch = createDomSearcher(() => paperEl);
  state.searchCtrl = domSearch;

  function draw() {
    els.viewerHost.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'paper-wrap';
    const paper = document.createElement('div');
    paper.className = `paper${state.paperLight ? ' light-paper' : ''}`;
    if (!plainMode && parsed.html) paper.innerHTML = sanitizeHtml(parsed.html);
    else {
      const pre = document.createElement('pre');
      pre.style.cssText = 'white-space:pre-wrap;background:transparent;color:inherit;padding:0;font-family:inherit;font-size:15px;';
      pre.textContent = parsed.plainText || parsed.text || '';
      paper.appendChild(pre);
    }
    paperEl = paper;
    if (state.docTextAnnotations.length > 0 || state.docPencilAnnotations.length > 0) {
      paper.style.position = 'relative';
    }
    wrap.appendChild(paper);
    els.viewerHost.appendChild(wrap);
    state.activeScrollEl = wrap;
    if (state.docTextAnnotations.length > 0 || state.docPencilAnnotations.length > 0) {
      requestAnimationFrame(() => renderDocAnnotationsReadOnly(paper, state.docTextAnnotations, state.docPencilAnnotations));
    }
    if (state.findQuery) domSearch.onQuery(state.findQuery);
  }
  draw();
}

function renderPresentation(parsed) {
  els.subbarLeft.textContent = `${parsed.slides.length} slides`;
  els.findBox.style.display = 'flex';
  const scroll = document.createElement('div');
  scroll.className = 'reader-scroll';
  for (const s of parsed.slides) {
    const card = document.createElement('div');
    card.className = 'slide-card';
    card.innerHTML = `<span class="slide-badge">Slide ${s.number}</span>`;
    if (s.paragraphs.length === 0) card.innerHTML += '<p style="color:#8b949e;">(No text)</p>';
    else for (const p of s.paragraphs) { const el = document.createElement('p'); el.textContent = p; card.appendChild(el); }
    if (s.notes) { const n = document.createElement('div'); n.className = 'slide-notes'; n.textContent = `Notes: ${s.notes}`; card.appendChild(n); }
    scroll.appendChild(card);
  }
  els.viewerHost.appendChild(scroll);
  state.activeScrollEl = scroll;
  const domSearch = createDomSearcher(() => scroll);
  state.searchCtrl = domSearch;
  if (state.findQuery) domSearch.onQuery(state.findQuery);
}

function renderEpub(parsed) {
  let idx = 0;
  els.subbarLeft.innerHTML = `<strong>${escapeHtml(parsed.bookTitle || 'EPUB')}</strong>`;
  els.subbarLeft.appendChild(makeBtn('Paper Theme', () => { state.paperLight = !state.paperLight; drawCh(); }));
  els.findBox.style.display = 'flex';
  const split = document.createElement('div');
  split.className = 'split-view';
  const sidebar = document.createElement('div');
  sidebar.className = 'sidebar';
  const main = document.createElement('div');
  main.className = 'paper-wrap';
  let paperEl = null;
  const domSearch = createDomSearcher(() => paperEl);

  const chapterPlain = parsed.chapters.map(c => c.html.replace(/<[^>]+>/g, ' ').toLowerCase());
  let matchingChapters = [];
  let chapMatchPtr = 0;

  state.searchCtrl = {
    onQuery: (q) => {
      const clean = (q || '').trim().toLowerCase();
      if (!clean) {
        matchingChapters = [];
        domSearch.onQuery('');
        return;
      }
      matchingChapters = chapterPlain
        .map((txt, ci) => (txt.includes(clean) ? ci : -1))
        .filter(ci => ci !== -1);
      if (matchingChapters.length > 0) {
        if (!matchingChapters.includes(idx)) {
          chapMatchPtr = 0;
          idx = matchingChapters[0];
          drawSide();
          drawCh();
        } else {
          chapMatchPtr = matchingChapters.indexOf(idx);
          domSearch.onQuery(q);
        }
        els.findCount.textContent = `${els.findCount.textContent} (Ch ${idx + 1}, ${matchingChapters.length} ch)`;
      } else {
        domSearch.onQuery(q);
      }
    },
    onNext: () => {
      if (!domSearch.stepIfMore(1) && matchingChapters.length > 1) {
        chapMatchPtr = (chapMatchPtr + 1) % matchingChapters.length;
        idx = matchingChapters[chapMatchPtr];
        drawSide();
        drawCh();
      }
    },
    onPrev: () => {
      if (!domSearch.stepIfMore(-1) && matchingChapters.length > 1) {
        chapMatchPtr = (chapMatchPtr - 1 + matchingChapters.length) % matchingChapters.length;
        idx = matchingChapters[chapMatchPtr];
        drawSide();
        drawCh();
      }
    }
  };

  function drawSide() {
    sidebar.innerHTML = '';
    parsed.chapters.forEach((c, i) => {
      const it = document.createElement('div');
      it.className = `sidebar-item${i === idx ? ' active' : ''}`;
      it.textContent = `Chapter ${i + 1}: ${c.title.split('/').pop()}`;
      it.onclick = () => { idx = i; drawSide(); drawCh(); };
      sidebar.appendChild(it);
    });
  }
  function drawCh() {
    main.innerHTML = '';
    const paper = document.createElement('div');
    paper.className = `paper${state.paperLight ? ' light-paper' : ''}`;
    paper.innerHTML = sanitizeHtml(parsed.chapters[idx]?.html || '');
    paperEl = paper;
    main.appendChild(paper);
    main.scrollTop = 0;
    if (state.findQuery) domSearch.onQuery(state.findQuery);
  }
  split.appendChild(sidebar); split.appendChild(main);
  els.viewerHost.appendChild(split);
  state.activeScrollEl = main;
  drawSide(); drawCh();
}

function renderSpreadsheet(parsed) {
  let active = 0, filter = '', sheetPage = 0;
  const ROWS_PER_PAGE = 300;
  const container = document.createElement('div');
  container.className = 'sheet-container';
  const tabs = document.createElement('div');
  tabs.className = 'sheet-tabs';
  const grid = document.createElement('div');
  grid.className = 'grid-scroll';
  els.findBox.style.display = 'flex';
  state.searchCtrl = {
    onQuery: (q) => { filter = (q || '').toLowerCase(); sheetPage = 0; drawSheet(); },
    onNext: () => {},
    onPrev: () => {}
  };

  function drawTabs() {
    tabs.innerHTML = '';
    parsed.sheets.forEach((s, i) => {
      const t = document.createElement('button');
      t.className = `sheet-tab${i === active ? ' active' : ''}`;
      t.textContent = `${s.name} (${s.totalRows.toLocaleString()})`;
      t.onclick = () => { active = i; sheetPage = 0; drawTabs(); drawSheet(); };
      tabs.appendChild(t);
    });
  }
  function drawSheet() {
    const sh = parsed.sheets[active];
    grid.innerHTML = '';
    els.subbarLeft.innerHTML = '';
    const rows = sh.rows || [];
    if (!rows.length) {
      els.subbarLeft.textContent = `Sheet: ${sh.name} • 0 rows`;
      grid.innerHTML = '<div style="padding:24px;color:#8b949e;">Empty sheet</div>';
      return;
    }

    const filteredIndices = [];
    for (let r = 1; r < rows.length; r++) {
      if (filter && !rows[r].some(cell => String(cell).toLowerCase().includes(filter))) continue;
      filteredIndices.push(r);
    }
    const totalPages = Math.max(1, Math.ceil(filteredIndices.length / ROWS_PER_PAGE));
    if (sheetPage >= totalPages) sheetPage = totalPages - 1;
    const startIdx = sheetPage * ROWS_PER_PAGE;
    const pageIndices = filteredIndices.slice(startIdx, startIdx + ROWS_PER_PAGE);

    if (totalPages > 1) {
      const prevB = makeBtn('◀ Prev 300', () => { if (sheetPage > 0) { sheetPage--; drawSheet(); } });
      prevB.disabled = sheetPage === 0;
      const nextB = makeBtn('Next 300 ▶', () => { if (sheetPage + 1 < totalPages) { sheetPage++; drawSheet(); } });
      nextB.disabled = sheetPage + 1 >= totalPages;
      els.subbarLeft.appendChild(prevB);
      els.subbarLeft.appendChild(nextB);
    }
    const infoSpan = document.createElement('span');
    infoSpan.textContent = `Sheet: ${sh.name} • Rows ${filteredIndices.length ? startIdx + 1 : 0}-${startIdx + pageIndices.length} of ${filteredIndices.length.toLocaleString()}${sh.totalRows > rows.length ? ` (capped from ${sh.totalRows.toLocaleString()})` : ''}`;
    els.subbarLeft.appendChild(infoSpan);

    const cols = Math.max(...rows.slice(0, 100).map(r => r.length), 1);
    const table = document.createElement('table');
    table.className = 'data-grid';
    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    htr.innerHTML = '<th class="row-num">#</th>';
    for (let c = 0; c < cols; c++) { const th = document.createElement('th'); th.textContent = rows[0][c] || `Col ${c + 1}`; htr.appendChild(th); }
    thead.appendChild(htr); table.appendChild(thead);
    const tbody = document.createElement('tbody');
    const frag = document.createDocumentFragment();
    for (const r of pageIndices) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td class="row-num">${r}</td>`;
      for (let c = 0; c < cols; c++) { const td = document.createElement('td'); td.textContent = rows[r][c] ?? ''; tr.appendChild(td); }
      frag.appendChild(tr);
    }
    els.findCount.textContent = filter ? `${filteredIndices.length} rows` : '';
    tbody.appendChild(frag);
    table.appendChild(tbody); grid.appendChild(table);
  }
  container.appendChild(tabs); container.appendChild(grid);
  els.viewerHost.appendChild(container);
  state.activeScrollEl = grid;
  drawTabs(); drawSheet();
}

function createPdfTextSearcher({ pdfDoc, stage, getEnsurePageFn, onCountUpdate }) {
  const pageTextCache = new Array(pdfDoc.numPages).fill(null);
  let hits = [];
  let hitIdx = 0;
  let searchTimer = null;
  let activeQuery = '';

  const ensureIndexed = async () => {
    const batch = [];
    for (let p = 1; p <= pdfDoc.numPages; p++) {
      if (pageTextCache[p - 1] !== null) continue;
      batch.push(
        pdfDoc.getPage(p).then(pg => pg.getTextContent()).then(tc => {
          pageTextCache[p - 1] = tc.items.map(it => it.str).join(' ').toLowerCase();
        })
      );
      if (batch.length >= 8) await Promise.all(batch.splice(0, batch.length));
    }
    if (batch.length) await Promise.all(batch);
  };

  const highlightCard = (card, pageNum, query) => {
    const tl = card?.querySelector('.textLayer');
    if (!tl) return [];
    const clean = (query || '').trim().toLowerCase();
    const matchedSpans = [];
    for (const sp of tl.querySelectorAll('span')) {
      sp.classList.remove('pdf-find-hit', 'current');
      if (clean && sp.textContent.toLowerCase().includes(clean)) {
        sp.classList.add('pdf-find-hit');
        matchedSpans.push(sp);
      }
    }
    const curTarget = hits[hitIdx];
    if (curTarget && curTarget.pageNum === pageNum && matchedSpans.length > 0) {
      const sp = matchedSpans[Math.min(curTarget.occOnPage, matchedSpans.length - 1)];
      sp?.classList.add('current');
    }
    return matchedSpans;
  };

  const refreshAll = (query) => {
    for (const card of stage.querySelectorAll('.pdf-page-card')) {
      highlightCard(card, Number(card.dataset.pageIndex) + 1, query);
    }
  };

  const jumpToMatch = async () => {
    if (!hits.length) return;
    const target = hits[hitIdx];
    const ensureFn = getEnsurePageFn?.();
    if (ensureFn) {
      await ensureFn(target.pageNum);
    }
    refreshAll(activeQuery);
    const pWrap = stage.querySelector(`.pdf-page-wrap[data-page-num="${target.pageNum}"]`);
    const card = pWrap?.querySelector('.pdf-page-card');
    const matched = highlightCard(card, target.pageNum, activeQuery);
    const targetEl = matched[Math.min(target.occOnPage, matched.length - 1)] || pWrap;
    if (targetEl) scrollChildIntoViewSafe(targetEl, 'center');
    onCountUpdate(`${hitIdx + 1} / ${hits.length} (p.${target.pageNum})`);
  };

  const runSearch = async (q) => {
    activeQuery = (q || '').trim().toLowerCase();
    if (!activeQuery) {
      hits = [];
      hitIdx = 0;
      onCountUpdate('');
      refreshAll('');
      return;
    }
    onCountUpdate('...');
    await ensureIndexed();
    const currentClean = activeQuery;
    hits = [];
    for (let i = 0; i < pageTextCache.length; i++) {
      const txt = pageTextCache[i];
      if (!txt) continue;
      let pos = 0;
      let occ = 0;
      while (true) {
        const hitPos = txt.indexOf(currentClean, pos);
        if (hitPos === -1) break;
        hits.push({ pageNum: i + 1, occOnPage: occ++ });
        pos = hitPos + Math.max(1, currentClean.length);
      }
    }
    if (hits.length) {
      hitIdx = 0;
      await jumpToMatch();
    } else {
      onCountUpdate('0');
      refreshAll('');
    }
  };

  return {
    highlightCard,
    ctrl: {
      onQuery: (q) => {
        if (searchTimer) clearTimeout(searchTimer);
        searchTimer = setTimeout(() => runSearch(q), 120);
      },
      onNext: () => {
        if (!hits.length) return;
        hitIdx = (hitIdx + 1) % hits.length;
        jumpToMatch();
      },
      onPrev: () => {
        if (!hits.length) return;
        hitIdx = (hitIdx - 1 + hits.length) % hits.length;
        jumpToMatch();
      }
    }
  };
}

/* ---------- PDF VIEWER + EDIT (PLAIN TEXT + PENCIL + 4 HIGHLIGHT COLORS + SAVE) ---------- */
async function renderPdf(meta, resp) {
  const wrap = document.createElement('div');
  wrap.className = 'pdf-wrap';
  const stage = document.createElement('div');
  stage.className = 'pdf-canvas-area';
  stage.tabIndex = 0;
  wrap.appendChild(stage);
  els.viewerHost.appendChild(wrap);
  state.activeScrollEl = stage;

  const reqPath = state.archiveParent || meta.path;
  const reqEntry = state.archiveEntry || null;
  const activeTab = getActiveTab();
  if (activeTab && !activeTab.pdfDraft) {
    activeTab.pdfDraft = {
      textAnnotations: [],
      hlAnnotations: [],
      pencilAnnotations: [],
      pdfUndoStack: [],
      currentBytes: null,
      scale: null
    };
  }
  const pdfDraft = activeTab?.pdfDraft || { textAnnotations: [], hlAnnotations: [], pencilAnnotations: [], pdfUndoStack: [], currentBytes: null, scale: null };
  pdfDraft.pencilAnnotations = pdfDraft.pencilAnnotations || [];
  let currentBytes = pdfDraft.currentBytes;
  let pdfDoc;

  try {
    if (currentBytes) {
      pdfDoc = await pdfjsLib.getDocument({ data: currentBytes.slice() }).promise;
    } else if (!reqEntry && meta.size > 40 * 1024 * 1024) {
      class TauriRangeTransport extends pdfjsLib.PDFDataRangeTransport {
        async requestDataRange(begin, end) {
          try {
            const buf = await invoke('read_file_bytes', {
              filePath: reqPath,
              archiveEntry: null,
              offset: begin,
              length: end - begin
            });
            this.onDataRange(begin, new Uint8Array(buf));
          } catch (err) {
            console.error('PDF range request error:', err);
          }
        }
      }
      const chunkSz = 1024 * 1024;
      const initialBuf = await invoke('read_file_bytes', {
        filePath: reqPath,
        archiveEntry: null,
        offset: 0,
        length: Math.min(chunkSz, meta.size)
      });
      const transport = new TauriRangeTransport(meta.size, new Uint8Array(initialBuf));
      transport.transportReady();
      pdfDoc = await pdfjsLib.getDocument({
        length: meta.size,
        range: transport,
        rangeChunkSize: chunkSz
      }).promise;
    } else {
      const rawBuf = await invoke('read_file_bytes', {
        filePath: reqPath,
        archiveEntry: reqEntry,
        offset: null,
        length: null
      });
      currentBytes = new Uint8Array(rawBuf);
      pdfDraft.currentBytes = currentBytes;
      pdfDoc = await pdfjsLib.getDocument({ data: currentBytes.slice() }).promise;
    }
  } catch {
    els.viewerHost.innerHTML = '<div class="reader-scroll"><div class="info-card" style="max-width:640px;margin:40px auto;border-color:#ef4444;"><h3 style="color:#fca5a5;">Unable to read PDF</h3><p>This PDF file appears to be corrupted or password-protected.</p></div></div>';
    els.statusLeft.textContent = 'Error opening PDF';
    return;
  }

  let pageObserver = null;

  let scale = state.readerFullscreen ? 1.8 : (pdfDraft.scale || 1.25);
  let preReaderScale = pdfDraft.scale || 1.25;
  let textMode = false;
  let addTextMode = false;
  let pencilMode = false;
  let eraserMode = false;
  let panMode = !state.editMode;
  stage.classList.toggle('pan-mode', panMode);
  let nextFontSize = 14;
  let nextTextColor = '#000000';
  let nextTextBg = 'transparent';
  let nextBold = false;
  let nextItalic = false;
  let pencilColor = '#000000';
  let pencilWidth = 3.5;
  let activeNote = null; // { ann, noteEl, editableEl }
  let zoomTimer = null;
  let renderSeq = 0;
  let cachedPage1Width = null;

  const getFitBookScale = async () => {
    if (!cachedPage1Width) {
      const pg1 = await pdfDoc.getPage(1);
      cachedPage1Width = pg1.getViewport({ scale: 1 }).width || 612;
    }
    const availW = Math.max(480, (stage.clientWidth || window.innerWidth) - 8);
    return Math.max(0.8, Math.min(4.0, Math.round((availW / cachedPage1Width) * 100) / 100));
  };

  state.onReaderFullscreenChange = async (entering) => {
    if (entering) {
      preReaderScale = scale;
      const fitScale = await getFitBookScale();
      scheduleZoomRender(fitScale, 0);
    } else {
      scheduleZoomRender(preReaderScale || 1.25, 0);
    }
  };
  state.zoomInFn = () => (textMode ? applyDefaultTextZoom(state.readerTextZoom + 0.12) : scheduleZoomRender(scale + 0.2, 0));
  state.zoomOutFn = () => (textMode ? applyDefaultTextZoom(state.readerTextZoom - 0.12) : scheduleZoomRender(scale - 0.2, 0));
  state.zoomResetFn = async () => {
    if (textMode) {
      applyDefaultTextZoom(1.0);
    } else {
      scheduleZoomRender(state.readerFullscreen ? await getFitBookScale() : 1.25, 0);
    }
  };
  state.getZoomLabelFn = () => (textMode ? `${Math.round(state.readerTextZoom * 100)}%` : `${Math.round(scale * 100)}%`);
  updateReaderHudLabel();

  if (state.readerFullscreen) {
    scale = await getFitBookScale();
  }
  const textAnnotations = pdfDraft.textAnnotations;
  const hlAnnotations = pdfDraft.hlAnnotations;
  const pencilAnnotations = pdfDraft.pencilAnnotations;
  const pdfUndoStack = pdfDraft.pdfUndoStack;

  const snapshotPdfState = () => ({
    texts: textAnnotations.map(a => ({ ...a })),
    hls: hlAnnotations.map(h => ({ ...h })),
    pencils: pencilAnnotations.map(s => ({ ...s, points: s.points.map(pt => ({ ...pt })) }))
  });

  const pushPdfUndo = () => {
    pdfUndoStack.push(snapshotPdfState());
    if (pdfUndoStack.length > 80) pdfUndoStack.shift();
  };

  const refreshOverlaysOnCards = () => {
    for (const card of stage.querySelectorAll('.pdf-page-card')) {
      const pageIndex = Number(card.dataset.pageIndex);
      for (const oldNote of card.querySelectorAll('.pdf-text-note')) oldNote.remove();
      renderHighlightLayer(card, pageIndex);
      renderPencilLayer(card, pageIndex);
      for (const ann of textAnnotations.filter(a => a.pageIndex === pageIndex)) {
        createNoteElement(ann, card);
      }
    }
  };

  const undoPdf = () => {
    const prev = pdfUndoStack.pop();
    if (!prev) {
      els.statusLeft.textContent = 'Nothing to undo.';
      return;
    }
    textAnnotations.length = 0;
    textAnnotations.push(...prev.texts);
    hlAnnotations.length = 0;
    hlAnnotations.push(...prev.hls);
    pencilAnnotations.length = 0;
    if (prev.pencils) pencilAnnotations.push(...prev.pencils);
    setDirty(textAnnotations.length > 0 || hlAnnotations.length > 0 || pencilAnnotations.length > 0);
    refreshOverlaysOnCards();
    drawControls();
    els.statusLeft.textContent = 'Undid last PDF edit.';
  };
  state.undoFn = undoPdf;

  const scheduleZoomRender = (newScale, debounceMs = 0) => {
    const oldW = Math.max(1, stage.scrollWidth);
    const oldH = Math.max(1, stage.scrollHeight);
    const ratioX = (stage.scrollLeft + stage.clientWidth / 2) / oldW;
    const ratioY = (stage.scrollTop + stage.clientHeight / 2) / oldH;
    scale = Math.max(0.4, Math.min(4.0, Math.round(newScale * 100) / 100));
    if (!state.readerFullscreen) pdfDraft.scale = scale;
    drawControls();
    updateReaderHudLabel();
    if (zoomTimer) clearTimeout(zoomTimer);
    zoomTimer = setTimeout(async () => {
      await renderPages();
      stage.scrollLeft = Math.max(0, ratioX * stage.scrollWidth - stage.clientWidth / 2);
      stage.scrollTop = Math.max(0, ratioY * stage.scrollHeight - stage.clientHeight / 2);
    }, debounceMs);
  };

  stage.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (textMode) {
        applyDefaultTextZoom(state.readerTextZoom + (e.deltaY < 0 ? 0.1 : -0.1));
      } else {
        const step = e.deltaY < 0 ? 0.15 : -0.15;
        scheduleZoomRender(scale + step, 60);
      }
    }
  }, { passive: false });

  // Mouse drag-to-pan (in Pan mode, middle-click anywhere, or dragging background margin)
  let dragPan = null;
  stage.addEventListener('mousedown', (e) => {
    if (state.editMode && (pencilMode || eraserMode) && e.button === 0) return;
    if (e.target.closest('.pdf-text-note, .pdf-note-del, .pdf-note-resize, .pdf-hl-rect.editable')) return;
    const onBg = e.target === stage || e.target.classList.contains('pdf-page-wrap');
    if (e.button === 1 || (e.button === 0 && (panMode || onBg))) {
      e.preventDefault();
      stage.focus();
      stage.classList.add('panning');
      dragPan = { x: e.clientX, y: e.clientY, sl: stage.scrollLeft, st: stage.scrollTop };
    }
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragPan) return;
    stage.scrollLeft = dragPan.sl - (e.clientX - dragPan.x);
    stage.scrollTop = dragPan.st - (e.clientY - dragPan.y);
  });
  window.addEventListener('mouseup', () => {
    if (!dragPan) return;
    dragPan = null;
    stage.classList.remove('panning');
  });

  els.findBox.style.display = 'flex';
  let ensurePageRenderedFn = null;
  const pdfSearcher = createPdfTextSearcher({
    pdfDoc,
    stage,
    getEnsurePageFn: () => ensurePageRenderedFn,
    onCountUpdate: (label) => {
      els.findCount.textContent = label === '0' ? '0 matches' : label === '...' ? 'Searching...' : label;
    }
  });
  const highlightPdfTextLayer = (card, pageNum, query) => pdfSearcher.highlightCard(card, pageNum, query);
  const setPdfPageSearchCtrl = () => {
    state.searchCtrl = pdfSearcher.ctrl;
  };
  setPdfPageSearchCtrl();

  const drawControls = () => {
    els.subbarLeft.innerHTML = '';

    els.subbarLeft.appendChild(makeBtn('Zoom -', () => scheduleZoomRender(scale - 0.2, 0)));
    els.subbarLeft.appendChild(makeBtn('Zoom +', () => scheduleZoomRender(scale + 0.2, 0)));
    els.subbarLeft.appendChild(makeBtn('Reset', () => scheduleZoomRender(1.25, 0)));
    if (!textMode) {
      const panBtn = makeBtn(panMode ? 'Pan: ON' : 'Pan / Move', () => {
        panMode = !panMode;
        if (panMode) {
          addTextMode = false;
          pencilMode = false;
          eraserMode = false;
        }
        stage.classList.toggle('pan-mode', panMode);
        for (const card of stage.querySelectorAll('.pdf-page-card')) {
          card.classList.toggle('pencil-cursor', pencilMode);
          card.classList.toggle('eraser-cursor', eraserMode);
          card.querySelector('.pdf-pencil-layer')?.classList.toggle('eraser-active', eraserMode);
        }
        drawControls();
        els.statusLeft.textContent = panMode
          ? 'Pan mode ON — drag anywhere on the page with your mouse or use Arrow keys.'
          : 'Pan mode OFF — select text normally, or use Ctrl+Scroll to zoom and Arrow keys / middle-drag to move.';
      });
      if (panMode) panBtn.classList.add('btn-primary');
      els.subbarLeft.appendChild(panBtn);
    }
    els.subbarLeft.appendChild(makeBtn(textMode ? 'View Pages' : 'Text & Sections', () => {
      textMode = !textMode;
      addTextMode = false;
      panMode = false;
      stage.classList.remove('pan-mode');
      drawControls();
      renderPages();
    }));

    if (state.editMode && !textMode) {
      const undoBtn = makeBtn('Undo (Ctrl+Z)', undoPdf);
      undoBtn.disabled = pdfUndoStack.length === 0;
      els.subbarLeft.appendChild(undoBtn);

      const addBtn = makeBtn(addTextMode ? 'Placing Text (Click Page)' : '+ Add Plain Text', () => {
        addTextMode = !addTextMode;
        if (addTextMode) {
          state.activeHlColor = null;
          pencilMode = false;
          eraserMode = false;
          panMode = false;
          stage.classList.remove('pan-mode');
        }
        drawControls();
        for (const card of stage.querySelectorAll('.pdf-page-card')) {
          card.classList.toggle('add-text-cursor', addTextMode);
          card.classList.remove('pencil-cursor', 'eraser-cursor');
          card.querySelector('.pdf-pencil-layer')?.classList.remove('eraser-active');
        }
      });
      if (addTextMode) addBtn.classList.add('btn-primary');
      els.subbarLeft.appendChild(addBtn);

      if (addTextMode) {
        const exitAddBtn = makeBtn('×', () => {
          addTextMode = false;
          for (const card of stage.querySelectorAll('.pdf-page-card')) {
            card.classList.remove('add-text-cursor');
          }
          drawControls();
          els.statusLeft.textContent = 'Exited Add Plain Text mode.';
        });
        exitAddBtn.classList.add('btn-danger');
        exitAddBtn.title = 'Exit Add Plain Text mode';
        els.subbarLeft.appendChild(exitAddBtn);
      }

      let sizeSelRef = null;
      let tColRef = null;
      let bgSelRef = null;
      let boldBtnRef = null;
      let italicBtnRef = null;

      const syncToolbarForSelection = () => {
        const refAnn = activeNote && activeNote.noteEl?.isConnected ? activeNote.ann : null;
        const curSize = refAnn ? Math.round(refAnn.fontSize) : nextFontSize;
        const curColor = refAnn ? refAnn.color : nextTextColor;
        const curBg = refAnn ? (refAnn.bg || 'transparent') : nextTextBg;
        const curBold = refAnn ? Boolean(refAnn.bold) : nextBold;
        const curItalic = refAnn ? Boolean(refAnn.italic) : nextItalic;
        if (sizeSelRef) {
          const valStr = String(curSize);
          if (!Array.from(sizeSelRef.options).some(o => o.value === valStr)) {
            const customOpt = document.createElement('option');
            customOpt.value = valStr;
            customOpt.textContent = `${valStr}pt`;
            sizeSelRef.appendChild(customOpt);
          }
          sizeSelRef.value = valStr;
        }
        if (tColRef) tColRef.value = curColor;
        if (bgSelRef) bgSelRef.value = curBg;
        if (boldBtnRef) boldBtnRef.classList.toggle('btn-primary', curBold);
        if (italicBtnRef) italicBtnRef.classList.toggle('btn-primary', curItalic);
      };

      const applyStyleToActiveNote = (mutator) => {
        if (!activeNote || !activeNote.noteEl?.isConnected) return false;
        pushPdfUndo();
        const { ann, noteEl } = activeNote;
        mutator(ann);
        noteEl.style.fontSize = `${ann.fontSize * scale}px`;
        noteEl.style.color = ann.color;
        noteEl.style.fontWeight = ann.bold ? '700' : '400';
        noteEl.style.fontStyle = ann.italic ? 'italic' : 'normal';
        noteEl.classList.remove('bg-white', 'bg-black', 'bg-half-white');
        if (ann.bg && ann.bg !== 'transparent') noteEl.classList.add(`bg-${ann.bg}`);
        setDirty(true);
        syncToolbarForSelection();
        return true;
      };

      const curSizeVal = Math.round(activeNote?.noteEl?.isConnected ? activeNote.ann.fontSize : nextFontSize);
      const sizeOpts = [8, 10, 12, 14, 16, 18, 22, 26, 32, 40, 48, 60, 72];
      if (!sizeOpts.includes(curSizeVal)) sizeOpts.push(curSizeVal);
      sizeOpts.sort((a, b) => a - b);

      const sizeDownBtn = makeBtn('A-', () => {
        const nextSz = Math.max(8, (activeNote?.noteEl?.isConnected ? activeNote.ann.fontSize : nextFontSize) - 2);
        nextFontSize = nextSz;
        applyStyleToActiveNote((a) => { a.fontSize = nextSz; });
        syncToolbarForSelection();
      });
      sizeDownBtn.title = 'Decrease text size';
      els.subbarLeft.appendChild(sizeDownBtn);

      const sizeSel = document.createElement('select');
      sizeSel.className = 'select-input';
      for (const sz of sizeOpts) {
        const o = document.createElement('option');
        o.value = String(sz); o.textContent = `${sz}pt`;
        if (sz === curSizeVal) o.selected = true;
        sizeSel.appendChild(o);
      }
      sizeSel.onchange = () => {
        nextFontSize = Number(sizeSel.value);
        applyStyleToActiveNote((a) => { a.fontSize = nextFontSize; });
      };
      sizeSelRef = sizeSel;
      els.subbarLeft.appendChild(sizeSel);

      const sizeUpBtn = makeBtn('A+', () => {
        const nextSz = Math.min(96, (activeNote?.noteEl?.isConnected ? activeNote.ann.fontSize : nextFontSize) + 2);
        nextFontSize = nextSz;
        applyStyleToActiveNote((a) => { a.fontSize = nextSz; });
        syncToolbarForSelection();
      });
      sizeUpBtn.title = 'Increase text size';
      els.subbarLeft.appendChild(sizeUpBtn);

      const boldBtn = makeBtn('B', () => {
        const cur = activeNote?.noteEl?.isConnected ? Boolean(activeNote.ann.bold) : nextBold;
        nextBold = !cur;
        applyStyleToActiveNote((a) => { a.bold = nextBold; });
        syncToolbarForSelection();
      });
      boldBtn.style.fontWeight = '700';
      boldBtn.title = 'Bold text';
      if (activeNote?.noteEl?.isConnected ? activeNote.ann.bold : nextBold) boldBtn.classList.add('btn-primary');
      boldBtnRef = boldBtn;
      els.subbarLeft.appendChild(boldBtn);

      const italicBtn = makeBtn('I', () => {
        const cur = activeNote?.noteEl?.isConnected ? Boolean(activeNote.ann.italic) : nextItalic;
        nextItalic = !cur;
        applyStyleToActiveNote((a) => { a.italic = nextItalic; });
        syncToolbarForSelection();
      });
      italicBtn.style.fontStyle = 'italic';
      italicBtn.style.fontFamily = 'Georgia, serif';
      italicBtn.title = 'Italic text';
      if (activeNote?.noteEl?.isConnected ? activeNote.ann.italic : nextItalic) italicBtn.classList.add('btn-primary');
      italicBtnRef = italicBtn;
      els.subbarLeft.appendChild(italicBtn);

      const tCol = document.createElement('select');
      tCol.className = 'select-input';
      for (const [hex, lbl] of [
        ['#000000', 'Text: Black'],
        ['#ffffff', 'Text: White'],
        ['#1d4ed8', 'Text: Blue'],
        ['#dc2626', 'Text: Red'],
        ['#16a34a', 'Text: Green'],
        ['#7e22ce', 'Text: Purple'],
        ['#eab308', 'Text: Yellow'],
        ['#4b5563', 'Text: Gray']
      ]) {
        const o = document.createElement('option');
        o.value = hex; o.textContent = lbl;
        if (hex === (activeNote?.noteEl?.isConnected ? activeNote.ann.color : nextTextColor)) o.selected = true;
        tCol.appendChild(o);
      }
      tCol.onchange = () => {
        nextTextColor = tCol.value;
        applyStyleToActiveNote((a) => { a.color = nextTextColor; });
      };
      tColRef = tCol;
      els.subbarLeft.appendChild(tCol);

      const bgSel = document.createElement('select');
      bgSel.className = 'select-input';
      for (const [bgVal, lbl] of [
        ['transparent', 'Bg: Transparent'],
        ['white', 'Bg: White'],
        ['black', 'Bg: Black'],
        ['half-white', 'Bg: Half White']
      ]) {
        const o = document.createElement('option');
        o.value = bgVal; o.textContent = lbl;
        if (bgVal === (activeNote?.noteEl?.isConnected ? (activeNote.ann.bg || 'transparent') : nextTextBg)) o.selected = true;
        bgSel.appendChild(o);
      }
      bgSel.onchange = () => {
        nextTextBg = bgSel.value;
        applyStyleToActiveNote((a) => { a.bg = nextTextBg; });
      };
      bgSelRef = bgSel;
      els.subbarLeft.appendChild(bgSel);

      stage.__syncNoteToolbar = syncToolbarForSelection;

      const pencilBtn = makeBtn(pencilMode ? 'Drawing (Pencil)' : 'Draw: Pencil', () => {
        pencilMode = !pencilMode;
        if (pencilMode) {
          eraserMode = false;
          addTextMode = false;
          panMode = false;
          state.activeHlColor = null;
          stage.classList.remove('pan-mode');
        }
        for (const card of stage.querySelectorAll('.pdf-page-card')) {
          card.classList.toggle('pencil-cursor', pencilMode);
          card.classList.remove('add-text-cursor', 'eraser-cursor');
          card.querySelector('.pdf-pencil-layer')?.classList.remove('eraser-active');
        }
        drawControls();
        els.statusLeft.textContent = pencilMode
          ? 'Pencil tool active — drag anywhere on the PDF page to draw.'
          : 'Pencil tool off.';
      });
      if (pencilMode) pencilBtn.classList.add('btn-primary');
      els.subbarLeft.appendChild(pencilBtn);

      if (pencilMode) {
        const exitPencilBtn = makeBtn('×', () => {
          pencilMode = false;
          for (const card of stage.querySelectorAll('.pdf-page-card')) {
            card.classList.remove('pencil-cursor');
          }
          drawControls();
          els.statusLeft.textContent = 'Exited Pencil mode.';
        });
        exitPencilBtn.classList.add('btn-danger');
        exitPencilBtn.title = 'Exit Pencil mode';
        els.subbarLeft.appendChild(exitPencilBtn);
      }

      const strokeSel = document.createElement('select');
      strokeSel.className = 'select-input';
      for (const [wVal, lbl] of [
        ['1.6', 'Stroke: Thin'],
        ['3.5', 'Stroke: Middle'],
        ['7.5', 'Stroke: Large']
      ]) {
        const o = document.createElement('option');
        o.value = wVal;
        o.textContent = lbl;
        if (Math.abs(pencilWidth - Number(wVal)) < 0.2) o.selected = true;
        strokeSel.appendChild(o);
      }
      strokeSel.onchange = () => { pencilWidth = Number(strokeSel.value); };
      els.subbarLeft.appendChild(strokeSel);

      const pColSel = document.createElement('select');
      pColSel.className = 'select-input';
      for (const [hex, lbl] of [
        ['#000000', 'Pencil: Black'],
        ['#ffffff', 'Pencil: White'],
        ['#2563eb', 'Pencil: Blue'],
        ['#dc2626', 'Pencil: Red'],
        ['#16a34a', 'Pencil: Green'],
        ['#eab308', 'Pencil: Yellow'],
        ['#9333ea', 'Pencil: Purple'],
        ['#ea580c', 'Pencil: Orange']
      ]) {
        const o = document.createElement('option');
        o.value = hex;
        o.textContent = lbl;
        if (hex === pencilColor) o.selected = true;
        pColSel.appendChild(o);
      }
      pColSel.onchange = () => { pencilColor = pColSel.value; };
      els.subbarLeft.appendChild(pColSel);

      const eraserBtn = makeBtn(eraserMode ? 'Eraser: ON' : 'Eraser', () => {
        eraserMode = !eraserMode;
        if (eraserMode) {
          pencilMode = false;
          addTextMode = false;
          panMode = false;
          state.activeHlColor = null;
          stage.classList.remove('pan-mode');
        }
        for (const card of stage.querySelectorAll('.pdf-page-card')) {
          card.classList.remove('pencil-cursor', 'add-text-cursor');
          card.classList.toggle('eraser-cursor', eraserMode);
          card.querySelector('.pdf-pencil-layer')?.classList.toggle('eraser-active', eraserMode);
        }
        drawControls();
        els.statusLeft.textContent = eraserMode
          ? 'Rubber Eraser ON — drag across pencil strokes to erase smoothly.'
          : 'Eraser OFF.';
      });
      if (eraserMode) eraserBtn.classList.add('btn-danger');
      els.subbarLeft.appendChild(eraserBtn);
      els.subbarLeft.appendChild(buildEraserSizeControl());

      const clearPdfDrawBtn = makeBtn('Clear Drawing', () => {
        if (pencilAnnotations.length === 0) {
          els.statusLeft.textContent = 'No drawings to clear.';
          return;
        }
        pushPdfUndo();
        pencilAnnotations.length = 0;
        for (const card of stage.querySelectorAll('.pdf-page-card')) {
          renderPencilLayer(card, Number(card.dataset.pageIndex));
        }
        setDirty(textAnnotations.length > 0 || hlAnnotations.length > 0 || pencilAnnotations.length > 0);
        drawControls();
        els.statusLeft.textContent = 'Cleared all pencil drawings.';
      });
      els.subbarLeft.appendChild(clearPdfDrawBtn);

      const hlSep = document.createElement('span');
      hlSep.textContent = 'Highlight:';
      els.subbarLeft.appendChild(hlSep);

      for (const [col, label] of [['yellow', 'Yellow'], ['green', 'Green'], ['red', 'Red'], ['purple', 'Purple']]) {
        const sw = document.createElement('button');
        sw.className = `hl-swatch${state.activeHlColor === col ? ' active' : ''}`;
        sw.innerHTML = `<span class="hl-dot ${col}"></span>${label}`;
        sw.onmousedown = (e) => e.preventDefault();
        sw.onclick = () => {
          addTextMode = false;
          pencilMode = false;
          eraserMode = false;
          panMode = false;
          stage.classList.remove('pan-mode');
          for (const card of stage.querySelectorAll('.pdf-page-card')) {
            card.classList.remove('add-text-cursor', 'pencil-cursor', 'eraser-cursor');
            card.querySelector('.pdf-pencil-layer')?.classList.remove('eraser-active');
          }
          const appliedNow = applyPdfSelectionHighlight(col);
          state.activeHlColor = appliedNow ? col : (state.activeHlColor === col ? null : col);
          drawControls();
          els.statusLeft.textContent = state.activeHlColor
            ? `Highlight brush (${label}) picked — drag over any PDF text to highlight it.`
            : 'Highlight brush off (you can also select text and click a color in the popup).';
        };
        els.subbarLeft.appendChild(sw);
      }

      if (state.activeHlColor) {
        const exitHlBtn = makeBtn('×', () => {
          state.activeHlColor = null;
          drawControls();
          els.statusLeft.textContent = 'Exited Highlight mode.';
        });
        exitHlBtn.classList.add('btn-danger');
        exitHlBtn.title = 'Exit Highlight mode';
        els.subbarLeft.appendChild(exitHlBtn);
      }

      const clearPdfHlBtn = makeBtn('Clear Highlights', () => {
        if (hlAnnotations.length === 0) {
          els.statusLeft.textContent = 'No highlights to clear.';
          return;
        }
        pushPdfUndo();
        hlAnnotations.length = 0;
        for (const card of stage.querySelectorAll('.pdf-page-card')) {
          renderHighlightLayer(card, Number(card.dataset.pageIndex));
        }
        setDirty(textAnnotations.length > 0 || hlAnnotations.length > 0 || pencilAnnotations.length > 0);
        drawControls();
        els.statusLeft.textContent = 'Cleared all highlights.';
      });
      clearPdfHlBtn.onmousedown = (e) => e.preventDefault();
      els.subbarLeft.appendChild(clearPdfHlBtn);
    }

    const info = document.createElement('span');
    info.textContent = `${pdfDoc.numPages} page${pdfDoc.numPages === 1 ? '' : 's'} • ${Math.round(scale * 100)}% (Ctrl+Scroll to zoom • Arrows to move)`;
    els.subbarLeft.appendChild(info);
  };

  function renderPencilLayer(card, pageIndex) {
    let svg = card.querySelector('svg.pdf-pencil-layer');
    const w = Math.max(1, parseFloat(card.style.width) || card.clientWidth || 612);
    const h = Math.max(1, parseFloat(card.style.height) || card.clientHeight || 792);
    if (!svg) {
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      card.appendChild(svg);
    } else {
      svg.innerHTML = '';
    }
    svg.setAttribute('class', `pdf-pencil-layer${state.editMode && eraserMode ? ' eraser-active' : ''}`);
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

    for (const s of pencilAnnotations.filter(st => st.pageIndex === pageIndex)) {
      if (!s.points || s.points.length === 0) continue;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      const d = s.points.length === 1
        ? `M ${(s.points[0].nx * w).toFixed(1)} ${(s.points[0].ny * h).toFixed(1)} l 0.1 0`
        : 'M ' + s.points.map(pt => `${(pt.nx * w).toFixed(1)} ${(pt.ny * h).toFixed(1)}`).join(' L ');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', s.color || '#000000');
      path.setAttribute('stroke-width', String((s.width || 3.5) * scale));
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
    }
  }

  function renderHighlightLayer(card, pageIndex) {
    for (const old of card.querySelectorAll('.pdf-hl-rect')) old.remove();
    for (const h of hlAnnotations.filter(a => a.pageIndex === pageIndex)) {
      const div = document.createElement('div');
      div.className = `pdf-hl-rect ${h.color}${state.editMode ? ' editable' : ''}`;
      div.style.left = `${h.normX * 100}%`;
      div.style.top = `${h.normY * 100}%`;
      div.style.width = `${h.normW * 100}%`;
      div.style.height = `${h.normH * 100}%`;
      div.title = state.editMode ? 'Click to remove highlight' : '';
      div.onclick = (e) => {
        if (!state.editMode) return;
        e.stopPropagation();
        pushPdfUndo();
        const idx = hlAnnotations.indexOf(h);
        if (idx !== -1) hlAnnotations.splice(idx, 1);
        div.remove();
        setDirty(true);
        drawControls();
      };
      card.appendChild(div);
    }
  }

  function mergeLineRects(list) {
    const sorted = [...list].sort((a, b) => (a.normY - b.normY) || (a.normX - b.normX));
    const merged = [];
    for (const r of sorted) {
      const prev = merged.find(m =>
        Math.abs(m.normY - r.normY) <= Math.min(m.normH, r.normH) * 0.55 &&
        r.normX <= (m.normX + m.normW) + 0.008 &&
        (r.normX + r.normW) >= m.normX - 0.008
      );
      if (prev) {
        const right = Math.max(prev.normX + prev.normW, r.normX + r.normW);
        const bottom = Math.max(prev.normY + prev.normH, r.normY + r.normH);
        prev.normX = Math.min(prev.normX, r.normX);
        prev.normY = Math.min(prev.normY, r.normY);
        prev.normW = right - prev.normX;
        prev.normH = bottom - prev.normY;
      } else {
        merged.push({ ...r });
      }
    }
    return merged;
  }

  function isSameLineOverlap(a, b) {
    const ovY = Math.min(a.normY + a.normH, b.normY + b.normH) - Math.max(a.normY, b.normY);
    const ovX = Math.min(a.normX + a.normW, b.normX + b.normW) - Math.max(a.normX, b.normX);
    return ovY >= Math.min(a.normH, b.normH) * 0.4 && ovX > 0.002;
  }

  function sameColorCoverageRatio(pageIndex, cutRect, color) {
    const intervals = [];
    for (const h of hlAnnotations) {
      if (h.pageIndex !== pageIndex || h.color !== color) continue;
      if (!isSameLineOverlap(h, cutRect)) continue;
      const s = Math.max(cutRect.normX, h.normX);
      const e = Math.min(cutRect.normX + cutRect.normW, h.normX + h.normW);
      if (e > s) intervals.push([s, e]);
    }
    if (!intervals.length) return 0;
    intervals.sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let [cs, ce] = intervals[0];
    for (let i = 1; i < intervals.length; i++) {
      const [ns, ne] = intervals[i];
      if (ns <= ce) ce = Math.max(ce, ne);
      else { covered += ce - cs; cs = ns; ce = ne; }
    }
    covered += ce - cs;
    return covered / Math.max(0.0001, cutRect.normW);
  }

  function cutOutOverlappingHighlights(pageIndex, cutRect, onlyColor = null) {
    const next = [];
    for (const h of hlAnnotations) {
      if (h.pageIndex !== pageIndex || (onlyColor && h.color !== onlyColor) || !isSameLineOverlap(h, cutRect)) {
        next.push(h);
        continue;
      }
      const cutRight = cutRect.normX + cutRect.normW;
      const hRight = h.normX + h.normW;
      if (cutRect.normX - h.normX > 0.004) {
        next.push({ ...h, normW: cutRect.normX - h.normX });
      }
      if (hRight - cutRight > 0.004) {
        next.push({ ...h, normX: cutRight, normW: hRight - cutRight });
      }
    }
    hlAnnotations.length = 0;
    hlAnnotations.push(...next);
  }

  function applyPdfSelectionHighlight(color) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    const range = sel.getRangeAt(0);
    const rects = Array.from(range.getClientRects()).filter(r => r.width > 1 && r.height > 1);
    if (rects.length === 0) return false;

    let changed = false;
    let removedByToggle = false;
    const prevSnapshot = snapshotPdfState();
    for (const card of stage.querySelectorAll('.pdf-page-card')) {
      const pageIndex = Number(card.dataset.pageIndex);
      const cRect = card.getBoundingClientRect();
      const rawCardRects = [];
      for (const r of rects) {
        const ix = Math.max(cRect.left, r.left);
        const iy = Math.max(cRect.top, r.top);
        const ir = Math.min(cRect.right, r.right);
        const ib = Math.min(cRect.bottom, r.bottom);
        if (ir - ix > 1 && ib - iy > 1) {
          rawCardRects.push({
            normX: (ix - cRect.left) / cRect.width,
            normY: (iy - cRect.top) / cRect.height,
            normW: (ir - ix) / cRect.width,
            normH: (ib - iy) / cRect.height
          });
        }
      }
      if (rawCardRects.length === 0) continue;
      const cleanRects = mergeLineRects(rawCardRects);
      for (const cr of cleanRects) {
        if (sameColorCoverageRatio(pageIndex, cr, color) >= 0.55) {
          cutOutOverlappingHighlights(pageIndex, cr, color);
          changed = true;
          removedByToggle = true;
        } else {
          cutOutOverlappingHighlights(pageIndex, cr, null);
          hlAnnotations.push({ pageIndex, ...cr, color });
          changed = true;
        }
      }
      renderHighlightLayer(card, pageIndex);
    }
    if (changed) {
      pdfUndoStack.push(prevSnapshot);
      if (pdfUndoStack.length > 80) pdfUndoStack.shift();
      setDirty(textAnnotations.length > 0 || hlAnnotations.length > 0 || pencilAnnotations.length > 0);
      drawControls();
      sel.removeAllRanges();
      hideSelectionPopup();
      if (removedByToggle) els.statusLeft.textContent = 'Removed highlight from selected text.';
    }
    return changed;
  }

  function selectNote(ann, noteEl, editableEl) {
    for (const el of stage.querySelectorAll('.pdf-text-note.selected')) {
      el.classList.remove('selected');
    }
    if (noteEl && state.editMode) noteEl.classList.add('selected');
    activeNote = ann && noteEl ? { ann, noteEl, editableEl } : null;
    if (ann) {
      nextFontSize = Math.round(ann.fontSize || 14);
      nextTextColor = ann.color || '#000000';
      nextTextBg = ann.bg || 'transparent';
      nextBold = Boolean(ann.bold);
      nextItalic = Boolean(ann.italic);
    }
    if (stage.__syncNoteToolbar) stage.__syncNoteToolbar();
  }

  function createNoteElement(ann, card) {
    const note = document.createElement('div');
    const bgClass = ann.bg && ann.bg !== 'transparent' ? ` bg-${ann.bg}` : '';
    note.className = `pdf-text-note${bgClass}${activeNote?.ann === ann && state.editMode ? ' selected' : ''}`;
    note.style.left = `${ann.normX * 100}%`;
    note.style.top = `${ann.normY * 100}%`;
    if (ann.normW) note.style.width = `${ann.normW * 100}%`;
    if (ann.normH) note.style.minHeight = `${ann.normH * 100}%`;
    note.style.fontSize = `${ann.fontSize * scale}px`;
    note.style.color = ann.color;
    note.style.fontWeight = ann.bold ? '700' : '400';
    note.style.fontStyle = ann.italic ? 'italic' : 'normal';

    const editable = document.createElement('div');
    editable.contentEditable = state.editMode ? 'true' : 'false';
    editable.style.outline = 'none';
    editable.style.minWidth = '48px';
    editable.textContent = ann.text;
    editable.addEventListener('focus', () => { selectNote(ann, note, editable); });
    let noteTypedAt = 0;
    editable.addEventListener('beforeinput', () => {
      const now = Date.now();
      if (now - noteTypedAt > 700) {
        pushPdfUndo();
        noteTypedAt = now;
        drawControls();
      }
    });
    editable.oninput = () => {
      ann.text = editable.innerText;
      setDirty(true);
    };
    editable.onmousedown = (e) => {
      selectNote(ann, note, editable);
      e.stopPropagation();
    };

    const delBtn = document.createElement('button');
    delBtn.className = 'pdf-note-del';
    delBtn.textContent = '×';
    delBtn.onclick = (e) => {
      e.stopPropagation();
      pushPdfUndo();
      const idx = textAnnotations.indexOf(ann);
      if (idx !== -1) textAnnotations.splice(idx, 1);
      if (activeNote?.ann === ann) activeNote = null;
      note.remove();
      setDirty(true);
      drawControls();
    };

    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'pdf-note-resize';
    resizeHandle.title = 'Drag corner to scale box & text size';
    resizeHandle.onmousedown = (e) => {
      if (!state.editMode) return;
      e.stopPropagation();
      e.preventDefault();
      selectNote(ann, note, editable);
      const sx = e.clientX, sy = e.clientY;
      const cardRect = card.getBoundingClientRect();
      const noteRect = note.getBoundingClientRect();
      const startW = noteRect.width;
      const startH = noteRect.height;
      const startFontSize = ann.fontSize || 14;
      const preResize = snapshotPdfState();
      let resized = false;
      const onMove = (mv) => {
        resized = true;
        const newW = Math.max(48, Math.min(cardRect.width * (1 - ann.normX), startW + (mv.clientX - sx)));
        const newH = Math.max(20, Math.min(cardRect.height * (1 - ann.normY), startH + (mv.clientY - sy)));
        ann.normW = newW / cardRect.width;
        ann.normH = newH / cardRect.height;
        note.style.width = `${ann.normW * 100}%`;
        note.style.minHeight = `${ann.normH * 100}%`;

        const wRatio = newW / Math.max(24, startW);
        const hRatio = newH / Math.max(18, startH);
        const scaleFactor = Math.sqrt(wRatio * hRatio);
        ann.fontSize = Math.max(8, Math.min(96, Math.round(startFontSize * scaleFactor)));
        note.style.fontSize = `${ann.fontSize * scale}px`;
        setDirty(true);
      };
      const onUp = () => {
        if (resized) {
          pdfUndoStack.push(preResize);
          if (pdfUndoStack.length > 80) pdfUndoStack.shift();
          nextFontSize = ann.fontSize;
          if (stage.__syncNoteToolbar) stage.__syncNoteToolbar();
          drawControls();
        }
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };

    note.onmousedown = (e) => {
      if (!state.editMode) return;
      selectNote(ann, note, editable);
      if (e.target === editable && document.activeElement === editable) return;
      if (e.target === delBtn || e.target === resizeHandle) return;
      const sx = e.clientX, sy = e.clientY;
      const rect = card.getBoundingClientRect();
      const ox = ann.normX, oy = ann.normY;
      const preDrag = snapshotPdfState();
      let moved = false;
      const onMove = (mv) => {
        moved = true;
        ann.normX = Math.max(0, Math.min(0.95, ox + (mv.clientX - sx) / rect.width));
        ann.normY = Math.max(0, Math.min(0.95, oy + (mv.clientY - sy) / rect.height));
        note.style.left = `${ann.normX * 100}%`;
        note.style.top = `${ann.normY * 100}%`;
        setDirty(true);
      };
      const onUp = () => {
        if (moved) {
          pdfUndoStack.push(preDrag);
          if (pdfUndoStack.length > 80) pdfUndoStack.shift();
          drawControls();
        }
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };

    if (state.editMode) {
      note.appendChild(delBtn);
      note.appendChild(resizeHandle);
    }
    note.appendChild(editable);
    card.appendChild(note);
    return { note, editable };
  }

  async function savePdf(saveAs = false) {
    let targetPath = (!saveAs && meta.path && !meta.path.includes('::')) ? meta.path : null;
    if (!targetPath) {
      targetPath = await saveDialog({
        title: 'Save PDF',
        defaultPath: meta.name || 'document.pdf',
        filters: [{ name: 'PDF Document (*.pdf)', extensions: ['pdf'] }]
      });
      if (!targetPath) return false;
    }

    if (!currentBytes) {
      const rawBuf = await invoke('read_file_bytes', {
        filePath: reqPath,
        archiveEntry: reqEntry,
        offset: null,
        length: null
      });
      currentBytes = new Uint8Array(rawBuf);
    }
    const pdfLibDoc = await PDFDocument.load(currentBytes, { ignoreEncryption: true });
    const fontCache = {};
    const getPdfFont = async (bold, italic) => {
      const key = `${bold ? 'B' : ''}${italic ? 'I' : ''}` || 'R';
      if (!fontCache[key]) {
        const std = bold && italic ? StandardFonts.HelveticaBoldOblique
          : bold ? StandardFonts.HelveticaBold
          : italic ? StandardFonts.HelveticaOblique
          : StandardFonts.Helvetica;
        fontCache[key] = await pdfLibDoc.embedFont(std);
      }
      return fontCache[key];
    };

    for (const h of hlAnnotations) {
      if (h.pageIndex < 0 || h.pageIndex >= pdfLibDoc.getPageCount()) continue;
      const page = pdfLibDoc.getPage(h.pageIndex);
      const { width, height } = page.getSize();
      const c = HL_PDF_COLORS[h.color] || HL_PDF_COLORS.yellow;
      const rx = h.normX * width;
      const rw = h.normW * width;
      const rh = h.normH * height;
      const ry = height - (h.normY * height) - rh;
      page.drawRectangle({ x: rx, y: ry, width: rw, height: rh, color: rgb(c.r, c.g, c.b), opacity: 0.38 });
    }

    for (const ann of textAnnotations) {
      if (!ann.text || !ann.text.trim() || ann.pageIndex < 0 || ann.pageIndex >= pdfLibDoc.getPageCount()) continue;
      const page = pdfLibDoc.getPage(ann.pageIndex);
      const { width, height } = page.getSize();
      const font = await getPdfFont(Boolean(ann.bold), Boolean(ann.italic));
      const size = Math.max(6, Math.min(96, Number(ann.fontSize) || 14));
      const hex = String(ann.color || '#000000').replace('#', '');
      const cr = parseInt(hex.slice(0, 2), 16) / 255 || 0;
      const cg = parseInt(hex.slice(2, 4), 16) / 255 || 0;
      const cb = parseInt(hex.slice(4, 6), 16) / 255 || 0;
      const x = Math.max(0, Math.min(width - 10, ann.normX * width));
      const boxTopY = height - (ann.normY * height);
      const maxBoxW = ann.normW ? Math.max(30, ann.normW * width - 6) : null;

      // Wrap lines cleanly if the box was resized
      const wrappedLines = [];
      for (const rawLine of ann.text.split(/\r?\n/)) {
        const safe = rawLine.replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
        if (!maxBoxW || !safe) {
          wrappedLines.push(safe);
          continue;
        }
        let cur = '';
        for (const word of safe.split(/(\s+)/)) {
          const test = cur + word;
          if (cur && font.widthOfTextAtSize(test, size) > maxBoxW) {
            wrappedLines.push(cur.trimEnd());
            cur = word.trimStart();
          } else {
            cur = test;
          }
        }
        wrappedLines.push(cur);
      }

      const lineH = size * 1.25;
      if (ann.bg && ann.bg !== 'transparent') {
        const longest = Math.max(20, ...wrappedLines.map(l => (l ? font.widthOfTextAtSize(l, size) : 0)));
        const bgW = ann.normW ? Math.max(30, ann.normW * width) : (longest + 10);
        const bgH = Math.max(ann.normH ? ann.normH * height : 0, wrappedLines.length * lineH + 6);
        const bgColor = ann.bg === 'black' ? rgb(0, 0, 0) : rgb(1, 1, 1);
        const bgOpacity = ann.bg === 'half-white' ? 0.5 : 1.0;
        page.drawRectangle({
          x,
          y: boxTopY - bgH,
          width: bgW,
          height: bgH,
          color: bgColor,
          opacity: bgOpacity
        });
      }

      const startY = boxTopY - size - 2;
      wrappedLines.forEach((line, idx) => {
        if (line) page.drawText(line, { x: x + 3, y: startY - idx * lineH, size, font, color: rgb(cr, cg, cb) });
      });
    }

    for (const s of pencilAnnotations) {
      if (!s.points || s.points.length === 0 || s.pageIndex < 0 || s.pageIndex >= pdfLibDoc.getPageCount()) continue;
      const page = pdfLibDoc.getPage(s.pageIndex);
      const { width, height } = page.getSize();
      const hex = String(s.color || '#000000').replace('#', '');
      const cr = parseInt(hex.slice(0, 2), 16) / 255 || 0;
      const cg = parseInt(hex.slice(2, 4), 16) / 255 || 0;
      const cb = parseInt(hex.slice(4, 6), 16) / 255 || 0;
      const col = rgb(cr, cg, cb);
      const thickness = Math.max(0.8, Math.min(24, Number(s.width) || 3.5));

      if (s.points.length === 1) {
        const px = s.points[0].nx * width;
        const py = height - s.points[0].ny * height;
        page.drawLine({ start: { x: px, y: py }, end: { x: px + 0.2, y: py }, thickness, color: col, lineCap: LineCapStyle.Round });
      } else {
        for (let i = 1; i < s.points.length; i++) {
          page.drawLine({
            start: { x: s.points[i - 1].nx * width, y: height - s.points[i - 1].ny * height },
            end: { x: s.points[i].nx * width, y: height - s.points[i].ny * height },
            thickness,
            color: col,
            lineCap: LineCapStyle.Round
          });
        }
      }
    }

    const savedBytes = await pdfLibDoc.save();
    const nextB64 = uint8ArrayToBase64(savedBytes);
    await invoke('save_binary_file', { filePath: targetPath, base64Data: nextB64 });

    currentBytes = new Uint8Array(savedBytes);
    pdfDraft.currentBytes = currentBytes;
    textAnnotations.length = 0;
    hlAnnotations.length = 0;
    pencilAnnotations.length = 0;
    pdfUndoStack.length = 0;
    addTextMode = false;
    pencilMode = false;
    eraserMode = false;
    setDirty(false);
    pdfDoc = await pdfjsLib.getDocument({ data: currentBytes.slice() }).promise;
    drawControls();
    await renderPages();
    els.statusLeft.textContent = `Saved PDF with edits & highlights to ${targetPath}`;
    return true;
  }

  state.pdfState = {
    savePdfFn: savePdf,
    applyHighlightFromSelection: applyPdfSelectionHighlight
  };

  async function renderPages() {
    const mySeq = ++renderSeq;
    if (pageObserver) {
      pageObserver.disconnect();
      pageObserver = null;
    }
    stage.innerHTML = '';
    if (textMode) {
      const paper = document.createElement('div');
      paper.className = 'paper';
      paper.style.width = '100%';
      const allSections = [];
      for (let p = 1; p <= pdfDoc.numPages; p++) {
        const page = await pdfDoc.getPage(p);
        const tc = await page.getTextContent();
        const paras = extractPageParagraphs(tc);
        for (const n of textAnnotations.filter(a => a.pageIndex === p - 1 && a.text.trim())) paras.push(n.text.trim());
        paras.forEach((txt, idx) => allSections.push({ page: p, index: idx + 1, text: txt }));
      }
      const fullPlain = allSections.map(s => s.text).join('\n\n');
      const topActions = document.createElement('div');
      topActions.style.cssText = 'display:flex;gap:8px;margin-bottom:16px;';
      topActions.appendChild(makeBtn('Copy All Text', async () => {
        await navigator.clipboard.writeText(fullPlain);
        els.statusLeft.textContent = 'Copied all PDF text!';
      }));
      topActions.appendChild(makeBtn('Save as .txt', async () => {
        const out = await saveDialog({ title: 'Save Plain Text', defaultPath: `${meta.name.replace(/\.pdf$/i, '')}.txt`, filters: [{ name: 'Text (*.txt)', extensions: ['txt'] }] });
        if (out) { await invoke('save_text_file', { filePath: out, text: fullPlain }); els.statusLeft.textContent = `Saved ${out}`; }
      }));
      paper.appendChild(topActions);

      if (!allSections.length) {
        paper.innerHTML += '<p style="color:#8b949e;">No selectable text found (may be a scanned image PDF).</p>';
      } else {
        for (const sec of allSections) {
          const card = document.createElement('div');
          card.className = 'pdf-section-card';
          const head = document.createElement('div');
          head.className = 'pdf-section-head';
          head.innerHTML = `<span>Page ${sec.page} • Section ${sec.index}</span>`;
          const cBtn = makeBtn('Copy Section', async () => {
            await navigator.clipboard.writeText(sec.text);
            cBtn.textContent = 'Copied!';
            setTimeout(() => { cBtn.textContent = 'Copy Section'; }, 1100);
          });
          head.appendChild(cBtn);
          const body = document.createElement('p');
          body.className = 'pdf-section-body';
          body.textContent = sec.text;
          card.appendChild(head); card.appendChild(body);
          paper.appendChild(card);
        }
      }
      stage.appendChild(paper);
      const secSearch = createDomSearcher(() => paper);
      state.searchCtrl = secSearch;
      if (state.findQuery) secSearch.onQuery(state.findQuery);
      return;
    }
    setPdfPageSearchCtrl();

    const outputScale = Math.min(2, Math.max(window.devicePixelRatio || 1, 1.5));
    const page1 = await pdfDoc.getPage(1);
    if (mySeq !== renderSeq) return;
    const defaultVp = page1.getViewport({ scale });
    const defW = Math.floor(defaultVp.width);
    const defH = Math.floor(defaultVp.height);

    const renderSinglePage = async (p, pWrap, card, canvas, textLayerDiv) => {
      if (mySeq !== renderSeq || card.dataset.rendered === '1') return;
      card.dataset.rendered = '1';
      const page = p === 1 ? page1 : await pdfDoc.getPage(p);
      if (mySeq !== renderSeq) return;
      const viewport = page.getViewport({ scale });
      const w = Math.floor(viewport.width);
      const h = Math.floor(viewport.height);

      pWrap.style.width = `${w}px`;
      card.style.width = `${w}px`;
      card.style.height = `${h}px`;
      canvas.width = Math.floor(viewport.width * outputScale);
      canvas.height = Math.floor(viewport.height * outputScale);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      textLayerDiv.style.setProperty('--scale-factor', String(viewport.scale));

      const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null;
      await page.render({ canvasContext: canvas.getContext('2d'), transform, viewport }).promise;
      if (mySeq !== renderSeq) return;
      const textLayer = new pdfjsLib.TextLayer({
        textContentSource: page.streamTextContent(),
        container: textLayerDiv,
        viewport
      });
      await textLayer.render();
      if (state.findQuery) highlightPdfTextLayer(card, p, state.findQuery);
    };

    ensurePageRenderedFn = async (pageNum) => {
      const pWrap = stage.querySelector(`.pdf-page-wrap[data-page-num="${pageNum}"]`);
      const card = pWrap?.querySelector('.pdf-page-card');
      const canvas = card?.querySelector('canvas');
      const tl = card?.querySelector('.textLayer');
      if (pWrap && card && canvas && tl && card.dataset.rendered === '0') {
        await renderSinglePage(pageNum, pWrap, card, canvas, tl);
      }
    };

    pageObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const pWrap = entry.target;
        const p = Number(pWrap.dataset.pageNum);
        const card = pWrap.querySelector('.pdf-page-card');
        const canvas = card?.querySelector('canvas');
        const tl = card?.querySelector('.textLayer');
        if (card && canvas && tl && card.dataset.rendered === '0') {
          renderSinglePage(p, pWrap, card, canvas, tl);
        }
      }
    }, { root: stage, rootMargin: '600px 0px' });

    for (let p = 1; p <= pdfDoc.numPages; p++) {
      const pWrap = document.createElement('div');
      pWrap.className = 'pdf-page-wrap';
      pWrap.dataset.pageNum = String(p);
      pWrap.style.width = `${defW}px`;

      const pHead = document.createElement('div');
      pHead.className = 'pdf-page-header';
      pHead.innerHTML = `<span>Page ${p} of ${pdfDoc.numPages}</span>`;
      const copyPg = makeBtn('Copy Page', async () => {
        const pg = await pdfDoc.getPage(p);
        const tc = await pg.getTextContent();
        await navigator.clipboard.writeText(extractPageParagraphs(tc).join('\n\n'));
        copyPg.textContent = 'Copied!';
        setTimeout(() => { copyPg.textContent = 'Copy Page'; }, 1100);
      });
      pHead.appendChild(copyPg);

      const card = document.createElement('div');
      card.className = `pdf-page-card${addTextMode ? ' add-text-cursor' : ''}${pencilMode ? ' pencil-cursor' : ''}${eraserMode ? ' eraser-cursor' : ''}`;
      card.dataset.pageIndex = String(p - 1);
      card.dataset.rendered = '0';
      card.style.width = `${defW}px`;
      card.style.height = `${defH}px`;

      const canvas = document.createElement('canvas');
      card.appendChild(canvas);

      const textLayerDiv = document.createElement('div');
      textLayerDiv.className = 'textLayer';
      card.appendChild(textLayerDiv);

      card.addEventListener('mousedown', (e) => {
        if (!state.editMode || e.button !== 0) return;
        if (e.target.closest('.pdf-text-note, .pdf-note-del, .pdf-note-resize')) return;

        if (eraserMode) {
          e.preventDefault();
          e.stopPropagation();
          const preErase = snapshotPdfState();
          startSweptEraserSession({
            e,
            targetEl: card,
            pencilAnnotations,
            pageIndexOrNull: p - 1,
            getScale: () => scale,
            onRender: () => renderPencilLayer(card, p - 1),
            onCommit: (erasedAny) => {
              if (erasedAny) {
                pdfUndoStack.push(preErase);
                if (pdfUndoStack.length > 80) pdfUndoStack.shift();
                setDirty(textAnnotations.length > 0 || hlAnnotations.length > 0 || pencilAnnotations.length > 0);
                drawControls();
              }
            }
          });
          return;
        }

        if (!pencilMode) return;
        e.preventDefault();
        e.stopPropagation();
        const rect = card.getBoundingClientRect();
        const cw = Math.max(1, parseFloat(card.style.width) || rect.width);
        const ch = Math.max(1, parseFloat(card.style.height) || rect.height);
        const toNorm = (cx, cy) => ({
          nx: Math.max(0, Math.min(1, (cx - rect.left) / rect.width)),
          ny: Math.max(0, Math.min(1, (cy - rect.top) / rect.height))
        });

        const preStroke = snapshotPdfState();
        const stroke = {
          pageIndex: p - 1,
          color: pencilColor,
          width: pencilWidth,
          points: [toNorm(e.clientX, e.clientY)]
        };
        let svg = card.querySelector('svg.pdf-pencil-layer');
        if (!svg) {
          renderPencilLayer(card, p - 1);
          svg = card.querySelector('svg.pdf-pencil-layer');
        }
        const livePath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        livePath.setAttribute('fill', 'none');
        livePath.setAttribute('stroke', stroke.color);
        livePath.setAttribute('stroke-width', String(stroke.width * scale));
        livePath.setAttribute('stroke-linecap', 'round');
        livePath.setAttribute('stroke-linejoin', 'round');
        const updateLiveD = () => {
          const pts = stroke.points;
          const d = pts.length === 1
            ? `M ${(pts[0].nx * cw).toFixed(1)} ${(pts[0].ny * ch).toFixed(1)} l 0.1 0`
            : 'M ' + pts.map(pt => `${(pt.nx * cw).toFixed(1)} ${(pt.ny * ch).toFixed(1)}`).join(' L ');
          livePath.setAttribute('d', d);
        };
        updateLiveD();
        svg.appendChild(livePath);

        const onDrawMove = (mv) => {
          const nextPt = toNorm(mv.clientX, mv.clientY);
          const prev = stroke.points[stroke.points.length - 1];
          const dx = (nextPt.nx - prev.nx) * rect.width;
          const dy = (nextPt.ny - prev.ny) * rect.height;
          if (Math.hypot(dx, dy) >= 1.5) {
            stroke.points.push(nextPt);
            updateLiveD();
          }
        };
        const onDrawUp = () => {
          window.removeEventListener('mousemove', onDrawMove);
          window.removeEventListener('mouseup', onDrawUp);
          pdfUndoStack.push(preStroke);
          if (pdfUndoStack.length > 80) pdfUndoStack.shift();
          pencilAnnotations.push(stroke);
          setDirty(true);
          drawControls();
        };
        window.addEventListener('mousemove', onDrawMove);
        window.addEventListener('mouseup', onDrawUp);
      });

      card.addEventListener('click', (e) => {
        if (!state.editMode || !addTextMode) return;
        if (e.target.closest('.pdf-text-note')) return;
        const rect = card.getBoundingClientRect();
        const ann = {
          pageIndex: p - 1,
          normX: Math.max(0, Math.min(0.9, (e.clientX - rect.left) / rect.width)),
          normY: Math.max(0, Math.min(0.92, (e.clientY - rect.top) / rect.height)),
          normW: null,
          normH: null,
          fontSize: nextFontSize,
          color: nextTextColor,
          bg: nextTextBg,
          bold: nextBold,
          italic: nextItalic,
          text: 'New text'
        };
        pushPdfUndo();
        textAnnotations.push(ann);
        setDirty(true);
        const created = createNoteElement(ann, card);
        selectNote(ann, created.note, created.editable);
        drawControls();
        created.editable.focus();
        const range = document.createRange();
        range.selectNodeContents(created.editable);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      });

      card.addEventListener('mouseup', () => {
        if (state.editMode && state.activeHlColor) {
          setTimeout(() => applyPdfSelectionHighlight(state.activeHlColor), 10);
        }
      });

      renderHighlightLayer(card, p - 1);
      renderPencilLayer(card, p - 1);
      for (const ann of textAnnotations.filter(a => a.pageIndex === p - 1)) createNoteElement(ann, card);

      pWrap.appendChild(pHead); pWrap.appendChild(card);
      stage.appendChild(pWrap);
      pageObserver.observe(pWrap);
    }
  }

  drawControls();
  await renderPages();
}

/* ---------- SQLITE / ARCHIVE / MEDIA / BINARY / HEX / INFO ---------- */
async function renderSqlite(resp) {
  const SQL = await initSqlJs({ locateFile: () => '/sql-wasm.wasm' });
  const db = new SQL.Database(resp.rawBytes);
  const tRes = db.exec("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name;");
  const tables = tRes.length ? tRes[0].values.map(v => v[0]) : [];

  const split = document.createElement('div'); split.className = 'split-view';
  const sidebar = document.createElement('div'); sidebar.className = 'sidebar';
  const right = document.createElement('div'); right.className = 'sheet-container';
  const qBar = document.createElement('div');
  qBar.style.cssText = 'display:flex;gap:8px;padding:10px;border-bottom:1px solid var(--border);background:var(--bg-elevated);';
  const sqlIn = document.createElement('input');
  sqlIn.className = 'text-input';
  sqlIn.style.cssText = 'flex:1;font-family:var(--mono);';
  sqlIn.value = tables[0] ? `SELECT * FROM "${tables[0]}" LIMIT 200;` : 'SELECT name, sql FROM sqlite_master;';
  const runBtn = makeBtn('Run SQL', () => runQ(sqlIn.value));
  runBtn.classList.add('btn-primary');
  qBar.appendChild(sqlIn); qBar.appendChild(runBtn);
  const grid = document.createElement('div'); grid.className = 'grid-scroll';
  right.appendChild(qBar); right.appendChild(grid);
  split.appendChild(sidebar); split.appendChild(right);
  els.viewerHost.appendChild(split);

  let activeTable = tables[0] || null;
  function drawSide() {
    sidebar.innerHTML = '<div style="font-size:11px;color:#8b949e;padding:4px 8px;">TABLES</div>';
    for (const t of tables) {
      let cnt = '?';
      try { cnt = db.exec(`SELECT COUNT(*) FROM "${t.replace(/"/g, '""')}";`)[0].values[0][0]; } catch {}
      const it = document.createElement('div');
      it.className = `sidebar-item${t === activeTable ? ' active' : ''}`;
      it.innerHTML = `<span>${escapeHtml(t)}</span><span class="format-chip">${cnt}</span>`;
      it.onclick = () => { activeTable = t; sqlIn.value = `SELECT * FROM "${t.replace(/"/g, '""')}" LIMIT 200;`; drawSide(); runQ(sqlIn.value); };
      sidebar.appendChild(it);
    }
  }
  function runQ(sql) {
    grid.innerHTML = '';
    try {
      const res = db.exec(sql);
      if (!res.length) { grid.innerHTML = '<div style="padding:20px;color:#8b949e;">0 rows returned.</div>'; return; }
      const { columns, values } = res[0];
      const table = document.createElement('table'); table.className = 'data-grid';
      const thead = document.createElement('thead'); const htr = document.createElement('tr');
      for (const c of columns) { const th = document.createElement('th'); th.textContent = c; htr.appendChild(th); }
      thead.appendChild(htr); table.appendChild(thead);
      const tbody = document.createElement('tbody');
      for (const row of values) {
        const tr = document.createElement('tr');
        for (const v of row) { const td = document.createElement('td'); td.textContent = v === null ? 'NULL' : String(v); tr.appendChild(td); }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody); grid.appendChild(table);
    } catch (e) { grid.innerHTML = `<div style="padding:20px;color:#fca5a5;">${escapeHtml(e.message)}</div>`; }
  }
  drawSide(); runQ(sqlIn.value);
}

function renderArchive(meta, parsed) {
  let filter = '';
  els.subbarLeft.textContent = `${parsed.entries.length} entries — click Read to inspect any file inside`;
  els.findBox.style.display = 'flex';
  const scroll = document.createElement('div'); scroll.className = 'grid-scroll';
  els.viewerHost.appendChild(scroll);
  state.activeScrollEl = scroll;
  state.searchCtrl = {
    onQuery: (q) => { filter = (q || '').toLowerCase(); draw(); },
    onNext: () => {},
    onPrev: () => {}
  };
  function draw() {
    scroll.innerHTML = '';
    const table = document.createElement('table'); table.className = 'data-grid';
    table.innerHTML = '<thead><tr><th>Path inside archive</th><th>Type</th><th>Uncompressed</th><th>Compressed</th><th>Action</th></tr></thead>';
    const tbody = document.createElement('tbody');
    const frag = document.createDocumentFragment();
    const archiveFile = state.archiveParent || meta.path;
    let shown = 0;
    for (const e of parsed.entries) {
      if (filter && !e.path.toLowerCase().includes(filter)) continue;
      if (++shown > 1000) break;
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${e.dir ? '📁 ' : '📄 '}${escapeHtml(e.path)}</td><td>${e.dir ? 'Folder' : 'File'}</td><td>${e.dir ? '—' : formatBytes(e.uncompressedSize)}</td><td>${e.dir ? '—' : formatBytes(e.compressedSize)}</td><td></td>`;
      if (!e.dir) {
        const b = makeBtn('Read', () => openArchiveEntry(archiveFile, e.path));
        tr.lastElementChild.appendChild(b);
      }
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
    table.appendChild(tbody); scroll.appendChild(table);
  }
  draw();
}

function renderImage(meta, resp) {
  let zoom = 1, rot = 0, checker = true;
  const mime = meta.mime || 'image/png';
  if (!resp.rawBytes) {
    els.viewerHost.innerHTML = '<div class="reader-scroll"><div class="info-card" style="max-width:560px;margin:40px auto;"><h3>Large Image File</h3><p>Unable to preview this image in memory. Use <strong>Hex</strong> or <strong>Info</strong> mode to inspect it.</p></div></div>';
    return;
  }
  const src = URL.createObjectURL(new Blob([resp.rawBytes], { type: mime }));
  const stage = document.createElement('div');
  stage.className = `media-stage image-pan${checker ? ' checker' : ''}`;
  stage.tabIndex = 0;
  els.viewerHost.appendChild(stage);
  state.activeScrollEl = stage;

  const inner = document.createElement('div');
  inner.className = 'media-stage-inner';
  const img = document.createElement('img');
  img.src = src;
  img.draggable = false;
  inner.appendChild(img);
  stage.appendChild(inner);

  let natW = 0, natH = 0;
  const apply = (preserveCenter = true) => {
    const oldW = Math.max(1, stage.scrollWidth);
    const oldH = Math.max(1, stage.scrollHeight);
    const rx = (stage.scrollLeft + stage.clientWidth / 2) / oldW;
    const ry = (stage.scrollTop + stage.clientHeight / 2) / oldH;
    if (natW > 0 && natH > 0) {
      const w = Math.max(20, Math.round(natW * zoom));
      const h = Math.max(20, Math.round(natH * zoom));
      const swapped = rot % 180 !== 0;
      inner.style.width = `${swapped ? h : w}px`;
      inner.style.height = `${swapped ? w : h}px`;
      img.style.width = `${w}px`;
      img.style.height = `${h}px`;
      img.style.transform = `rotate(${rot}deg)`;
    }
    stage.className = `media-stage image-pan${checker ? ' checker' : ''}`;
    if (preserveCenter && natW > 0) {
      stage.scrollLeft = Math.max(0, rx * stage.scrollWidth - stage.clientWidth / 2);
      stage.scrollTop = Math.max(0, ry * stage.scrollHeight - stage.clientHeight / 2);
    }
  };

  img.onload = () => {
    natW = img.naturalWidth || 800;
    natH = img.naturalHeight || 600;
    const fit = Math.min(1, (stage.clientWidth - 64) / natW, (stage.clientHeight - 64) / natH);
    zoom = Math.max(0.15, fit);
    apply(false);
  };

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoom = Math.max(0.1, Math.min(8, zoom * (e.deltaY < 0 ? 1.12 : 0.89)));
    apply(true);
  }, { passive: false });

  let imgDrag = null;
  stage.addEventListener('mousedown', (e) => {
    if (e.button !== 0 && e.button !== 1) return;
    e.preventDefault();
    stage.focus();
    stage.classList.add('panning');
    imgDrag = { x: e.clientX, y: e.clientY, sl: stage.scrollLeft, st: stage.scrollTop };
  });
  window.addEventListener('mousemove', (e) => {
    if (!imgDrag) return;
    stage.scrollLeft = imgDrag.sl - (e.clientX - imgDrag.x);
    stage.scrollTop = imgDrag.st - (e.clientY - imgDrag.y);
  });
  window.addEventListener('mouseup', () => {
    if (!imgDrag) return;
    imgDrag = null;
    stage.classList.remove('panning');
  });

  els.subbarLeft.appendChild(makeBtn('Zoom -', () => { zoom = Math.max(0.1, zoom * 0.85); apply(true); }));
  els.subbarLeft.appendChild(makeBtn('Zoom +', () => { zoom = Math.min(8, zoom * 1.18); apply(true); }));
  els.subbarLeft.appendChild(makeBtn('Reset', () => { zoom = 1; rot = 0; apply(false); }));
  els.subbarLeft.appendChild(makeBtn('Rotate 90°', () => { rot = (rot + 90) % 360; apply(false); }));
  els.subbarLeft.appendChild(makeBtn('Grid', () => { checker = !checker; apply(false); }));
}

function renderBinarySmart(resp) {
  let filter = '';
  let strPage = 0;
  const STR_PER_PAGE = 200;
  els.findBox.style.display = 'flex';
  const scroll = document.createElement('div'); scroll.className = 'grid-scroll';
  els.viewerHost.appendChild(scroll);
  state.activeScrollEl = scroll;
  state.searchCtrl = {
    onQuery: (q) => { filter = (q || '').toLowerCase(); strPage = 0; draw(); },
    onNext: () => {},
    onPrev: () => {}
  };
  function draw() {
    const allStrings = resp.strings || [];
    const filtered = filter ? allStrings.filter(s => s.text.toLowerCase().includes(filter)) : allStrings;
    const totalPages = Math.max(1, Math.ceil(filtered.length / STR_PER_PAGE));
    if (strPage >= totalPages) strPage = totalPages - 1;
    const startIdx = strPage * STR_PER_PAGE;
    const pageItems = filtered.slice(startIdx, startIdx + STR_PER_PAGE);

    els.subbarLeft.innerHTML = '';
    els.subbarLeft.appendChild(makeBtn('Hex Inspector', () => switchViewMode('hex')));
    els.subbarLeft.appendChild(makeBtn('Force Read as Text', () => switchViewMode('text')));
    if (totalPages > 1) {
      const prevS = makeBtn('◀ Prev 200', () => { if (strPage > 0) { strPage--; draw(); } });
      prevS.disabled = strPage === 0;
      const nextS = makeBtn('Next 200 ▶', () => { if (strPage + 1 < totalPages) { strPage++; draw(); } });
      nextS.disabled = strPage + 1 >= totalPages;
      els.subbarLeft.appendChild(prevS);
      els.subbarLeft.appendChild(nextS);
    }
    const sp = document.createElement('span');
    sp.textContent = filtered.length
      ? `Strings ${startIdx + 1}-${startIdx + pageItems.length} of ${filtered.length.toLocaleString()}`
      : '0 readable strings extracted';
    els.subbarLeft.appendChild(sp);
    els.findCount.textContent = filter ? `${filtered.length} hits` : '';

    scroll.innerHTML = '';
    const table = document.createElement('table'); table.className = 'data-grid';
    table.innerHTML = '<thead><tr><th>Offset</th><th>Encoding</th><th>Readable String</th></tr></thead>';
    const tbody = document.createElement('tbody');
    const frag = document.createDocumentFragment();
    for (const s of pageItems) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td style="font-family:var(--mono);color:#60a5fa;">0x${s.offset.toString(16).toUpperCase().padStart(8, '0')}</td><td>${s.encoding}</td><td style="font-family:var(--mono);white-space:pre-wrap;max-width:none;">${escapeHtml(s.text)}</td>`;
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
    table.appendChild(tbody); scroll.appendChild(table);
  }
  draw();
}

async function renderHexViewer(meta) {
  const scroll = document.createElement('div'); scroll.className = 'reader-scroll';
  els.viewerHost.appendChild(scroll);
  state.activeScrollEl = scroll;
  async function loadPage() {
    const res = await invoke('read_hex_range', {
      filePath: meta.archiveParent || meta.path,
      archiveEntry: meta.archiveEntry || null,
      offset: state.hexOffset,
      length: state.hexPageSize
    });
    els.subbarLeft.innerHTML = '';

    els.subbarLeft.appendChild(makeBtn('◀ Prev 4KB', () => { state.hexOffset = Math.max(0, state.hexOffset - state.hexPageSize); loadPage(); }));
    els.subbarLeft.appendChild(makeBtn('Next 4KB ▶', () => { if (state.hexOffset + state.hexPageSize < res.totalSize) { state.hexOffset += state.hexPageSize; loadPage(); } }));
    const jin = document.createElement('input'); jin.className = 'text-input'; jin.placeholder = 'Hex offset'; jin.style.width = '140px';
    els.subbarLeft.appendChild(jin);
    els.subbarLeft.appendChild(makeBtn('Go', () => {
      const p = parseInt(jin.value.replace(/^0x/i, ''), 16);
      if (!Number.isNaN(p) && p >= 0) { state.hexOffset = Math.min(Math.max(0, res.totalSize - 16), p - (p % 16)); loadPage(); }
    }));
    const pos = document.createElement('span');
    pos.textContent = `0x${res.offset.toString(16).toUpperCase()}–0x${(res.offset + res.bytes.length).toString(16).toUpperCase()} / ${formatBytes(res.totalSize)}`;
    els.subbarLeft.appendChild(pos);
    scroll.innerHTML = '';
    const table = document.createElement('table'); table.className = 'hex-table';
    const tbody = document.createElement('tbody');
    for (let i = 0; i < res.bytes.length; i += 16) {
      const slice = res.bytes.slice(i, i + 16);
      const off = (res.offset + i).toString(16).toUpperCase().padStart(8, '0');
      const hp = []; let asc = '';
      for (let j = 0; j < 16; j++) {
        if (j < slice.length) {
          const b = slice[j];
          hp.push(b.toString(16).toUpperCase().padStart(2, '0'));
          asc += (b >= 0x20 && b <= 0x7E) ? String.fromCharCode(b) : '.';
        } else { hp.push('  '); asc += ' '; }
        if (j === 7) hp.push('');
      }
      const tr = document.createElement('tr');
      tr.innerHTML = `<td class="hex-off">${off}</td><td class="hex-bytes">${hp.join(' ')}</td><td class="hex-ascii">${escapeHtml(asc)}</td>`;
      tbody.appendChild(tr);
    }
    table.appendChild(tbody); scroll.appendChild(table);
  }
  await loadPage();
}

function renderInfo(meta) {
  const scroll = document.createElement('div'); scroll.className = 'reader-scroll';
  scroll.innerHTML = `<div class="info-grid">
    <div class="info-card"><h3>File Identity</h3>
      <div class="kv-row"><span class="kv-key">Name</span><span class="kv-val">${escapeHtml(meta.name)}</span></div>
      <div class="kv-row"><span class="kv-key">Extension</span><span class="kv-val">${escapeHtml(meta.extension)}</span></div>
      <div class="kv-row"><span class="kv-key">Signature</span><span class="kv-val">${escapeHtml(meta.magicLabel || 'Text / Generic')}</span></div>
      <div class="kv-row"><span class="kv-key">MIME</span><span class="kv-val">${escapeHtml(meta.mime || '—')}</span></div>
      <div class="kv-row"><span class="kv-key">Path</span><span class="kv-val">${escapeHtml(meta.path)}</span></div>
    </div>
    <div class="info-card"><h3>Size &amp; Hashes</h3>
      <div class="kv-row"><span class="kv-key">Size</span><span class="kv-val">${formatBytes(meta.size)} (${meta.size.toLocaleString()} B)</span></div>
      <div class="kv-row"><span class="kv-key">MD5</span><span class="kv-val" id="infoMd5">Calculating...</span></div>
      <div class="kv-row"><span class="kv-key">SHA-256</span><span class="kv-val" id="infoSha256">Calculating...</span></div>
    </div>
  </div>`;
  els.viewerHost.appendChild(scroll);
  state.activeScrollEl = scroll;
  if (!meta.archiveParent && meta.path && !meta.path.includes('::')) {
    invoke('compute_file_hashes', { filePath: meta.path }).then((h) => {
      const mEl = scroll.querySelector('#infoMd5');
      const sEl = scroll.querySelector('#infoSha256');
      if (mEl) mEl.textContent = h.md5;
      if (sEl) sEl.textContent = h.sha256;
    }).catch(() => {
      const mEl = scroll.querySelector('#infoMd5');
      const sEl = scroll.querySelector('#infoSha256');
      if (mEl) mEl.textContent = 'Unavailable';
      if (sEl) sEl.textContent = 'Unavailable';
    });
  } else {
    scroll.querySelector('#infoMd5').textContent = 'Archive entry';
    scroll.querySelector('#infoSha256').textContent = 'Archive entry';
  }
}

/* ---------- SAVE FUNCTION (Ctrl+S) ---------- */
async function saveCurrentFile() {
  if (!state.resp) return false;
  try {
    if (state.resp.kind === 'pdf' && state.pdfState) {
      return await state.pdfState.savePdfFn(false);
    }
    const textToSave = ensureEditableText();
    const docAnns = { textNotes: state.docTextAnnotations, pencilStrokes: state.docPencilAnnotations };
    if (state.parsed?.isDocx && state.docxRawBytes && !state.archiveEntry) {
      els.statusLeft.textContent = 'Saving Word document (.docx)...';
      const updatedDocx = await updateDocxWithEdits(state.docxRawBytes, textToSave, state.textHighlights);
      const base64Data = uint8ArrayToBase64(updatedDocx);
      await invoke('save_binary_file', { filePath: state.resp.meta.path, base64Data });
      await invoke('save_file_highlights', { filePath: state.resp.meta.path, highlights: state.textHighlights });
      await invoke('save_file_annotations', { filePath: state.resp.meta.path, annotations: docAnns });
      state.docxRawBytes = updatedDocx;
      syncParsedTextAfterEdit();
      setDirty(false);
      els.statusLeft.textContent = `Saved ${state.resp.meta.path}`;
      return true;
    }
    if (isCodingFile(state.resp.meta)) {
      if (!state.archiveEntry && state.resp.meta?.path) {
        await invoke('save_file_highlights', { filePath: state.resp.meta.path, highlights: state.textHighlights });
        await invoke('save_file_annotations', { filePath: state.resp.meta.path, annotations: { textNotes: [], pencilStrokes: state.docPencilAnnotations } });
      }
      syncParsedTextAfterEdit();
      setDirty(false);
      els.statusLeft.textContent = `Saved highlights & pencil annotations for ${state.resp.meta.name}`;
      return true;
    }
    if (isNativeTextEditable(state.resp)) {
      await invoke('save_text_file', { filePath: state.resp.meta.path, text: textToSave });
      await invoke('save_file_highlights', { filePath: state.resp.meta.path, highlights: state.textHighlights });
      await invoke('save_file_annotations', { filePath: state.resp.meta.path, annotations: docAnns });
      syncParsedTextAfterEdit();
      setDirty(false);
      els.statusLeft.textContent = `Saved ${state.resp.meta.path}`;
      return true;
    }
    const baseText = extractPlainTextForEdit(state.resp, state.parsed);
    if (!state.archiveEntry && state.resp.meta?.path && textToSave === baseText) {
      await invoke('save_file_highlights', { filePath: state.resp.meta.path, highlights: state.textHighlights });
      await invoke('save_file_annotations', { filePath: state.resp.meta.path, annotations: docAnns });
      syncParsedTextAfterEdit();
      setDirty(false);
      els.statusLeft.textContent = `Saved highlights & annotations for ${state.resp.meta.name}`;
      return true;
    }
    const defaultName = `${state.resp.meta.name.replace(/\.[^.]+$/, '')}-edited.txt`;
    const outPath = await saveDialog({
      title: 'Save Plain Text',
      defaultPath: defaultName,
      filters: [{ name: 'Plain Text (*.txt)', extensions: ['txt'] }, { name: 'All Files (*.*)', extensions: ['*'] }]
    });
    if (!outPath) return false;
    await invoke('save_text_file', { filePath: outPath, text: textToSave });
    await invoke('save_file_highlights', { filePath: outPath, highlights: state.textHighlights });
    await invoke('save_file_annotations', { filePath: outPath, annotations: docAnns });
    if (!state.archiveEntry && state.resp.meta?.path) {
      await invoke('save_file_highlights', { filePath: state.resp.meta.path, highlights: state.textHighlights });
      await invoke('save_file_annotations', { filePath: state.resp.meta.path, annotations: docAnns });
    }
    setDirty(false);
    els.statusLeft.textContent = `Saved plain text & annotations to ${outPath}`;
    return true;
  } catch (err) {
    els.statusLeft.textContent = `Save failed: ${err}`;
    return false;
  }
}

/* ---------- FLOATING SELECTION POPUP (COPY + 4 HIGHLIGHT COLORS) ---------- */
function hideSelectionPopup() {
  els.selectionPopup.style.display = 'none';
}

function updateSelectionPopup() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
    hideSelectionPopup();
    return;
  }
  const text = sel.toString().trim();
  if (!text) {
    hideSelectionPopup();
    return;
  }
  const range = sel.getRangeAt(0);
  if (!els.viewerHost.contains(range.commonAncestorContainer)) {
    hideSelectionPopup();
    return;
  }
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    hideSelectionPopup();
    return;
  }
  els.popHlGroup.style.display = state.editMode ? 'flex' : 'none';
  els.selectionPopup.style.display = 'flex';
  const popW = els.selectionPopup.offsetWidth || 120;
  const left = Math.max(10, Math.min(window.innerWidth - popW - 10, rect.left + rect.width / 2 - popW / 2));
  const top = Math.max(10, rect.top - 42);
  els.selectionPopup.style.left = `${left}px`;
  els.selectionPopup.style.top = `${top}px`;
}

document.addEventListener('mouseup', (e) => {
  if (e.target.closest('#selectionPopup')) return;
  setTimeout(updateSelectionPopup, 15);
});
document.addEventListener('keyup', (e) => {
  if (e.shiftKey) setTimeout(updateSelectionPopup, 15);
});

els.popCopyBtn.onmousedown = (e) => e.preventDefault();
els.popCopyBtn.onclick = async () => {
  const text = window.getSelection()?.toString();
  if (text) {
    await navigator.clipboard.writeText(text);
    els.popCopyBtn.textContent = 'Copied!';
    els.statusLeft.textContent = 'Copied selected section to clipboard!';
    setTimeout(() => {
      els.popCopyBtn.textContent = 'Copy';
      hideSelectionPopup();
    }, 650);
  }
};

for (const btn of els.popHlGroup.querySelectorAll('.pop-color')) {
  btn.onmousedown = (e) => e.preventDefault();
  btn.onclick = () => {
    const color = btn.dataset.hl;
    if (state.resp?.kind === 'pdf' && state.pdfState) {
      state.pdfState.applyHighlightFromSelection(color);
    } else if (state.applyEditorHighlight) {
      state.applyEditorHighlight(color);
    }
  };
}

function makeBtn(label, onClick) {
  const b = document.createElement('button');
  b.className = 'btn btn-sm';
  b.textContent = label;
  b.onclick = onClick;
  return b;
}

/* ---------- WIRE CONTROLS, SHORTCUTS, DRAG-DROP & WINDOW CLOSE ---------- */
els.btnOpen.onclick = openFilePicker;
els.btnOpenHero.onclick = openFilePicker;
els.btnCloseFile.onclick = closeCurrentFile;
els.btnSave.onclick = saveCurrentFile;
els.btnEdit.onclick = async () => {
  if (!state.resp || !canEditCurrentFile(state.resp, state.parsed)) return;
  if (state.splitMode) {
    if (state.editMode) {
      syncParsedTextAfterEdit();
      state.editMode = false;
      state.activeHlColor = null;
      renderCurrent();
      return;
    }
    if (!state.splitSelectedPane) {
      els.statusLeft.textContent = 'Click either the Left or Right PDF first to select which one to edit.';
      return;
    }
    if (state.splitSelectedPane === 'right' && state.splitFilePath) {
      const prevLeftPath = state.filePath;
      const prevLeftEntry = state.archiveEntry || null;
      const rightPath = state.splitFilePath;
      state.splitSelectedPane = 'left';
      state.splitFilePath = prevLeftPath;
      state.splitArchiveEntry = prevLeftEntry;
      await openPath(rightPath);
      await renderSplitPane();
    }
    ensureEditableText();
    state.editMode = true;
    state.activeHlColor = null;
    renderCurrent();
    return;
  }
  if (!state.editMode) ensureEditableText();
  else syncParsedTextAfterEdit();
  state.editMode = !state.editMode;
  state.activeHlColor = null;
  renderCurrent();
};
async function setReaderFullscreen(enable) {
  state.readerFullscreen = Boolean(enable);
  document.body.classList.toggle('reader-fullscreen', state.readerFullscreen);
  if (els.readerHud) els.readerHud.style.display = state.readerFullscreen ? 'flex' : 'none';
  els.btnReaderMode.classList.toggle('btn-primary', state.readerFullscreen);
  updateReaderHudLabel();
  try {
    await getCurrentWindow().setFullscreen(state.readerFullscreen);
  } catch {}
  if (state.onReaderFullscreenChange) {
    // Allow Tauri fullscreen transition to finish resizing window.innerWidth before computing book fit width
    setTimeout(() => {
      state.onReaderFullscreenChange?.(state.readerFullscreen);
      updateReaderHudLabel();
    }, 80);
  }
}

els.btnReaderMode.onclick = () => {
  if (!state.resp) return;
  setReaderFullscreen(!state.readerFullscreen);
};
els.btnExitReader.onclick = () => setReaderFullscreen(false);
if (els.hudZoomIn) els.hudZoomIn.onclick = () => { state.zoomInFn?.(); updateReaderHudLabel(); };
if (els.hudZoomOut) els.hudZoomOut.onclick = () => { state.zoomOutFn?.(); updateReaderHudLabel(); };
if (els.hudZoomFit) els.hudZoomFit.onclick = () => { state.zoomResetFn?.(); updateReaderHudLabel(); };

// Allow Ctrl+Wheel zoom anywhere in fullscreen/non-PDF book readers too
window.addEventListener('wheel', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  if (!state.resp || state.resp.kind === 'pdf') return;
  e.preventDefault();
  if (e.deltaY < 0) state.zoomInFn?.();
  else state.zoomOutFn?.();
}, { passive: false });

els.btnReveal.onclick = () => { if (state.filePath) invoke('reveal_in_folder', { filePath: state.filePath }); };
els.btnBackArchive.onclick = goBackArchive;
els.btnSubBackArchive.onclick = goBackArchive;

async function switchViewMode(nextMode) {
  if (!state.resp) return;
  if (state.mode === nextMode && !state.editMode) return;
  if (state.editMode && !(await ensureSafeToLeave())) return;
  state.mode = nextMode;
  state.editMode = false;
  state.activeHlColor = null;
  hideSelectionPopup();
  // Hex and Info only depend on file metadata / range reads, never needing a full re-read from disk
  if (nextMode === 'hex' || nextMode === 'info') {
    renderCurrent();
    return;
  }
  await loadCurrent();
}

for (const btn of els.modePills.querySelectorAll('.mode-pill')) {
  btn.onclick = () => switchViewMode(btn.dataset.mode);
}

window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable;

  if (e.key === 'F11') {
    if (state.resp) {
      e.preventDefault();
      setReaderFullscreen(!state.readerFullscreen);
    }
  } else if (e.key === 'Escape' && state.readerFullscreen) {
    e.preventDefault();
    setReaderFullscreen(false);
  } else if (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r')) {
    if (state.tabs.length > 0) {
      e.preventDefault();
      refreshAllTabs();
    }
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
    e.preventDefault();
    openFilePicker();
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
    if (state.editMode && state.undoFn) {
      e.preventDefault();
      state.undoFn();
    }
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    if (state.resp) {
      e.preventDefault();
      saveCurrentFile();
    }
  } else if ((e.ctrlKey || e.metaKey) && (e.key === '+' || e.key === '=')) {
    if (state.resp && state.zoomInFn) {
      e.preventDefault();
      state.zoomInFn();
    }
  } else if ((e.ctrlKey || e.metaKey) && (e.key === '-' || e.key === '_')) {
    if (state.resp && state.zoomOutFn) {
      e.preventDefault();
      state.zoomOutFn();
    }
  } else if ((e.ctrlKey || e.metaKey) && e.key === '0') {
    if (state.resp && state.zoomResetFn) {
      e.preventDefault();
      state.zoomResetFn();
    }
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    if (els.findBox.style.display !== 'none') {
      e.preventDefault();
      els.findInput.focus();
      els.findInput.select();
    }
  } else if (!isTyping && state.activeScrollEl && document.body.contains(state.activeScrollEl)) {
    const step = e.shiftKey ? 220 : 80;
    if (e.key === 'ArrowDown') { e.preventDefault(); state.activeScrollEl.scrollBy(0, step); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); state.activeScrollEl.scrollBy(0, -step); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); state.activeScrollEl.scrollBy(step, 0); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); state.activeScrollEl.scrollBy(-step, 0); }
  }
});

// Tauri native drag & drop + window close interception for unsaved changes
listen('tauri://drag-enter', () => els.dragOverlay.classList.add('visible'));
listen('tauri://drag-leave', () => els.dragOverlay.classList.remove('visible'));
listen('tauri://drag-drop', async (event) => {
  els.dragOverlay.classList.remove('visible');
  const paths = event.payload?.paths;
  if (paths && paths.length > 0) {
    for (const p of paths) {
      if (p) await openPath(p);
    }
  }
});

let suppressSplitSyncUntil = 0;
let suppressLeftSyncUntil = 0;
let splitBodyEl = null;
let splitRenderSeq = 0;
let splitPdfState = null;

function syncLeftScrollToSplit(leftEl) {
  if (!state.splitMode || !state.splitSyncScroll || !leftEl || !splitBodyEl) return;
  if (performance.now() < suppressLeftSyncUntil) return;
  const maxL = leftEl.scrollHeight - leftEl.clientHeight;
  const maxR = splitBodyEl.scrollHeight - splitBodyEl.clientHeight;
  if (maxL <= 0 || maxR <= 0) return;
  const targetTop = (leftEl.scrollTop / maxL) * maxR;
  if (Math.abs(splitBodyEl.scrollTop - targetTop) < 0.5) return;
  suppressSplitSyncUntil = performance.now() + 90;
  splitBodyEl.scrollTop = targetTop;
}

function syncSplitScrollToLeft(rightEl) {
  if (!state.splitMode || !state.splitSyncScroll || !rightEl || !state.activeScrollEl) return;
  if (performance.now() < suppressSplitSyncUntil) return;
  const maxR = rightEl.scrollHeight - rightEl.clientHeight;
  const maxL = state.activeScrollEl.scrollHeight - state.activeScrollEl.clientHeight;
  if (maxR <= 0 || maxL <= 0) return;
  const targetTop = (rightEl.scrollTop / maxR) * maxL;
  if (Math.abs(state.activeScrollEl.scrollTop - targetTop) < 0.5) return;
  suppressLeftSyncUntil = performance.now() + 90;
  state.activeScrollEl.scrollTop = targetTop;
}

function syncSplitSourceSelect() {
  const sel = els.splitSourceSelect;
  if (!sel) return;
  sel.innerHTML = '';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = state.splitFilePath
    ? state.splitFilePath.split(/[\\/]/).pop()
    : 'Pick open file...';
  sel.appendChild(placeholder);

  for (const t of state.tabs) {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = `${t.title}${t.id === state.activeTabId ? ' (Left)' : ''}`;
    if (state.splitTabId === t.id) opt.selected = true;
    sel.appendChild(opt);
  }
}

function selectSplitPane(side) {
  if (!state.splitMode) return;
  if (state.splitSelectedPane === side) return;
  state.splitSelectedPane = side;
  els.viewerHost.classList.toggle('split-pane-selected', side === 'left');
  els.splitPane.classList.toggle('split-pane-selected', side === 'right');
  document.body.classList.toggle('split-has-selection', Boolean(side));
  const editable = state.resp && canEditCurrentFile(state.resp, state.parsed);
  els.btnEdit.style.display = editable ? 'inline-flex' : 'none';
  els.btnEdit.textContent = side === 'right' ? 'Edit Right PDF' : 'Edit Left PDF';
}

if (els.viewerHost) {
  els.viewerHost.addEventListener('mousedown', () => selectSplitPane('left'), true);
}
if (els.splitPane) {
  els.splitPane.addEventListener('mousedown', () => selectSplitPane('right'), true);
}
if (els.splitSourceSelect) {
  els.splitSourceSelect.onchange = async () => {
    const chosen = state.tabs.find(t => t.id === els.splitSourceSelect.value);
    if (!chosen) return;
    state.splitTabId = chosen.id;
    state.splitFilePath = chosen.filePath;
    state.splitArchiveEntry = chosen.archiveEntry || null;
    saveSessionToStorage();
    await renderSplitPane();
  };
}
if (els.splitBrowseBtn) els.splitBrowseBtn.onclick = openSplitFilePicker;
if (els.splitZoomOut) els.splitZoomOut.onclick = () => { if (splitPdfState) splitPdfState.setScale(state.splitScale - 0.15); };
if (els.splitZoomIn) els.splitZoomIn.onclick = () => { if (splitPdfState) splitPdfState.setScale(state.splitScale + 0.15); };
if (els.splitFitBtn) els.splitFitBtn.onclick = () => { if (splitPdfState) splitPdfState.fitWidth(); };
if (els.splitSyncBtn) {
  els.splitSyncBtn.onclick = () => {
    state.splitSyncScroll = !state.splitSyncScroll;
    els.splitSyncBtn.textContent = state.splitSyncScroll ? 'Sync: ON' : 'Sync: OFF';
    els.splitSyncBtn.classList.toggle('btn-primary', state.splitSyncScroll);
    if (state.splitSyncScroll && state.activeScrollEl) {
      suppressLeftSyncUntil = 0;
      syncLeftScrollToSplit(state.activeScrollEl);
    }
    saveSessionToStorage();
  };
}
if (els.splitCloseBtn) els.splitCloseBtn.onclick = () => toggleSplitMode(false);
if (els.splitFindPrev) els.splitFindPrev.onclick = () => state.splitSearchCtrl?.onPrev?.();
if (els.splitFindNext) els.splitFindNext.onclick = () => state.splitSearchCtrl?.onNext?.();

async function openSplitFilePicker() {
  const selected = await openDialog({
    multiple: false,
    title: 'Select Second File / PDF for Split Compare',
    filters: [{ name: 'All Files (*.*)', extensions: ['*'] }]
  });
  if (selected && typeof selected === 'string') {
    state.splitTabId = null;
    state.splitFilePath = selected;
    state.splitArchiveEntry = null;
    await renderSplitPane();
  }
}

function saveSessionToStorage() {
  try {
    const activeIdx = state.tabs.findIndex(t => t.id === state.activeTabId);
    const payload = {
      activeIndex: activeIdx >= 0 ? activeIdx : 0,
      splitMode: Boolean(state.splitMode),
      splitFilePath: state.splitFilePath || null,
      splitArchiveEntry: state.splitArchiveEntry || null,
      splitRatioPct: state.splitRatioPct || 50,
      splitSyncScroll: state.splitSyncScroll !== false,
      splitScale: state.splitScale || 1.15,
      tabs: state.tabs
        .filter(t => Boolean(t.filePath))
        .map(t => ({
          filePath: t.filePath,
          archiveParent: t.archiveParent || null,
          archiveEntry: t.archiveEntry || null,
          mode: t.mode || 'auto',
          encoding: t.encoding || 'auto'
        }))
    };
    localStorage.setItem('ufr_session_v1', JSON.stringify(payload));
  } catch {}
}

async function refreshAllTabs() {
  if (state.tabs.length === 0) return;
  els.statusLeft.textContent = 'Refreshing open files...';
  snapshotActiveTab();
  for (const t of state.tabs) {
    t.modeCache = new Map();
    t.resp = null;
    t.parsed = null;
  }
  const activeTab = getActiveTab();
  if (activeTab) {
    applyTabToState(activeTab);
    await loadCurrent();
  }
  if (state.splitMode && state.splitFilePath) {
    await renderSplitPane();
  }
  els.statusLeft.textContent = 'Refreshed all open files.';
}

async function toggleSplitMode(forceVal = null) {
  const nextVal = forceVal !== null ? Boolean(forceVal) : !state.splitMode;
  if (nextVal && state.editMode) {
    if (!(await ensureSafeToLeave())) return;
    state.editMode = false;
    state.activeHlColor = null;
  }
  state.splitMode = nextVal;
  state.splitSelectedPane = null;
  els.viewerHost.classList.remove('split-pane-selected');
  els.splitPane?.classList.remove('split-pane-selected');
  document.body.classList.remove('split-has-selection');
  document.body.classList.toggle('split-reading-mode', state.splitMode);
  if (els.btnSplit) els.btnSplit.classList.toggle('btn-primary', state.splitMode);
  if (els.splitSubControls) els.splitSubControls.style.display = state.splitMode ? 'inline-flex' : 'none';

  if (!state.splitMode) {
    state.splitSearchCtrl = null;
    if (els.splitFindGroup) els.splitFindGroup.style.display = 'none';
    if (els.splitResizer) els.splitResizer.style.display = 'none';
    if (els.splitPane) els.splitPane.style.display = 'none';
    els.viewerHost.style.flex = '1';
    splitBodyEl = null;
    if (state.resp) renderCurrent();
    saveSessionToStorage();
    return;
  }

  if (els.splitSyncBtn) {
    els.splitSyncBtn.textContent = state.splitSyncScroll ? 'Sync: ON' : 'Sync: OFF';
    els.splitSyncBtn.classList.toggle('btn-primary', state.splitSyncScroll);
  }

  if (!state.splitFilePath) {
    const otherTab = state.tabs.find(t => t.id !== state.activeTabId);
    if (otherTab) {
      state.splitTabId = otherTab.id;
      state.splitFilePath = otherTab.filePath;
      state.splitArchiveEntry = otherTab.archiveEntry || null;
    }
  }

  if (els.splitResizer) els.splitResizer.style.display = 'block';
  if (els.splitPane) els.splitPane.style.display = 'flex';
  els.viewerHost.style.flex = `0 0 ${state.splitRatioPct}%`;
  if (state.resp) renderCurrent();
  await renderSplitPane();
  saveSessionToStorage();
}

if (els.btnSplit) {
  els.btnSplit.onclick = () => toggleSplitMode();
}

if (els.splitResizer) {
  let resizing = false;
  els.splitResizer.addEventListener('mousedown', (e) => {
    if (!state.splitMode) return;
    e.preventDefault();
    resizing = true;
    els.splitResizer.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!resizing || !els.splitContainer) return;
    const rect = els.splitContainer.getBoundingClientRect();
    const pct = Math.max(25, Math.min(75, ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100));
    state.splitRatioPct = Math.round(pct * 10) / 10;
    els.viewerHost.style.flex = `0 0 ${state.splitRatioPct}%`;
  });
  window.addEventListener('mouseup', () => {
    if (!resizing) return;
    resizing = false;
    els.splitResizer.classList.remove('dragging');
  });
}

async function renderSplitPane() {
  if (!state.splitMode || !els.splitPane) return;
  const seq = ++splitRenderSeq;
  splitPdfState = null;
  state.splitSearchCtrl = null;
  if (els.splitFindGroup) els.splitFindGroup.style.display = 'none';
  if (els.splitFindCount) els.splitFindCount.textContent = '';

  els.splitPane.innerHTML = '';
  const body = document.createElement('div');
  body.className = 'split-pane-body';
  splitBodyEl = body;
  body.addEventListener('scroll', () => syncSplitScrollToLeft(body), { passive: true });

  els.splitPane.appendChild(body);
  syncSplitSourceSelect();

  if (!state.splitFilePath) {
    const empty = document.createElement('div');
    empty.className = 'split-empty';
    empty.innerHTML = '<h3>Split Compare View</h3><p>Compare two PDFs, documents, or text files side by side with synchronized scrolling.</p>';
    const list = document.createElement('div');
    list.className = 'split-pick-list';
    for (const t of state.tabs) {
      const b = makeBtn(`Compare with: ${t.title}`, async () => {
        state.splitTabId = t.id;
        state.splitFilePath = t.filePath;
        state.splitArchiveEntry = t.archiveEntry || null;
        await renderSplitPane();
      });
      b.style.justifyContent = 'center';
      list.appendChild(b);
    }
    empty.appendChild(list);
    const pick = makeBtn('Choose Second PDF / File...', openSplitFilePicker);
    pick.classList.add('btn-primary');
    empty.appendChild(pick);
    body.appendChild(empty);
    return;
  }

  body.innerHTML = '<div style="padding:24px;color:var(--text-muted);">Loading comparison file...</div>';

  try {
    const resp = await invoke('open_and_read_file', {
      req: {
        filePath: state.splitFilePath,
        mode: 'auto',
        encoding: 'auto',
        archiveEntry: state.splitArchiveEntry || null
      }
    });
    if (seq !== splitRenderSeq) return;
    body.innerHTML = '';

    if (resp.kind === 'pdf') {
      const stage = document.createElement('div');
      stage.className = 'pdf-canvas-area pan-mode';
      stage.style.padding = '12px';
      body.style.overflow = 'hidden';
      body.appendChild(stage);
      splitBodyEl = stage;
      stage.addEventListener('scroll', () => syncSplitScrollToLeft(stage), { passive: true });

      let splitDrag = null;
      stage.addEventListener('mousedown', (e) => {
        if (e.button === 0 || e.button === 1) {
          e.preventDefault();
          stage.classList.add('panning');
          splitDrag = { x: e.clientX, y: e.clientY, sl: stage.scrollLeft, st: stage.scrollTop };
        }
      });
      window.addEventListener('mousemove', (e) => {
        if (!splitDrag || !stage.isConnected) return;
        stage.scrollLeft = splitDrag.sl - (e.clientX - splitDrag.x);
        stage.scrollTop = splitDrag.st - (e.clientY - splitDrag.y);
      });
      window.addEventListener('mouseup', () => {
        if (!splitDrag) return;
        splitDrag = null;
        stage.classList.remove('panning');
      });

      let pdfDoc;
      if (!state.splitArchiveEntry && resp.meta.size > 40 * 1024 * 1024) {
        class SplitRangeTransport extends pdfjsLib.PDFDataRangeTransport {
          async requestDataRange(begin, end) {
            const buf = await invoke('read_file_bytes', {
              filePath: state.splitFilePath,
              archiveEntry: null,
              offset: begin,
              length: end - begin
            });
            this.onDataRange(begin, new Uint8Array(buf));
          }
        }
        const chunkSz = 1024 * 1024;
        const initBuf = await invoke('read_file_bytes', {
          filePath: state.splitFilePath,
          archiveEntry: null,
          offset: 0,
          length: Math.min(chunkSz, resp.meta.size)
        });
        const t = new SplitRangeTransport(resp.meta.size, new Uint8Array(initBuf));
        t.transportReady();
        pdfDoc = await pdfjsLib.getDocument({ length: resp.meta.size, range: t, rangeChunkSize: chunkSz }).promise;
      } else {
        const rawBuf = await invoke('read_file_bytes', {
          filePath: state.splitFilePath,
          archiveEntry: state.splitArchiveEntry || null,
          offset: null,
          length: null
        });
        pdfDoc = await pdfjsLib.getDocument({ data: new Uint8Array(rawBuf) }).promise;
      }
      if (seq !== splitRenderSeq) return;

      let obs = null;
      let pageRenderSeq = 0;
      let ensureSplitPageFn = null;
      const splitPdfSearcher = createPdfTextSearcher({
        pdfDoc,
        stage,
        getEnsurePageFn: () => ensureSplitPageFn,
        onCountUpdate: (lbl) => {
          if (!els.splitFindGroup || !els.splitFindCount) return;
          if (!lbl) {
            els.splitFindGroup.style.display = 'none';
            els.splitFindCount.textContent = '';
          } else {
            els.splitFindGroup.style.display = 'inline-flex';
            els.splitFindCount.textContent = lbl;
          }
        }
      });
      state.splitSearchCtrl = splitPdfSearcher.ctrl;

      const drawSplitPdf = async () => {
        const mySeq = ++pageRenderSeq;
        if (obs) { obs.disconnect(); obs = null; }
        stage.innerHTML = '';
        if (els.splitZoomLbl) els.splitZoomLbl.textContent = `${Math.round(state.splitScale * 100)}%`;

        const outputScale = Math.min(2, Math.max(window.devicePixelRatio || 1, 1.5));
        const page1 = await pdfDoc.getPage(1);
        if (mySeq !== pageRenderSeq || seq !== splitRenderSeq) return;
        const defVp = page1.getViewport({ scale: state.splitScale });
        const defW = Math.floor(defVp.width);
        const defH = Math.floor(defVp.height);

        const paintPage = async (p, pWrap, card, canvas, tl) => {
          if (mySeq !== pageRenderSeq || seq !== splitRenderSeq || card.dataset.rendered === '1') return;
          card.dataset.rendered = '1';
          const pg = p === 1 ? page1 : await pdfDoc.getPage(p);
          const vp = pg.getViewport({ scale: state.splitScale });
          const w = Math.floor(vp.width);
          const h = Math.floor(vp.height);
          pWrap.style.width = `${w}px`;
          card.style.width = `${w}px`;
          card.style.height = `${h}px`;
          canvas.width = Math.floor(vp.width * outputScale);
          canvas.height = Math.floor(vp.height * outputScale);
          canvas.style.width = `${w}px`;
          canvas.style.height = `${h}px`;
          tl.style.setProperty('--scale-factor', String(vp.scale));
          const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null;
          await pg.render({ canvasContext: canvas.getContext('2d'), transform, viewport: vp }).promise;
          if (mySeq !== pageRenderSeq) return;
          const layer = new pdfjsLib.TextLayer({ textContentSource: pg.streamTextContent(), container: tl, viewport: vp });
          await layer.render();
          if (state.findQuery) splitPdfSearcher.highlightCard(card, p, state.findQuery);
        };

        ensureSplitPageFn = async (pageNum) => {
          const pWrap = stage.querySelector(`.pdf-page-wrap[data-page-num="${pageNum}"]`);
          const card = pWrap?.querySelector('.pdf-page-card');
          if (pWrap && card && card.dataset.rendered === '0') {
            await paintPage(pageNum, pWrap, card, card.querySelector('canvas'), card.querySelector('.textLayer'));
          }
        };

        obs = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const pWrap = entry.target;
            const p = Number(pWrap.dataset.pageNum);
            const card = pWrap.querySelector('.pdf-page-card');
            if (card?.dataset.rendered === '0') {
              paintPage(p, pWrap, card, card.querySelector('canvas'), card.querySelector('.textLayer'));
            }
          }
        }, { root: stage, rootMargin: '500px 0px' });

        for (let p = 1; p <= pdfDoc.numPages; p++) {
          const pWrap = document.createElement('div');
          pWrap.className = 'pdf-page-wrap';
          pWrap.dataset.pageNum = String(p);
          pWrap.style.width = `${defW}px`;

          const pHead = document.createElement('div');
          pHead.className = 'pdf-page-header';
          pHead.innerHTML = `<span>Page ${p} of ${pdfDoc.numPages}</span>`;
          const copyBtn = makeBtn('Copy Page', async () => {
            const pg = await pdfDoc.getPage(p);
            const tc = await pg.getTextContent();
            await navigator.clipboard.writeText(extractPageParagraphs(tc).join('\n\n'));
            copyBtn.textContent = 'Copied!';
            setTimeout(() => { copyBtn.textContent = 'Copy Page'; }, 1000);
          });
          pHead.appendChild(copyBtn);

          const card = document.createElement('div');
          card.className = 'pdf-page-card';
          card.dataset.rendered = '0';
          card.style.width = `${defW}px`;
          card.style.height = `${defH}px`;

          const canvas = document.createElement('canvas');
          const tl = document.createElement('div');
          tl.className = 'textLayer';
          card.appendChild(canvas);
          card.appendChild(tl);
          pWrap.appendChild(pHead);
          pWrap.appendChild(card);
          stage.appendChild(pWrap);
          obs.observe(pWrap);
        }
      };

      splitPdfState = {
        setScale: (next) => {
          state.splitScale = Math.max(0.4, Math.min(3.5, Math.round(next * 100) / 100));
          drawSplitPdf();
        },
        fitWidth: async () => {
          const pg1 = await pdfDoc.getPage(1);
          const baseW = pg1.getViewport({ scale: 1 }).width || 612;
          const avail = Math.max(260, (stage.clientWidth || els.splitPane.clientWidth || Math.floor(window.innerWidth * 0.48)) - 28);
          state.splitScale = Math.max(0.5, Math.min(3.0, Math.round((avail / baseW) * 100) / 100));
          drawSplitPdf();
        }
      };
      await splitPdfState.fitWidth();
      if (state.findQuery) splitPdfSearcher.ctrl.onQuery(state.findQuery);
      if (state.splitSyncScroll && state.activeScrollEl) {
        requestAnimationFrame(() => syncLeftScrollToSplit(state.activeScrollEl));
      }
      return;
    }

    if (resp.kind === 'zip_or_office') {
      const rawBuf = await invoke('read_file_bytes', {
        filePath: state.splitFilePath,
        archiveEntry: state.splitArchiveEntry || null,
        offset: null,
        length: null
      });
      if (seq !== splitRenderSeq) return;
      const parsed = await parseInWorker('zip_or_office', { bytes: new Uint8Array(rawBuf), resp });
      const wrap = document.createElement('div');
      wrap.className = 'paper-wrap';
      const paper = document.createElement('div');
      paper.className = 'paper';
      if (parsed.html) paper.innerHTML = sanitizeHtml(parsed.html);
      else if (parsed.slides) paper.innerHTML = parsed.slides.map(s => `<h3>Slide ${s.number}</h3><p>${escapeHtml(s.paragraphs.join('\n'))}</p>`).join('');
      else if (parsed.chapters) paper.innerHTML = parsed.chapters.map(c => sanitizeHtml(c.html)).join('<hr>');
      else paper.textContent = parsed.plainText || JSON.stringify(parsed, null, 2);
      wrap.appendChild(paper);
      body.style.overflow = 'hidden';
      body.appendChild(wrap);
      splitBodyEl = wrap;
      wrap.addEventListener('scroll', () => syncSplitScrollToLeft(wrap), { passive: true });
      if (state.splitSyncScroll && state.activeScrollEl) {
        requestAnimationFrame(() => syncLeftScrollToSplit(state.activeScrollEl));
      }
      return;
    }

    if (resp.kind === 'image') {
      const rawBuf = await invoke('read_file_bytes', {
        filePath: state.splitFilePath,
        archiveEntry: state.splitArchiveEntry || null,
        offset: null,
        length: null
      });
      if (seq !== splitRenderSeq) return;
      const url = URL.createObjectURL(new Blob([new Uint8Array(rawBuf)], { type: resp.meta.mime || 'image/png' }));
      const img = document.createElement('img');
      img.src = url;
      img.style.cssText = 'max-width:100%;height:auto;margin:auto;padding:16px;';
      body.appendChild(img);
      return;
    }

    const pre = document.createElement('pre');
    pre.style.cssText = 'margin:0;padding:16px;font-family:var(--mono);font-size:12.5px;line-height:1.55;white-space:pre-wrap;user-select:text;';
    pre.textContent = resp.kind === 'rtf'
      ? stripRtf(resp.text || '')
      : (resp.text || (resp.strings ? resp.strings.map(s => s.text).join('\n') : 'Preview unavailable in split view.'));
    body.appendChild(pre);
  } catch (err) {
    body.innerHTML = `<div class="reader-scroll"><div class="info-card"><h3>Unable to load comparison file</h3><p>${escapeHtml(err?.message || String(err))}</p></div></div>`;
  }
}

window.addEventListener('scroll', () => {
  if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
});

els.viewerHost.addEventListener('scroll', (e) => {
  const t = e.target;
  if (!t || t === els.viewerHost) return;
  if (state.activeScrollEl && t !== state.activeScrollEl) return;
  if (t.scrollHeight > t.clientHeight + 2) {
    syncLeftScrollToSplit(t);
  }
}, true);

const appWin = getCurrentWindow();
appWin.onCloseRequested(async (event) => {
  snapshotActiveTab();
  const dirtyTabs = state.tabs.filter(t => t.isDirty);
  if (dirtyTabs.length > 0 || state.isDirty) {
    event.preventDefault();
    for (const t of [...dirtyTabs]) {
      await switchToTab(t.id);
      const ok = await ensureSafeToLeave();
      if (!ok) return;
    }
    if (state.isDirty && !(await ensureSafeToLeave())) return;
    await appWin.destroy();
  }
});

/* ---------- APP THEMES (LIGHT / DARK / SYSTEM) & UNIVERSAL SEARCH BAR ---------- */
const themeMedia = window.matchMedia('(prefers-color-scheme: dark)');

function applyTheme(choice) {
  const valid = choice === 'light' || choice === 'dark' || choice === 'system' ? choice : 'system';
  localStorage.setItem('ufr_theme', valid);
  const resolved = valid === 'system' ? (themeMedia.matches ? 'dark' : 'light') : valid;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themeChoice = valid;
  if (els.themeFoldLabel) {
    const cap = valid.charAt(0).toUpperCase() + valid.slice(1);
    els.themeFoldLabel.textContent = `Theme: ${cap}`;
  }
  if (els.themeMenu) {
    for (const opt of els.themeMenu.querySelectorAll('.theme-opt')) {
      opt.classList.toggle('active', opt.dataset.themeChoice === valid);
    }
  }
}

if (els.themeFoldBtn && els.themeFold) {
  els.themeFoldBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    els.themeFold.classList.toggle('open');
  });
  els.themeMenu?.addEventListener('click', (e) => {
    const btn = e.target.closest('.theme-opt');
    if (!btn) return;
    applyTheme(btn.dataset.themeChoice);
    els.themeFold.classList.remove('open');
  });
  document.addEventListener('click', (e) => {
    if (els.themeFold.classList.contains('open') && !els.themeFold.contains(e.target)) {
      els.themeFold.classList.remove('open');
    }
  });
}
themeMedia.addEventListener('change', () => {
  if ((localStorage.getItem('ufr_theme') || 'system') === 'system') {
    applyTheme('system');
  }
});
applyTheme(localStorage.getItem('ufr_theme') || 'system');

els.findInput.addEventListener('input', () => {
  state.findQuery = els.findInput.value;
  if (state.searchCtrl?.onQuery) state.searchCtrl.onQuery(state.findQuery);
  if (state.splitMode && state.splitSearchCtrl?.onQuery) state.splitSearchCtrl.onQuery(state.findQuery);
});
els.findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (e.shiftKey) state.searchCtrl?.onPrev?.();
    else state.searchCtrl?.onNext?.();
  }
});
els.findNext.onclick = () => state.searchCtrl?.onNext?.();
els.findPrev.onclick = () => state.searchCtrl?.onPrev?.();
els.findClear.onclick = () => {
  els.findInput.value = '';
  state.findQuery = '';
  els.findCount.textContent = '';
  state.searchCtrl?.onQuery?.('');
  if (state.splitMode && state.splitSearchCtrl?.onQuery) state.splitSearchCtrl.onQuery('');
};

window.addEventListener('beforeunload', saveSessionToStorage);

renderRecents();

(async function restoreSessionOnStartup() {
  try {
    const raw = localStorage.getItem('ufr_session_v1');
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved && Array.isArray(saved.tabs) && saved.tabs.length > 0) {
        state.splitRatioPct = saved.splitRatioPct || 50;
        state.splitSyncScroll = saved.splitSyncScroll !== false;
        state.splitScale = saved.splitScale || 1.15;

        for (const item of saved.tabs) {
          if (!item?.filePath) continue;
          const id = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          state.tabs.push({
            id,
            title: item.filePath.split(/[\\/]/).pop() || 'File',
            filePath: item.filePath,
            archiveParent: item.archiveParent || null,
            archiveEntry: item.archiveEntry || null,
            archiveStack: [],
            modeCache: new Map(),
            mode: item.mode || 'auto',
            encoding: item.encoding || 'auto',
            resp: null,
            parsed: null,
            docxRawBytes: null,
            editMode: false,
            isDirty: false,
            activeHlColor: null,
            editableText: null,
            textHighlights: [],
            docTextAnnotations: [],
            docPencilAnnotations: [],
            findQuery: '',
            hexOffset: 0,
            wordWrap: state.wordWrap,
            paperLight: state.paperLight,
            pdfDraft: null,
            scrollTop: 0,
            scrollLeft: 0
          });
        }

        if (state.tabs.length > 0) {
          const idx = Math.max(0, Math.min(state.tabs.length - 1, Number(saved.activeIndex) || 0));
          applyTabToState(state.tabs[idx]);
          renderTabBar();
          await loadCurrent();
          if (saved.splitMode) {
            state.splitFilePath = saved.splitFilePath || null;
            state.splitArchiveEntry = saved.splitArchiveEntry || null;
            await toggleSplitMode(true);
          }
        }
      }
    }
  } catch {}

  try {
    const p = await invoke('get_initial_file');
    if (p) await openPath(p);
  } catch {}
})();
