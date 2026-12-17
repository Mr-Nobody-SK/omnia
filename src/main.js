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
  updateDocxWithEdits,
  exportTableToCsv,
  exportTableToXlsxBytes
} from './parsers.js';
import {
  detectStructuredFormat,
  parseStructuredData,
  formatStructuredPath
} from './structured-data.js';
import { computeLineDiff } from './diff-utils.js';
import { decryptOoxmlStreams } from './ooxml-decrypt.js';
import { parseEmailOrMbox, sanitizeEmailHtml } from './email-parser.js';
import { runLocalOcr } from './ocr-helper.js';
import { renderFontViewer, renderModel3dViewer } from './font-3d-viewer.js';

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
  errorMessage: null,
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
  wordWrap: true,
  paperLight: false,
  rawBytes: null,
  activeScrollEl: null,
  undoFn: null,
  redoFn: null,
  imageExportFn: null,
  readerFullscreen: false,
  readerTextZoom: 1.0,
  zoomInFn: null,
  zoomOutFn: null,
  zoomResetFn: null,
  getZoomLabelFn: null,
  onReaderFullscreenChange: null,
  keyNavFn: null,
  searchCtrl: null,
  splitDiffMode: false,
  readingState: null,
  saveProgressFn: null,
  jumpPositionFn: null,
  logTailTimer: null,
  eraserRadiusPx: 14,
  trustedHtmlFiles: new Set(),
  blockedHtmlFiles: new Set()
};

const els = {
  btnOpenHero: document.getElementById('btnOpenHero'),
  btnEdit: document.getElementById('btnEdit'),
  btnSave: document.getElementById('btnSave'),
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
  settingsFold: document.getElementById('settingsFold'),
  btnSettings: document.getElementById('btnSettings'),
  settingsMenu: document.getElementById('settingsMenu'),
  setClearRecentBtn: document.getElementById('setClearRecentBtn'),
  activityRail: document.getElementById('activityRail'),
  railFolderBtn: document.getElementById('railFolderBtn'),
  railSearchBtn: document.getElementById('railSearchBtn'),
  railBookmarksBtn: document.getElementById('railBookmarksBtn'),
  activityDrawer: document.getElementById('activityDrawer'),
  drawerTitle: document.getElementById('drawerTitle'),
  drawerCloseBtn: document.getElementById('drawerCloseBtn'),
  drawerPaneFolder: document.getElementById('drawerPaneFolder'),
  drawerPaneSearch: document.getElementById('drawerPaneSearch'),
  drawerPaneBookmarks: document.getElementById('drawerPaneBookmarks'),
  fdPickBtn: document.getElementById('fdPickBtn'),
  fdPathRow: document.getElementById('fdPathRow'),
  fdUpBtn: document.getElementById('fdUpBtn'),
  fdList: document.getElementById('fdList'),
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
  splitDiffBtn: document.getElementById('splitDiffBtn'),
  splitSyncBtn: document.getElementById('splitSyncBtn'),
  splitCloseBtn: document.getElementById('splitCloseBtn'),
  recentBox: document.getElementById('recentBox'),
  recentList: document.getElementById('recentList'),
  btnClearRecent: document.getElementById('btnClearRecent'),
  statusLeft: document.getElementById('statusLeft'),
  dragOverlay: document.getElementById('dragOverlay'),
  selectionPopup: document.getElementById('selectionPopup'),
  popCopyBtn: document.getElementById('popCopyBtn'),
  popHlGroup: document.getElementById('popHlGroup'),
  unsavedModal: document.getElementById('unsavedModal'),
  unsavedMsg: document.getElementById('unsavedMsg'),
  modalKeep: document.getElementById('modalKeep'),
  modalDiscard: document.getElementById('modalDiscard'),
  modalCancel: document.getElementById('modalCancel'),
  bmLabelInput: document.getElementById('bmLabelInput'),
  bmAddBtn: document.getElementById('bmAddBtn'),
  bmList: document.getElementById('bmList'),
  fsPickBtn: document.getElementById('fsPickBtn'),
  fsFolderPath: document.getElementById('fsFolderPath'),
  fsQueryInput: document.getElementById('fsQueryInput'),
  fsCaseChk: document.getElementById('fsCaseChk'),
  fsRunBtn: document.getElementById('fsRunBtn'),
  fsStatus: document.getElementById('fsStatus'),
  fsResults: document.getElementById('fsResults'),
  saveChoiceModal: document.getElementById('saveChoiceModal'),
  saveChoiceCloseBtn: document.getElementById('saveChoiceCloseBtn'),
  saveChoiceMsg: document.getElementById('saveChoiceMsg'),
  saveChoiceLocalBtn: document.getElementById('saveChoiceLocalBtn'),
  saveChoiceCopyBtn: document.getElementById('saveChoiceCopyBtn'),
  saveChoiceOverwriteBtn: document.getElementById('saveChoiceOverwriteBtn'),
  passwordModal: document.getElementById('passwordModal'),
  pwModalTitle: document.getElementById('pwModalTitle'),
  pwModalMsg: document.getElementById('pwModalMsg'),
  pwModalError: document.getElementById('pwModalError'),
  pwModalInput: document.getElementById('pwModalInput'),
  pwModalUnlock: document.getElementById('pwModalUnlock'),
  pwModalCancel: document.getElementById('pwModalCancel'),
  confirmModal: document.getElementById('confirmModal'),
  confirmTitle: document.getElementById('confirmTitle'),
  confirmMsg: document.getElementById('confirmMsg'),
  confirmYesBtn: document.getElementById('confirmYesBtn'),
  confirmCancelBtn: document.getElementById('confirmCancelBtn'),
  btnOpenFolderHero: document.getElementById('btnOpenFolderHero'),
  btnCmdPaletteHero: document.getElementById('btnCmdPaletteHero'),
  cmdPaletteModal: document.getElementById('cmdPaletteModal'),
  cmdPaletteInput: document.getElementById('cmdPaletteInput'),
  cmdPaletteList: document.getElementById('cmdPaletteList')
};

function createDismissibleBanner(message) {
  const bar = document.createElement('div');
  bar.className = 'recovery-banner';
  const txt = document.createElement('span');
  txt.className = 'recovery-banner-text';
  txt.textContent = message;
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'recovery-banner-close';
  dismiss.title = 'Dismiss notice';
  dismiss.textContent = 'Dismiss ×';
  dismiss.onclick = () => bar.remove();
  bar.appendChild(txt);
  bar.appendChild(dismiss);
  return bar;
}

function promptPasswordModal(title, message, errText = '') {
  return new Promise((resolve) => {
    if (!els.passwordModal) return resolve(null);
    els.pwModalTitle.textContent = title || 'Encrypted File';
    els.pwModalMsg.textContent = message || 'Enter password to decrypt in memory (never saved to disk).';
    if (errText) {
      els.pwModalError.textContent = errText;
      els.pwModalError.style.display = 'block';
    } else {
      els.pwModalError.style.display = 'none';
    }
    els.pwModalInput.value = '';
    els.passwordModal.style.display = 'flex';
    setTimeout(() => els.pwModalInput.focus(), 30);

    const finish = (val) => {
      els.passwordModal.style.display = 'none';
      els.pwModalUnlock.onclick = null;
      els.pwModalCancel.onclick = null;
      els.pwModalInput.onkeydown = null;
      resolve(val);
    };
    els.pwModalUnlock.onclick = () => finish(els.pwModalInput.value);
    els.pwModalCancel.onclick = () => finish(null);
    els.pwModalInput.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(els.pwModalInput.value); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(null); }
    };
  });
}

function confirmActionModal({ title, message, yesLabel = 'Confirm', cancelLabel = 'Cancel', yesDanger = false, alertOnly = false } = {}) {
  return new Promise((resolve) => {
    if (!els.confirmModal) return resolve(false);
    els.confirmTitle.textContent = title || 'Confirm Action';
    els.confirmMsg.textContent = message || '';
    els.confirmMsg.style.whiteSpace = 'pre-wrap';
    els.confirmMsg.style.wordBreak = 'break-word';
    els.confirmYesBtn.textContent = yesLabel;
    els.confirmYesBtn.className = yesDanger ? 'btn btn-danger' : 'btn btn-primary';
    els.confirmYesBtn.style.display = alertOnly ? 'none' : 'inline-flex';
    els.confirmCancelBtn.textContent = cancelLabel;
    els.confirmModal.style.display = 'flex';
    els.confirmModal.style.alignItems = 'center';
    els.confirmModal.style.justifyContent = 'center';
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    };
    const finish = (val) => {
      els.confirmModal.style.display = 'none';
      els.confirmYesBtn.onclick = null;
      els.confirmCancelBtn.onclick = null;
      window.removeEventListener('keydown', onKey);
      resolve(val);
    };
    els.confirmYesBtn.onclick = () => finish(true);
    els.confirmCancelBtn.onclick = () => finish(false);
    window.addEventListener('keydown', onKey);
  });
}

function confirmOverwriteModal(title, message) {
  return confirmActionModal({
    title: title || 'Overwrite Original File?',
    message: message || 'This will permanently modify the original file on disk.',
    yesLabel: 'Yes, Overwrite Original',
    cancelLabel: 'Cancel',
    yesDanger: true
  });
}

function installSafeDocumentLinkGuard(hostEl) {
  if (!hostEl) return;
  hostEl.addEventListener('click', async (e) => {
    const anchor = e.target?.closest?.('.paper a[href]');
    if (!anchor) return;
    e.preventDefault();
    e.stopPropagation();

    const rawHref = (anchor.getAttribute('href') || '').trim();
    if (!rawHref) return;
    if (rawHref.startsWith('#')) {
      const targetId = rawHref.slice(1);
      const targetEl = targetId
        ? (hostEl.querySelector(`[id="${CSS.escape(targetId)}"]`) || hostEl.querySelector(`[name="${CSS.escape(targetId)}"]`))
        : null;
      if (targetEl) scrollChildIntoViewSafe(targetEl, 'start');
      return;
    }

    const collapsed = rawHref.replace(/[\x00-\x20]+/g, '');
    if (/^(javascript|vbscript|data|file):/i.test(collapsed)) {
      const scheme = collapsed.split(':')[0].toLowerCase();
      els.statusLeft.textContent = `Security Warning: Blocked ${scheme}: link (${rawHref.slice(0, 120)}).`;
      await confirmActionModal({
        title: 'Blocked Unsafe Link',
        message: `Omnia blocked a potentially dangerous "${scheme}:" URI to protect your device:\n\n${rawHref}`,
        cancelLabel: 'Dismiss',
        alertOnly: true
      });
      return;
    }

    if (/^https?:\/\//i.test(rawHref)) {
      const ok = await confirmActionModal({
        title: 'Open External Link?',
        message: `You clicked an external link inside this document. Verify the full destination URL before opening it in your browser:\n\n${rawHref}`,
        yesLabel: 'Open Link in Browser',
        cancelLabel: 'Cancel',
        yesDanger: false
      });
      if (!ok) return;
      try {
        await invoke('open_external_url', { url: rawHref });
        els.statusLeft.textContent = `Opened external link in browser.`;
      } catch (err) {
        els.statusLeft.textContent = `Blocked or failed to open URL: ${err}`;
      }
      return;
    }

    els.statusLeft.textContent = `Blocked unsupported link URI: ${rawHref.slice(0, 120)}`;
    await confirmActionModal({
      title: 'Blocked Unsupported Link',
      message: `Omnia only allows confirmed http:// or https:// links:\n\n${rawHref}`,
      cancelLabel: 'Dismiss',
      alertOnly: true
    });
  });
}

installSafeDocumentLinkGuard(els.viewerHost);
installSafeDocumentLinkGuard(els.splitPane);

async function openVirtualAttachmentTab(fileName, bytesUint8) {
  const b64 = uint8ArrayToBase64(bytesUint8);
  const resp = await invoke('read_inline_bytes', {
    fileName,
    base64Data: b64,
    mode: 'auto',
    encoding: 'auto'
  });
  let parsed = { viewer: resp.kind, ...resp };
  if (resp.kind === 'zip_or_office') {
    parsed = await parseInWorker('zip_or_office', { bytes: bytesUint8, resp });
  } else if (resp.kind === 'spreadsheet') {
    parsed = await parseInWorker('spreadsheet', { bytes: bytesUint8, formatLabel: resp.formatLabel });
  } else if (['image', 'sqlite', 'video', 'audio', 'font', 'model3d', 'pdf'].includes(resp.kind)) {
    resp.rawBytes = bytesUint8;
    parsed = { viewer: resp.kind, ...resp };
  } else if (resp.kind === 'svg') {
    resp.rawBytes = bytesUint8;
    if (typeof resp.text !== 'string') resp.text = new TextDecoder('utf-8', { fatal: false }).decode(bytesUint8);
    parsed = { viewer: 'svg', ...resp };
  } else if (resp.kind === 'email') {
    const messages = parseEmailOrMbox(resp.text || '', resp.meta.extension);
    parsed = { viewer: 'email', formatLabel: resp.formatLabel, messages };
  } else if (resp.kind === 'csv') {
    parsed = await parseInWorker('csv', { text: resp.text || '', isTsv: resp.meta.extension === '.tsv' });
  } else if (resp.kind === 'rtf') {
    parsed = { viewer: 'document-text', formatLabel: resp.formatLabel, text: stripRtf(resp.text || ''), rawText: resp.text || '' };
  }

  snapshotActiveTab();
  const id = `tab_${++tabCounter}`;
  const newTab = {
    id,
    title: `${fileName} (Attachment)`,
    filePath: null,
    archiveParent: null,
    archiveEntry: null,
    archiveStack: [],
    modeCache: new Map(),
    mode: 'auto',
    encoding: 'auto',
    resp,
    parsed,
    errorMessage: null,
    rawBytes: bytesUint8,
    docxRawBytes: parsed?.isDocx ? bytesUint8 : null,
    editMode: false,
    isDirty: false,
    activeHlColor: null,
    editableText: typeof resp.text === 'string' ? resp.text : null,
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
  renderCurrent();
}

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
    const canSave = state.resp && canEditCurrentFile(state.resp, state.parsed);
    els.btnSave.style.display = (dirty || state.editMode || (canSave && (state.parsed?.viewer === 'pdf' || state.parsed?.viewer === 'image'))) ? 'inline-flex' : 'none';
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
    const base = p.split(/[\\/]/).pop() || p;
    const dotIdx = base.lastIndexOf('.');
    const extBadge = dotIdx > 0 && dotIdx < base.length - 1
      ? base.slice(dotIdx + 1).slice(0, 8).toUpperCase()
      : 'FILE';
    item.innerHTML = `<div style="min-width:0;"><div><strong>${escapeHtml(base)}</strong></div><div class="recent-path">${escapeHtml(p)}</div></div><div class="recent-meta-right"><span class="recent-type-badge">${escapeHtml(extBadge)}</span><span class="format-chip">Open</span></div>`;
    item.onclick = () => openPath(p);
    els.recentList.appendChild(item);
  }
}

if (els.btnClearRecent) {
  els.btnClearRecent.onclick = async () => {
    localStorage.removeItem('ufr_rust_recents');
    renderRecents();
    try {
      await invoke('clear_authorized_paths');
      els.statusLeft.textContent = 'Cleared recent files and stored path permissions.';
    } catch {
      els.statusLeft.textContent = 'Cleared recent files list.';
    }
  };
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
  tab.errorMessage = state.errorMessage;
  tab.rawBytes = state.rawBytes;
  tab.docxRawBytes = tab.docxRawBytes || state.docxRawBytes;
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
  if (state.resp?.meta?.name) {
    tab.title = state.archiveEntry ? `${state.resp.meta.name} (ZIP)` : state.resp.meta.name;
  }
  if (state.activeScrollEl && document.body.contains(state.activeScrollEl)) {
    tab.scrollTop = state.activeScrollEl.scrollTop;
    tab.scrollLeft = state.activeScrollEl.scrollLeft;
  }
}

function applyTabToState(tab) {
  if (state.activeTabId !== tab.id) {
    window.dispatchEvent(new CustomEvent('omnia:tab-switched'));
  }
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
  state.errorMessage = tab.errorMessage || null;
  state.rawBytes = tab.rawBytes || null;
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

let draggedTabId = null;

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
    el.setAttribute('draggable', 'true');
    el.draggable = true;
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
    closeBtn.draggable = false;
    closeBtn.title = 'Close tab';
    closeBtn.textContent = '×';
    closeBtn.onmousedown = (e) => e.stopPropagation();
    closeBtn.ondragstart = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    };
    el.appendChild(closeBtn);

    el.ondragstart = (e) => {
      if (e.target && e.target.closest?.('.tab-close')) {
        e.preventDefault();
        return;
      }
      draggedTabId = tab.id;
      el.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(tab.id));
      }
    };

    el.ondragover = (e) => {
      if (!draggedTabId || draggedTabId === tab.id) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      const rect = el.getBoundingClientRect();
      const after = e.clientX > rect.left + rect.width / 2;
      for (const node of els.tabBar.querySelectorAll('.file-tab')) {
        if (node !== el) node.classList.remove('drop-before', 'drop-after');
      }
      el.classList.toggle('drop-before', !after);
      el.classList.toggle('drop-after', after);
    };

    el.ondragleave = (e) => {
      if (!e.relatedTarget || !el.contains(e.relatedTarget)) {
        el.classList.remove('drop-before', 'drop-after');
      }
    };

    el.ondrop = (e) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const after = e.clientX > rect.left + rect.width / 2;
      for (const node of els.tabBar.querySelectorAll('.file-tab')) {
        node.classList.remove('drop-before', 'drop-after');
      }
      const srcId = draggedTabId;
      draggedTabId = null;
      if (!srcId || srcId === tab.id) return;
      const fromIdx = state.tabs.findIndex((t) => t.id === srcId);
      if (fromIdx < 0) return;
      const [moved] = state.tabs.splice(fromIdx, 1);
      let toIdx = state.tabs.findIndex((t) => t.id === tab.id);
      if (toIdx < 0) {
        state.tabs.push(moved);
      } else {
        if (after) toIdx += 1;
        state.tabs.splice(toIdx, 0, moved);
      }
      renderTabBar();
      if (state.splitMode) syncSplitSourceSelect();
    };

    el.ondragend = () => {
      draggedTabId = null;
      el.classList.remove('dragging');
      for (const node of els.tabBar.querySelectorAll('.file-tab')) {
        node.classList.remove('drop-before', 'drop-after');
      }
    };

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
  state.errorMessage = null;
  state.docxRawBytes = null;
  state.editableText = null;
  state.docTextAnnotations = [];
  state.docPencilAnnotations = [];
  state.editMode = false;
  state.pdfState = null;
  state.activeHlColor = null;
  state.isDirty = false;
  state.splitMode = false;
  document.body.classList.remove('split-reading-mode', 'is-editing-mode');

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
  if (els.btnSubBackArchive) els.btnSubBackArchive.style.display = 'none';
  if (state.logTailTimer) {
    clearInterval(state.logTailTimer);
    state.logTailTimer = null;
  }
  if (els.btnReveal) els.btnReveal.style.display = 'none';
  if (els.btnSplit) els.btnSplit.style.display = 'none';
  els.btnReaderMode.style.display = 'none';
  els.formatPill.style.display = 'none';
  els.fileName.textContent = 'No file opened';
  els.statusLeft.textContent = 'Ready — drop any file or press Ctrl+O';
  if (typeof renderBookmarksDrawerList === 'function' && els.activityDrawer?.style.display === 'flex') {
    renderBookmarksDrawerList();
  }
  if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
  hideSelectionPopup();
  renderTabBar();
}

async function switchToTab(tabId) {
  if (tabId === state.activeTabId) return;
  const target = state.tabs.find(t => t.id === tabId);
  if (!target) return;
  if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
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
    els.viewerHost.innerHTML = '';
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
    errorMessage: null,
    rawBytes: null,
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
  state.errorMessage = null;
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
    state.errorMessage = null;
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
  if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
  hideSelectionPopup();
  const loadTabId = state.activeTabId;
  const reqPath = state.archiveParent || state.filePath;
  const reqEntry = state.archiveEntry || null;
  const cacheKey = `${reqPath}::${reqEntry || ''}::${state.mode}::${state.encoding}`;

  if (state.modeCache.has(cacheKey)) {
    const cached = state.modeCache.get(cacheKey);
    if (cached.resp) cached.resp.rawBytes = cached.resp.rawBytes || cached.rawBytes || null;
    state.resp = cached.resp;
    state.parsed = cached.parsed;
    state.errorMessage = null;
    state.rawBytes = cached.rawBytes || null;
    state.docxRawBytes = cached.docxRawBytes;
    state.editableText = cached.editableText;
    state.textHighlights = cached.textHighlights;
    state.docTextAnnotations = cached.docTextAnnotations || [];
    state.docPencilAnnotations = cached.docPencilAnnotations || [];
    state.pdfState = null;
    renderCurrent();
    return;
  }

  state.errorMessage = null;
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
    if (state.activeTabId !== loadTabId) {
      const targetTab = state.tabs.find(t => t.id === loadTabId);
      if (targetTab) {
        targetTab.resp = resp;
        targetTab.parsed = { viewer: resp.kind, ...resp };
        targetTab.errorMessage = null;
      }
      return;
    }
    state.resp = resp;
    state.pdfState = null;
    state.rawBytes = resp?.rawBytes || null;
    state.docxRawBytes = null;

    let parsed = null;
    if (resp.kind === 'zip_or_office') {
      const rawBuf = await invoke('read_file_bytes', { filePath: reqPath, archiveEntry: reqEntry, offset: null, length: null });
      const u8 = new Uint8Array(rawBuf);
      state.rawBytes = u8;
      resp.rawBytes = u8;
      try {
        parsed = await parseInWorker('zip_or_office', { bytes: u8, resp });
        if (parsed?.isDocx) state.docxRawBytes = u8;
      } catch (zipErr) {
        if (resp.meta?.encrypted) {
          parsed = { viewer: 'archive', formatLabel: resp.formatLabel || 'Encrypted ZIP Archive', entries: resp.entries || [] };
        } else {
          throw zipErr;
        }
      }
    } else if (resp.kind === 'spreadsheet') {
      const rawBuf = await invoke('read_file_bytes', { filePath: reqPath, archiveEntry: reqEntry, offset: null, length: null });
      const u8 = new Uint8Array(rawBuf);
      state.rawBytes = u8;
      parsed = await parseInWorker('spreadsheet', { bytes: u8, formatLabel: resp.formatLabel });
    } else if (resp.kind === 'sqlite' || resp.kind === 'image' || resp.kind === 'video' || resp.kind === 'audio' || resp.kind === 'font' || resp.kind === 'model3d') {
      const rawBuf = await invoke('read_file_bytes', { filePath: reqPath, archiveEntry: reqEntry, offset: null, length: null });
      const u8 = new Uint8Array(rawBuf);
      resp.rawBytes = u8;
      state.rawBytes = u8;
      parsed = { viewer: resp.kind, ...resp };
    } else if (resp.kind === 'msg') {
      const msgData = await invoke('parse_msg_email', { filePath: reqPath });
      parsed = { viewer: 'msg', formatLabel: resp.formatLabel, msgData };
    } else if (resp.kind === 'email') {
      const messages = parseEmailOrMbox(resp.text || '', resp.meta.extension);
      parsed = { viewer: 'email', formatLabel: resp.formatLabel, messages };
    } else if (resp.kind === 'svg') {
      const rawBuf = await invoke('read_file_bytes', { filePath: reqPath, archiveEntry: reqEntry, offset: null, length: null });
      const u8 = new Uint8Array(rawBuf);
      resp.rawBytes = u8;
      state.rawBytes = u8;
      if (typeof resp.text !== 'string') resp.text = new TextDecoder('utf-8', { fatal: false }).decode(resp.rawBytes);
      parsed = { viewer: 'svg', ...resp };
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
        if (typeof annRes?.editedText === 'string' && annRes.editedText.length > 0 && resp.kind !== 'email' && resp.kind !== 'msg') {
          state.editableText = annRes.editedText;
          if (parsed?.viewer === 'document-text' && !parsed.isDocx) parsed.text = annRes.editedText;
        }
      } catch {
        state.docTextAnnotations = [];
        state.docPencilAnnotations = [];
      }
    } else {
      state.textHighlights = [];
      state.docTextAnnotations = [];
      state.docPencilAnnotations = [];
    }

    if (!state.archiveEntry && resp?.meta?.path) {
      try {
        state.readingState = await invoke('load_reading_state', { filePath: resp.meta.path });
      } catch {
        state.readingState = { progress: null, bookmarks: [] };
      }
    } else {
      state.readingState = null;
    }

    state.modeCache.set(cacheKey, {
      resp: state.resp,
      parsed: state.parsed,
      rawBytes: state.rawBytes,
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
    if (state.activeTabId !== loadTabId) {
      const bgTab = state.tabs.find(t => t.id === loadTabId);
      if (bgTab) {
        bgTab.resp = resp;
        bgTab.parsed = parsed;
        bgTab.errorMessage = null;
        bgTab.modeCache?.set(cacheKey, {
          resp,
          parsed,
          rawBytes: state.rawBytes,
          docxRawBytes: state.docxRawBytes,
          editableText: state.editableText,
          textHighlights: state.textHighlights,
          docTextAnnotations: state.docTextAnnotations,
          docPencilAnnotations: state.docPencilAnnotations
        });
      }
      return;
    }
    renderTabBar();
    renderCurrent();
  } catch (err) {
    const msg = err?.message ? err.message : String(err);
    const entryBase = reqEntry ? reqEntry.split(/[\\/]/).pop() : (reqPath?.split(/[\\/]/).pop() || 'File');
    const errResp = {
      meta: {
        name: entryBase || 'File',
        path: reqPath || '',
        extension: '',
        size: 0
      },
      kind: 'error',
      formatLabel: 'Read Error'
    };
    const errParsed = {
      viewer: 'error',
      formatLabel: 'Read Error',
      errorMessage: msg
    };

    if (state.activeTabId !== loadTabId) {
      const bgTab = state.tabs.find(t => t.id === loadTabId);
      if (bgTab) {
        bgTab.resp = errResp;
        bgTab.parsed = errParsed;
        bgTab.errorMessage = msg;
        bgTab.rawBytes = null;
        bgTab.docxRawBytes = null;
        bgTab.editableText = null;
        bgTab.editMode = false;
        bgTab.activeHlColor = null;
        if (entryBase) bgTab.title = reqEntry ? `${entryBase} (ZIP)` : entryBase;
      }
      renderTabBar();
      return;
    }

    state.errorMessage = msg;
    state.resp = errResp;
    state.parsed = errParsed;
    state.rawBytes = null;
    state.docxRawBytes = null;
    state.editableText = null;
    state.pdfState = null;
    state.editMode = false;
    state.activeHlColor = null;
    const curTab = getActiveTab();
    if (curTab) {
      curTab.resp = errResp;
      curTab.parsed = errParsed;
      curTab.errorMessage = msg;
      if (entryBase) curTab.title = reqEntry ? `${entryBase} (ZIP)` : entryBase;
    }
    renderTabBar();
    renderCurrent();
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
  if (!resp || !parsed || parsed.viewer === 'error') return false;
  if (state.mode === 'hex' || state.mode === 'info' || state.mode === 'strings') return false;
  if (parsed.viewer === 'pdf' || isCodingFile(resp.meta)) return true;
  if (['archive', 'comic', 'image', 'svg', 'video', 'audio', 'font', 'model3d', 'email', 'msg', 'encrypted-ooxml', 'sqlite', 'parquet', 'binary-smart', 'hex', 'info', 'strings'].includes(parsed.viewer)) {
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
  if (state.logTailTimer) {
    clearInterval(state.logTailTimer);
    state.logTailTimer = null;
  }
  state.activeScrollEl = null;
  state.undoFn = null;
  state.redoFn = null;
  state.imageExportFn = null;
  state.onReaderFullscreenChange = null;
  state.keyNavFn = null;
  state.saveProgressFn = null;
  state.jumpPositionFn = null;
  state.zoomInFn = () => applyDefaultTextZoom(state.readerTextZoom + 0.12);
  state.zoomOutFn = () => applyDefaultTextZoom(state.readerTextZoom - 0.12);
  state.zoomResetFn = () => applyDefaultTextZoom(1.0);
  state.getZoomLabelFn = () => `${Math.round(state.readerTextZoom * 100)}%`;
  state.searchCtrl = null;
  if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
  const resp = state.resp;
  const parsed = state.parsed;
  const meta = resp.meta;
  const editable = canEditCurrentFile(resp, parsed);
  if (!editable && state.editMode) state.editMode = false;
  const inArchiveEntry = state.archiveStack.length > 0 || Boolean(state.archiveEntry);

  els.welcomeView.style.display = 'none';
  document.body.classList.toggle('is-editing-mode', Boolean(state.editMode));
  if (els.splitContainer) els.splitContainer.style.display = 'flex';
  els.viewerHost.style.display = 'flex';
  els.modePills.style.display = 'flex';
  if (state.splitMode) {
    els.btnEdit.style.display = editable ? 'inline-flex' : 'none';
    document.body.classList.toggle('split-has-selection', Boolean(state.splitSelectedPane || true));
    document.body.classList.toggle('split-editing', Boolean(state.editMode));
  } else {
    els.btnEdit.style.display = editable ? 'inline-flex' : 'none';
    document.body.classList.remove('split-has-selection', 'split-editing');
  }
  if (els.btnReveal) els.btnReveal.style.display = state.filePath ? 'inline-flex' : 'none';
  if (els.btnSplit) {
    els.btnSplit.style.display = 'inline-flex';
    els.btnSplit.classList.toggle('btn-primary', state.splitMode);
  }
  els.btnReaderMode.style.display = 'inline-flex';
  if (els.btnSubBackArchive) els.btnSubBackArchive.style.display = inArchiveEntry ? 'inline-flex' : 'none';

  els.btnEdit.classList.toggle('btn-primary', state.editMode);
  els.btnEdit.textContent = state.editMode
    ? 'Editing (Done)'
    : state.splitMode
      ? (state.splitSelectedPane === 'right' ? 'Edit Right PDF' : 'Edit')
      : 'Edit';
  els.btnSave.style.display = (state.editMode || state.isDirty || (editable && (parsed.viewer === 'pdf' || parsed.viewer === 'image'))) ? 'inline-flex' : 'none';
  if (els.activityDrawer?.style.display === 'flex' && els.drawerPaneBookmarks?.style.display === 'flex') {
    renderBookmarksDrawerList();
  }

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
    case 'parquet':
      renderParquet(meta);
      break;
    case 'archive':
      renderArchive(meta, parsed);
      break;
    case 'comic':
      renderComic(meta, parsed);
      break;
    case 'image':
      renderImage(meta, resp);
      break;
    case 'svg':
      renderSvg(meta, resp);
      break;
    case 'video':
    case 'audio':
      renderAudioVideo(meta, resp);
      break;
    case 'font':
      renderFontViewer({
        viewerHost: els.viewerHost,
        subbarLeft: els.subbarLeft,
        meta,
        bytes: resp.rawBytes || new Uint8Array(),
        setActiveScroll: (el) => { state.activeScrollEl = el; }
      });
      break;
    case 'model3d':
      renderModel3dViewer({
        viewerHost: els.viewerHost,
        subbarLeft: els.subbarLeft,
        meta,
        bytes: resp.rawBytes || new Uint8Array(),
        makeBtn,
        resolveSiblingAsset: (meta.path && !meta.path.includes('::') && !state.archiveEntry)
          ? async (relUri) => {
              const buf = await invoke('read_gltf_sibling_asset', { modelPath: meta.path, relUri });
              return new Uint8Array(buf);
            }
          : null
      });
      break;
    case 'email':
    case 'msg':
      renderEmailViewer(meta, parsed);
      break;
    case 'encrypted-ooxml':
      renderEncryptedOoxml(meta, resp);
      break;
    case 'error':
      els.viewerHost.innerHTML = `<div class="reader-scroll"><div class="info-card" style="max-width:640px;margin:40px auto;border-color:#ef4444;"><h3 style="color:#fca5a5;">Unable to read file</h3><p>${escapeHtml(parsed.errorMessage || state.errorMessage || 'Failed to read file.')}</p></div></div>`;
      els.statusLeft.textContent = 'Error opening file';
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

/* ---------- SHARED RICH TEXT-BOX HELPERS (8-POINT RESIZE, BORDER DRAG, PER-SELECTION RICH FORMATTING) ---------- */
let savedNoteSelection = null; // { editableEl, range }

function sanitizeNoteHtml(rawHtml) {
  const clean = sanitizeHtml(String(rawHtml || ''));
  // Strip unsafe tags/styles cleanly on client while keeping inline span styling (fontSize, fontWeight, fontStyle, color)
  const tmp = document.createElement('div');
  tmp.innerHTML = clean;
  const walk = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) continue;
      if (child.nodeType !== Node.ELEMENT_NODE) { child.remove(); continue; }
      const tag = child.tagName.toLowerCase();
      if (!['span', 'b', 'strong', 'i', 'em', 'u', 'br', 'div', 'p'].includes(tag)) {
        const txt = document.createTextNode(child.textContent || '');
        node.replaceChild(txt, child);
        continue;
      }
      const keptStyle = {};
      if (child.style) {
        if (child.style.fontSize) keptStyle.fontSize = child.style.fontSize;
        if (child.style.fontWeight) keptStyle.fontWeight = child.style.fontWeight;
        if (child.style.fontStyle) keptStyle.fontStyle = child.style.fontStyle;
        if (child.style.color) keptStyle.color = child.style.color;
      }
      const dataPt = child.getAttribute('data-pt');
      for (const attr of Array.from(child.attributes)) child.removeAttribute(attr.name);
      if (dataPt && /^\d+(\.\d+)?$/.test(dataPt)) child.setAttribute('data-pt', dataPt);
      Object.assign(child.style, keptStyle);
      walk(child);
    }
  };
  walk(tmp);
  return tmp.innerHTML || clean;
}

function setRichNoteContent(editableEl, ann, fontScale = 1) {
  if (ann.html) {
    editableEl.innerHTML = sanitizeNoteHtml(ann.html);
    for (const sp of editableEl.querySelectorAll('[data-pt]')) {
      const pt = Number(sp.getAttribute('data-pt'));
      if (pt > 0) sp.style.fontSize = `${pt * fontScale}px`;
    }
  } else {
    editableEl.textContent = ann.text || '';
  }
}

document.addEventListener('selectionchange', () => {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const r = sel.getRangeAt(0);
  const anc = r.commonAncestorContainer.nodeType === 3 ? r.commonAncestorContainer.parentElement : r.commonAncestorContainer;
  const editableEl = anc?.closest?.('.pdf-text-note > [contenteditable]');
  if (editableEl) {
    savedNoteSelection = { editableEl, range: r.cloneRange() };
  }
});

function getActiveInnerSelectionRange(editableEl) {
  if (!editableEl) return null;
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
    const r = sel.getRangeAt(0);
    if (editableEl.contains(r.startContainer) && editableEl.contains(r.endContainer)) {
      return r;
    }
  }
  if (
    savedNoteSelection &&
    savedNoteSelection.editableEl === editableEl &&
    !savedNoteSelection.range.collapsed &&
    editableEl.contains(savedNoteSelection.range.startContainer) &&
    editableEl.contains(savedNoteSelection.range.endContainer)
  ) {
    return savedNoteSelection.range.cloneRange();
  }
  return null;
}

function applyStyleToRange(editableEl, range, ann, fontScale, spec) {
  const startEl = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  const cs = startEl ? getComputedStyle(startEl) : null;
  const span = document.createElement('span');

  if (spec.kind === 'sizeDelta') {
    const curPt = Number(startEl?.getAttribute?.('data-pt')) ||
      (cs ? parseFloat(cs.fontSize) / Math.max(0.1, fontScale) : (ann.fontSize || 14));
    const nextPt = Math.max(8, Math.min(96, Math.round(curPt + spec.delta)));
    span.setAttribute('data-pt', String(nextPt));
    span.style.fontSize = `${nextPt * fontScale}px`;
  } else if (spec.kind === 'fontSize') {
    const nextPt = Math.max(8, Math.min(96, Math.round(spec.value)));
    span.setAttribute('data-pt', String(nextPt));
    span.style.fontSize = `${nextPt * fontScale}px`;
  } else if (spec.kind === 'toggleBold') {
    const curW = cs ? parseInt(cs.fontWeight, 10) || 400 : 400;
    const isBold = curW >= 600 || cs?.fontWeight === 'bold';
    span.style.fontWeight = isBold ? '400' : '700';
  } else if (spec.kind === 'toggleItalic') {
    span.style.fontStyle = cs?.fontStyle === 'italic' ? 'normal' : 'italic';
  } else if (spec.kind === 'color') {
    span.style.color = spec.value;
  }

  const frag = range.extractContents();
  span.appendChild(frag);
  // Strip conflicting child styles of the exact property we just overrode so inner spans obey the outer span
  const clearProp = spec.kind === 'sizeDelta' || spec.kind === 'fontSize' ? 'fontSize'
    : spec.kind === 'toggleBold' ? 'fontWeight'
    : spec.kind === 'toggleItalic' ? 'fontStyle'
    : spec.kind === 'color' ? 'color' : null;
  if (clearProp) {
    for (const ch of span.querySelectorAll('span')) {
      ch.style[clearProp] = '';
      if (clearProp === 'fontSize') ch.removeAttribute('data-pt');
    }
  }
  range.insertNode(span);
  editableEl.normalize();

  const nextRange = document.createRange();
  nextRange.selectNodeContents(span);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(nextRange);
  savedNoteSelection = { editableEl, range: nextRange.cloneRange() };

  ann.html = sanitizeNoteHtml(editableEl.innerHTML);
  ann.text = editableEl.innerText;
}

function attachNoteBoxInteractions({ note, editable, delBtn, ann, containerEl, selectNote, pushUndo, onCommit, setDirty, getFontScale }) {
  const DIRS = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  for (const dir of DIRS) {
    const h = document.createElement('div');
    h.className = 'pdf-note-handle';
    h.dataset.dir = dir;
    h.title = dir.length === 2 ? 'Drag corner to resize box & text proportionally' : 'Drag edge to resize box';
    h.onmousedown = (e) => {
      if (!state.editMode) return;
      e.stopPropagation();
      e.preventDefault();
      selectNote(ann, note, editable);
      const sx = e.clientX, sy = e.clientY;
      const cRect = containerEl.getBoundingClientRect();
      const cw = Math.max(1, cRect.width);
      const ch = Math.max(1, cRect.height);
      const nRect = note.getBoundingClientRect();
      const startLeft = nRect.left - cRect.left;
      const startTop = nRect.top - cRect.top;
      const startW = nRect.width;
      const startH = nRect.height;
      const isCorner = dir.length === 2;
      const fontScale = getFontScale ? getFontScale() : 1;
      const startFontSize = ann.fontSize || 14;
      const spanPts = isCorner
        ? Array.from(editable.querySelectorAll('[data-pt]'))
            .map(sp => [sp, Number(sp.getAttribute('data-pt'))])
            .filter(([, pt]) => pt > 0)
        : [];
      const snapUndo = pushUndo('snapshot');
      let resized = false;

      const onMove = (mv) => {
        resized = true;
        const dx = mv.clientX - sx;
        const dy = mv.clientY - sy;
        let nextLeft = startLeft;
        let nextTop = startTop;
        let nextW = startW;
        let nextH = startH;

        if (dir.includes('e')) {
          nextW = Math.max(64, Math.min(cw - startLeft, startW + dx));
        }
        if (dir.includes('w')) {
          const maxShift = startW - 64;
          const shift = Math.max(-startLeft, Math.min(maxShift, dx));
          nextLeft = startLeft + shift;
          nextW = startW - shift;
        }
        if (dir.includes('s')) {
          nextH = Math.max(26, Math.min(ch - startTop, startH + dy));
        }
        if (dir.includes('n')) {
          const maxShiftY = startH - 26;
          const shiftY = Math.max(-startTop, Math.min(maxShiftY, dy));
          nextTop = startTop + shiftY;
          nextH = startH - shiftY;
        }

        ann.normX = Math.max(0, Math.min(0.95, nextLeft / cw));
        ann.normY = Math.max(0, Math.min(0.95, nextTop / ch));
        ann.normW = nextW / cw;
        ann.normH = nextH / ch;
        note.style.left = `${ann.normX * 100}%`;
        note.style.top = `${ann.normY * 100}%`;
        note.style.width = `${ann.normW * 100}%`;
        note.style.minHeight = `${ann.normH * 100}%`;

        if (isCorner) {
          const ratio = Math.sqrt((nextW / Math.max(1, startW)) * (nextH / Math.max(1, startH)));
          const scaledFont = Math.max(8, Math.min(96, Math.round(startFontSize * ratio * 10) / 10));
          ann.fontSize = scaledFont;
          note.style.fontSize = `${scaledFont * fontScale}px`;
          for (const [sp, origPt] of spanPts) {
            const nextPt = Math.max(8, Math.min(96, Math.round(origPt * ratio * 10) / 10));
            sp.setAttribute('data-pt', String(nextPt));
            sp.style.fontSize = `${nextPt * fontScale}px`;
          }
        }
        setDirty(true);
      };

      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        if (resized) {
          if (isCorner && spanPts.length > 0) {
            ann.html = sanitizeNoteHtml(editable.innerHTML);
          }
          pushUndo('commit', snapUndo);
          onCommit?.();
          selectNote(ann, note, editable);
        }
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };
    note.appendChild(h);
  }

  note.onmousedown = (e) => {
    if (!state.editMode) return;
    if (e.target.closest('.pdf-note-handle') || e.target === delBtn) return;
    selectNote(ann, note, editable);
    // If clicking/selecting directly inside the editable text, let native text editing/selection run
    if (e.target !== note && editable.contains(e.target)) return;
    e.preventDefault();
    const sx = e.clientX, sy = e.clientY;
    const rect = containerEl.getBoundingClientRect();
    const ox = ann.normX, oy = ann.normY;
    const snapUndo = pushUndo('snapshot');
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
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (moved) {
        pushUndo('commit', snapUndo);
        onCommit?.();
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };
}

function buildRichTextToolbarControls({
  container,
  makeBtn,
  getActiveNote,
  getDefaults,
  setDefaults,
  pushUndo,
  getFontScale,
  setDirty,
  onAfterBoxStyle
}) {
  let sizeSelRef = null;
  let tColRef = null;
  let bgSelRef = null;
  let boldBtnRef = null;
  let italicBtnRef = null;

  const syncToolbar = () => {
    const an = getActiveNote();
    const refAnn = an && an.noteEl?.isConnected ? an.ann : null;
    const defs = getDefaults();
    const curSize = refAnn ? Math.round(refAnn.fontSize) : defs.fontSize;
    const curColor = refAnn ? refAnn.color : defs.color;
    const curBg = refAnn ? (refAnn.bg || 'transparent') : defs.bg;
    const curBold = refAnn ? Boolean(refAnn.bold) : defs.bold;
    const curItalic = refAnn ? Boolean(refAnn.italic) : defs.italic;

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

  const applyFormatSpec = (spec) => {
    const an = getActiveNote();
    const fontScale = getFontScale();
    if (!an || !an.noteEl?.isConnected) return false;

    const innerRange = spec.kind !== 'bg' ? getActiveInnerSelectionRange(an.editableEl) : null;
    if (innerRange) {
      pushUndo();
      applyStyleToRange(an.editableEl, innerRange, an.ann, fontScale, spec);
      setDirty(true);
      syncToolbar();
      return true;
    }

    // Whole-box formatting (never changes box width/height!)
    pushUndo();
    const a = an.ann;
    if (spec.kind === 'sizeDelta') a.fontSize = Math.max(8, Math.min(96, Math.round((a.fontSize || 14) + spec.delta)));
    else if (spec.kind === 'fontSize') a.fontSize = Math.max(8, Math.min(96, Math.round(spec.value)));
    else if (spec.kind === 'toggleBold') a.bold = !Boolean(a.bold);
    else if (spec.kind === 'toggleItalic') a.italic = !Boolean(a.italic);
    else if (spec.kind === 'color') a.color = spec.value;
    else if (spec.kind === 'bg') a.bg = spec.value;

    an.noteEl.style.fontSize = `${a.fontSize * fontScale}px`;
    an.noteEl.style.color = a.color;
    an.noteEl.style.fontWeight = a.bold ? '700' : '400';
    an.noteEl.style.fontStyle = a.italic ? 'italic' : 'normal';
    an.noteEl.classList.remove('bg-white', 'bg-black', 'bg-half-white');
    if (a.bg && a.bg !== 'transparent') an.noteEl.classList.add(`bg-${a.bg}`);
    setDirty(true);
    syncToolbar();
    onAfterBoxStyle?.();
    return true;
  };

  const keepSel = (el) => {
    el.addEventListener('mousedown', (e) => e.preventDefault());
    return el;
  };

  const defs = getDefaults();
  const an = getActiveNote();
  const curSizeVal = Math.round(an?.noteEl?.isConnected ? an.ann.fontSize : defs.fontSize);
  const sizeOpts = [8, 10, 12, 14, 16, 18, 22, 26, 32, 40, 48, 60, 72];
  if (!sizeOpts.includes(curSizeVal)) sizeOpts.push(curSizeVal);
  sizeOpts.sort((a, b) => a - b);

  const sizeDownBtn = keepSel(makeBtn('A-', () => {
    const d = getDefaults();
    setDefaults({ fontSize: Math.max(8, d.fontSize - 2) });
    if (!applyFormatSpec({ kind: 'sizeDelta', delta: -2 })) syncToolbar();
  }));
  sizeDownBtn.title = 'Decrease text size';
  container.appendChild(sizeDownBtn);

  let stashedSelectRange = null;
  const stashRangeForSelect = () => {
    const act = getActiveNote();
    const r = act?.editableEl ? getActiveInnerSelectionRange(act.editableEl) : null;
    stashedSelectRange = r ? { editableEl: act.editableEl, range: r.cloneRange() } : null;
  };
  const restoreStashedRange = () => {
    if (!stashedSelectRange) return;
    savedNoteSelection = stashedSelectRange;
    stashedSelectRange = null;
  };

  const sizeSel = document.createElement('select');
  sizeSel.className = 'select-input';
  for (const sz of sizeOpts) {
    const o = document.createElement('option');
    o.value = String(sz); o.textContent = `${sz}pt`;
    if (sz === curSizeVal) o.selected = true;
    sizeSel.appendChild(o);
  }
  sizeSel.addEventListener('mousedown', stashRangeForSelect);
  sizeSel.onchange = () => {
    restoreStashedRange();
    const val = Number(sizeSel.value);
    setDefaults({ fontSize: val });
    applyFormatSpec({ kind: 'fontSize', value: val });
    getActiveNote()?.editableEl?.focus();
  };
  sizeSelRef = sizeSel;
  container.appendChild(sizeSel);

  const sizeUpBtn = keepSel(makeBtn('A+', () => {
    const d = getDefaults();
    setDefaults({ fontSize: Math.min(96, d.fontSize + 2) });
    if (!applyFormatSpec({ kind: 'sizeDelta', delta: 2 })) syncToolbar();
  }));
  sizeUpBtn.title = 'Increase text size';
  container.appendChild(sizeUpBtn);

  const boldBtn = keepSel(makeBtn('B', () => {
    const cur = getActiveNote()?.noteEl?.isConnected ? Boolean(getActiveNote().ann.bold) : getDefaults().bold;
    setDefaults({ bold: !cur });
    if (!applyFormatSpec({ kind: 'toggleBold' })) syncToolbar();
  }));
  boldBtn.style.fontWeight = '700';
  boldBtn.title = 'Bold text';
  if (an?.noteEl?.isConnected ? an.ann.bold : defs.bold) boldBtn.classList.add('btn-primary');
  boldBtnRef = boldBtn;
  container.appendChild(boldBtn);

  const italicBtn = keepSel(makeBtn('I', () => {
    const cur = getActiveNote()?.noteEl?.isConnected ? Boolean(getActiveNote().ann.italic) : getDefaults().italic;
    setDefaults({ italic: !cur });
    if (!applyFormatSpec({ kind: 'toggleItalic' })) syncToolbar();
  }));
  italicBtn.style.fontStyle = 'italic';
  italicBtn.style.fontFamily = 'Georgia, serif';
  italicBtn.title = 'Italic text';
  if (an?.noteEl?.isConnected ? an.ann.italic : defs.italic) italicBtn.classList.add('btn-primary');
  italicBtnRef = italicBtn;
  container.appendChild(italicBtn);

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
    if (hex === (an?.noteEl?.isConnected ? an.ann.color : defs.color)) o.selected = true;
    tCol.appendChild(o);
  }
  tCol.addEventListener('mousedown', stashRangeForSelect);
  tCol.onchange = () => {
    restoreStashedRange();
    setDefaults({ color: tCol.value });
    applyFormatSpec({ kind: 'color', value: tCol.value });
    getActiveNote()?.editableEl?.focus();
  };
  tColRef = tCol;
  container.appendChild(tCol);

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
    if (bgVal === (an?.noteEl?.isConnected ? (an.ann.bg || 'transparent') : defs.bg)) o.selected = true;
    bgSel.appendChild(o);
  }
  bgSel.onchange = () => {
    setDefaults({ bg: bgSel.value });
    applyFormatSpec({ kind: 'bg', value: bgSel.value });
  };
  bgSelRef = bgSel;
  container.appendChild(bgSel);

  return { syncToolbar };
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

const eraserDomCursor = (() => {
  const el = document.createElement('div');
  el.id = 'eraserDomCursor';
  el.className = 'eraser-dom-cursor';
  el.style.display = 'none';
  document.body.appendChild(el);
  return el;
})();

let isAdjustingEraserSlider = false;

function hideEraserDomCursor() {
  eraserDomCursor.style.display = 'none';
}

function updateEraserCursorCss(radiusPx) {
  const r = Math.max(4, Math.min(36, Number(radiusPx) || 14));
  const diam = Math.round(r * 2);
  eraserDomCursor.style.width = `${diam}px`;
  eraserDomCursor.style.height = `${diam}px`;
}
updateEraserCursorCss(state.eraserRadiusPx);

function getVisiblePageCenter() {
  const hostRect = (els.viewerHost || document.body).getBoundingClientRect();
  const candidates = Array.from(document.querySelectorAll('.pdf-page-card, .edit-sheet-wrap'));
  let bestRect = null;
  let bestVisibleArea = -1;
  for (const cand of candidates) {
    const r = cand.getBoundingClientRect();
    const ix1 = Math.max(r.left, hostRect.left);
    const iy1 = Math.max(r.top, hostRect.top);
    const ix2 = Math.min(r.right, hostRect.right);
    const iy2 = Math.min(r.bottom, hostRect.bottom);
    const area = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
    if (area > bestVisibleArea) {
      bestVisibleArea = area;
      bestRect = { left: ix1, top: iy1, right: ix2, bottom: iy2 };
    }
  }
  if (bestRect && bestVisibleArea > 0) {
    return {
      x: (bestRect.left + bestRect.right) / 2,
      y: (bestRect.top + bestRect.bottom) / 2
    };
  }
  return {
    x: (hostRect.left + hostRect.right) / 2,
    y: (hostRect.top + hostRect.bottom) / 2
  };
}

function showEraserSizePreview() {
  const pos = getVisiblePageCenter();
  const diam = Math.max(8, Math.round((Number(state.eraserRadiusPx) || 14) * 2));
  eraserDomCursor.style.width = `${diam}px`;
  eraserDomCursor.style.height = `${diam}px`;
  eraserDomCursor.style.left = `${pos.x}px`;
  eraserDomCursor.style.top = `${pos.y}px`;
  eraserDomCursor.style.display = 'block';
}

function stopEraserSliderPreview() {
  if (!isAdjustingEraserSlider) return;
  isAdjustingEraserSlider = false;
  hideEraserDomCursor();
}

window.addEventListener('pointerup', stopEraserSliderPreview);
window.addEventListener('mouseup', stopEraserSliderPreview);
window.addEventListener('pointercancel', stopEraserSliderPreview);

window.addEventListener('mousemove', (e) => {
  if (isAdjustingEraserSlider) {
    showEraserSizePreview();
    return;
  }
  const targetSurface = e.target?.closest?.('.pdf-page-card.eraser-cursor, .edit-sheet-wrap.eraser-cursor');
  if (targetSurface && state.editMode) {
    const diam = Math.max(8, Math.round((Number(state.eraserRadiusPx) || 14) * 2));
    eraserDomCursor.style.width = `${diam}px`;
    eraserDomCursor.style.height = `${diam}px`;
    eraserDomCursor.style.left = `${e.clientX}px`;
    eraserDomCursor.style.top = `${e.clientY}px`;
    eraserDomCursor.style.display = 'block';
  } else if (eraserDomCursor.style.display !== 'none') {
    eraserDomCursor.style.display = 'none';
  }
}, { passive: true });
document.addEventListener('mouseleave', () => {
  if (!isAdjustingEraserSlider) hideEraserDomCursor();
});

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
  const beginPreview = () => {
    isAdjustingEraserSlider = true;
    showEraserSizePreview();
  };
  slider.addEventListener('pointerdown', beginPreview);
  slider.addEventListener('mousedown', beginPreview);
  slider.addEventListener('input', () => {
    state.eraserRadiusPx = Number(slider.value);
    valSpan.textContent = `${state.eraserRadiusPx}px`;
    updateEraserCursorCss(state.eraserRadiusPx);
    isAdjustingEraserSlider = true;
    showEraserSizePreview();
  });
  slider.addEventListener('blur', stopEraserSliderPreview);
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
    setRichNoteContent(note, ann, 1);
    container.appendChild(note);
  }
}

function renderPlainTextEditor(meta, resp) {
  ensureEditableText();
  const allowTextEdits = !isCodingFile(meta);
  const undoStack = [];
  const redoStack = [];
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

  const pushSnapshot = (customSnap = null) => {
    undoStack.push(customSnap || snapshotState());
    if (undoStack.length > 80) undoStack.shift();
    redoStack.length = 0;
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
    setRichNoteContent(editable, ann, 1);
    editable.addEventListener('focus', () => selectNote(ann, note, editable));
    let noteTypedAt = 0;
    editable.addEventListener('beforeinput', () => {
      const now = Date.now();
      if (now - noteTypedAt > 700) {
        pushSnapshot();
        noteTypedAt = now;
        syncToolbarUndoState();
      }
    });
    editable.oninput = () => {
      ann.html = sanitizeNoteHtml(editable.innerHTML);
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
      syncToolbarUndoState();
    };

    note.appendChild(delBtn);
    attachNoteBoxInteractions({
      note,
      editable,
      delBtn,
      ann,
      containerEl: sheetWrap,
      selectNote,
      pushUndo: (phase, snap) => (phase === 'snapshot' ? snapshotState() : pushSnapshot(snap)),
      onCommit: () => syncToolbarUndoState(),
      setDirty,
      getFontScale: () => 1
    });
    note.appendChild(editable);
    sheetWrap.appendChild(note);
    return { note, editable };
  }

  const refreshOverlays = () => {
    for (const oldNote of sheetWrap.querySelectorAll('.pdf-text-note')) oldNote.remove();
    renderSheetPencilLayer();
    for (const ann of textAnnotations) createDocNoteElement(ann);
  };

  const applyEditorSnapshot = (snap) => {
    state.editableText = snap.text;
    state.textHighlights = snap.highlights;
    textAnnotations.length = 0;
    if (snap.texts) textAnnotations.push(...snap.texts);
    pencilAnnotations.length = 0;
    if (snap.pencils) pencilAnnotations.push(...snap.pencils);
    surface.innerHTML = buildHighlightedHtml(state.editableText, state.textHighlights);
    refreshOverlays();
    setDirty(true);
    drawToolbar();
  };

  const performUndo = () => {
    const prev = undoStack.pop();
    if (!prev) {
      els.statusLeft.textContent = 'Nothing to undo.';
      return;
    }
    redoStack.push(snapshotState());
    if (redoStack.length > 80) redoStack.shift();
    applyEditorSnapshot(prev);
    els.statusLeft.textContent = 'Undid last edit.';
  };

  const performRedo = () => {
    const next = redoStack.pop();
    if (!next) {
      els.statusLeft.textContent = 'Nothing to redo.';
      return;
    }
    undoStack.push(snapshotState());
    if (undoStack.length > 80) undoStack.shift();
    applyEditorSnapshot(next);
    els.statusLeft.textContent = 'Redid edit.';
  };

  let undoBtnRef = null;
  let redoBtnRef = null;
  const syncToolbarUndoState = () => {
    if (undoBtnRef) undoBtnRef.disabled = undoStack.length === 0;
    if (redoBtnRef) redoBtnRef.disabled = redoStack.length === 0;
    if (syncNoteToolbarFn) syncNoteToolbarFn();
  };

  function drawToolbar() {
    els.subbarLeft.innerHTML = '';

    const undoBtn = makeBtn('Undo (Ctrl+Z)', performUndo);
    undoBtn.disabled = undoStack.length === 0;
    undoBtnRef = undoBtn;
    els.subbarLeft.appendChild(undoBtn);

    const redoBtn = makeBtn('Redo (Ctrl+Y)', performRedo);
    redoBtn.disabled = redoStack.length === 0;
    redoBtnRef = redoBtn;
    els.subbarLeft.appendChild(redoBtn);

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

      const richCtrls = buildRichTextToolbarControls({
        container: els.subbarLeft,
        makeBtn,
        getActiveNote: () => activeNote,
        getDefaults: () => ({ fontSize: nextFontSize, color: nextTextColor, bg: nextTextBg, bold: nextBold, italic: nextItalic }),
        setDefaults: (patch) => {
          if (patch.fontSize !== undefined) nextFontSize = patch.fontSize;
          if (patch.color !== undefined) nextTextColor = patch.color;
          if (patch.bg !== undefined) nextTextBg = patch.bg;
          if (patch.bold !== undefined) nextBold = patch.bold;
          if (patch.italic !== undefined) nextItalic = patch.italic;
        },
        pushUndo: () => pushSnapshot(),
        getFontScale: () => 1,
        setDirty,
        onAfterBoxStyle: () => syncToolbarUndoState()
      });
      syncNoteToolbarFn = richCtrls.syncToolbar;
    }

    const pencilBtn = makeBtn(pencilMode ? 'Drawing (Pencil)' : 'Draw: Pencil', () => {
      pencilMode = !pencilMode;
      if (pencilMode) {
        eraserMode = false;
        hideEraserDomCursor();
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
      } else {
        hideEraserDomCursor();
      }
      updateCursorClasses();
      drawToolbar();
      els.statusLeft.textContent = eraserMode
        ? 'Rubber Eraser ON — drag across pencil strokes to erase smoothly.'
        : 'Eraser OFF.';
    });
    if (eraserMode) eraserBtn.classList.add('btn-danger');
    els.subbarLeft.appendChild(eraserBtn);
    if (eraserMode) els.subbarLeft.appendChild(buildEraserSizeControl());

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
      if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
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
            pushSnapshot(preErase);
            setDirty(true);
            syncToolbarUndoState();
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
      pushSnapshot(preStroke);
      pencilAnnotations.push(stroke);
      setDirty(true);
      syncToolbarUndoState();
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
    addTextMode = false;
    updateCursorClasses();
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
      syncToolbarUndoState();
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
    syncToolbarUndoState();
    if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
  hideSelectionPopup();
  }

  state.applyEditorHighlight = applyTextEditorHighlight;
  state.undoFn = performUndo;
  state.redoFn = performRedo;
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

/* ---------- READING PROGRESS & BOOKMARKS HELPERS ---------- */
let progressSaveTimer = null;
function scheduleSaveReadingProgress(progress) {
  if (state.archiveEntry || !state.filePath) return;
  const targetPath = state.filePath;
  const payload = {
    page: progress.page ?? null,
    chapter: progress.chapter ?? null,
    scrollTop: progress.scrollTop ?? null,
    scrollRatio: progress.scrollRatio ?? null,
    layout: progress.layout ?? null,
    updatedAt: Math.floor(Date.now() / 1000)
  };
  if (!state.readingState) state.readingState = { progress: payload, bookmarks: [] };
  else state.readingState.progress = payload;

  if (progressSaveTimer) clearTimeout(progressSaveTimer);
  progressSaveTimer = setTimeout(() => {
    invoke('save_reading_progress', { filePath: targetPath, progress: payload }).catch(() => {});
  }, 420);
}

function bindScrollProgressTracker(scrollEl, extraFn = () => ({})) {
  if (!scrollEl || state.archiveEntry || !state.filePath) return;
  const saveNow = () => {
    if (!scrollEl.isConnected) return;
    const maxScroll = Math.max(1, scrollEl.scrollHeight - scrollEl.clientHeight);
    const ratio = Math.min(1, Math.max(0, scrollEl.scrollTop / maxScroll));
    scheduleSaveReadingProgress({
      scrollTop: Math.round(scrollEl.scrollTop),
      scrollRatio: Math.round(ratio * 10000) / 10000,
      ...extraFn()
    });
  };
  scrollEl.addEventListener('scroll', saveNow, { passive: true });
  state.saveProgressFn = saveNow;
}

function detectLogLevel(line) {
  if (/\b(ERROR|FATAL|CRITICAL|EXCEPTION|PANIC)\b/i.test(line)) return 'error';
  if (/\b(WARN|WARNING)\b/i.test(line)) return 'warn';
  if (/\b(INFO|NOTICE|DEBUG|TRACE)\b/i.test(line)) return 'info';
  return 'other';
}

function buildStructuredTreeView(parsedData, format) {
  const root = document.createElement('div');
  root.className = 'tree-view tree-root';
  let expandAllState = false;
  const toggleFns = [];

  const renderVal = (val, keyLabel, pathParts, depth) => {
    const node = document.createElement('div');
    node.className = 'tree-node';
    const isObj = val !== null && typeof val === 'object';
    const keys = isObj ? (Array.isArray(val) ? val.map((_, i) => i) : Object.keys(val)) : [];
    const hasChildren = isObj && keys.length > 0;

    const row = document.createElement('div');
    row.className = 'tree-row';

    let expanded = depth < 2;
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'tree-toggle';
    toggleBtn.textContent = hasChildren ? (expanded ? '▾' : '▸') : ' ';
    toggleBtn.disabled = !hasChildren;
    row.appendChild(toggleBtn);

    if (keyLabel !== null && keyLabel !== undefined) {
      const kEl = document.createElement('span');
      kEl.className = 'tree-key';
      kEl.textContent = typeof keyLabel === 'number' ? `[${keyLabel}]` : String(keyLabel);
      row.appendChild(kEl);
      const colon = document.createElement('span');
      colon.className = 'tree-meta';
      colon.textContent = ':';
      row.appendChild(colon);
    }

    if (isObj) {
      const meta = document.createElement('span');
      meta.className = 'tree-meta';
      meta.textContent = Array.isArray(val) ? `[${keys.length}]` : `{${keys.length}}`;
      row.appendChild(meta);
    } else {
      const vEl = document.createElement('span');
      if (val === null || val === undefined) {
        vEl.className = 'tree-val-null';
        vEl.textContent = 'null';
      } else if (typeof val === 'number') {
        vEl.className = 'tree-val-num';
        vEl.textContent = String(val);
      } else if (typeof val === 'boolean') {
        vEl.className = 'tree-val-bool';
        vEl.textContent = String(val);
      } else {
        vEl.className = 'tree-val-str';
        vEl.textContent = JSON.stringify(String(val));
      }
      row.appendChild(vEl);
    }

    const pathStr = formatStructuredPath(pathParts, format);
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'tree-copy-btn';
    copyBtn.title = `Copy path: ${pathStr}`;
    copyBtn.textContent = format === 'xml' ? 'XPath' : 'JSONPath';
    copyBtn.onclick = async (e) => {
      e.stopPropagation();
      await navigator.clipboard.writeText(pathStr);
      copyBtn.textContent = 'Copied!';
      els.statusLeft.textContent = `Copied ${pathStr}`;
      setTimeout(() => { copyBtn.textContent = format === 'xml' ? 'XPath' : 'JSONPath'; }, 950);
    };
    row.appendChild(copyBtn);
    node.appendChild(row);

    let childWrap = null;
    if (hasChildren) {
      childWrap = document.createElement('div');
      childWrap.style.display = expanded ? 'block' : 'none';
      const populate = () => {
        if (childWrap.dataset.built === '1') return;
        childWrap.dataset.built = '1';
        const cap = keys.slice(0, 600);
        for (const k of cap) {
          childWrap.appendChild(renderVal(val[k], k, [...pathParts, k], depth + 1));
        }
        if (keys.length > cap.length) {
          const more = document.createElement('div');
          more.className = 'tree-node tree-meta';
          more.textContent = `... ${keys.length - cap.length} more items`;
          childWrap.appendChild(more);
        }
      };
      if (expanded) populate();

      const setOpen = (open) => {
        expanded = open;
        if (expanded) populate();
        childWrap.style.display = expanded ? 'block' : 'none';
        toggleBtn.textContent = expanded ? '▾' : '▸';
      };
      toggleBtn.onclick = () => setOpen(!expanded);
      toggleFns.push(setOpen);
      node.appendChild(childWrap);
    }
    return node;
  };

  root.appendChild(renderVal(parsedData, null, [], 0));
  return {
    el: root,
    toggleAll: () => {
      expandAllState = !expandAllState;
      for (const fn of toggleFns) fn(expandAllState);
      return expandAllState;
    }
  };
}

/* ---------- READ-ONLY CODE / MARKDOWN / HTML / JSON / YAML / XML / TOML / LOGS ---------- */
function renderCodeOrRichText(meta, resp) {
  ensureEditableText();
  const structuredFormat = detectStructuredFormat(meta, resp);
  const isLogFile = String(meta?.extension || '').toLowerCase() === '.log';

  let structuredObj = null;
  let structuredErr = null;
  let parseWarningDismissed = false;
  if (structuredFormat && (state.editableText || '').length < 800000) {
    try {
      structuredObj = parseStructuredData(state.editableText, structuredFormat);
    } catch (e) {
      structuredErr = e?.message || String(e);
    }
  }

  let activeSubView = resp.kind === 'markdown' ? 'rendered'
    : resp.kind === 'html' ? 'preview'
    : structuredObj ? 'tree'
    : resp.kind === 'json' ? 'formatted'
    : 'source';

  let textValue = (activeSubView === 'formatted' || activeSubView === 'pretty') && structuredObj?.prettyText
    ? structuredObj.prettyText
    : state.editableText;

  const TEXT_CHUNK = 256 * 1024;
  const LINES_PER_PAGE = 500;
  let chunkOffset = meta.chunkOffset || 0;
  let linePage = 0;
  let logLevelFilter = 'all'; // 'all' | 'error' | 'warn' | 'info'
  let tailFollow = false;
  let tailOffset = meta.size || 0;
  let activeTreeApi = null;

  const stopTail = () => {
    tailFollow = false;
    if (state.logTailTimer) {
      clearInterval(state.logTailTimer);
      state.logTailTimer = null;
    }
  };

  const startTail = () => {
    stopTail();
    if (state.archiveEntry || !meta.path) return;
    tailFollow = true;
    tailOffset = meta.size || 0;
    state.logTailTimer = setInterval(async () => {
      if (!tailFollow || !els.viewerHost.isConnected) {
        stopTail();
        return;
      }
      try {
        const res = await invoke('read_log_tail', {
          filePath: meta.path,
          offset: tailOffset,
          encoding: state.encoding
        });
        if (res.reset) {
          textValue = res.text || '';
          state.editableText = textValue;
          tailOffset = res.nextOffset;
          meta.size = res.totalSize;
          drawBody();
          drawSubbar();
        } else if (res.text && res.text.length > 0) {
          textValue += res.text;
          state.editableText = textValue;
          tailOffset = res.nextOffset;
          meta.size = res.totalSize;
          const totalL = textValue.split(/\r?\n/).length;
          linePage = Math.max(0, Math.ceil(totalL / LINES_PER_PAGE) - 1);
          drawBody();
          drawSubbar();
          if (state.activeScrollEl) {
            state.activeScrollEl.scrollTop = state.activeScrollEl.scrollHeight;
          }
        }
      } catch {
        stopTail();
      }
    }, 1000);
  };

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
    if (
      totalLinePages > 1 &&
      !(resp.kind === 'markdown' && activeSubView === 'rendered') &&
      !(resp.kind === 'html' && activeSubView === 'preview') &&
      activeSubView !== 'tree'
    ) {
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
    } else if (structuredFormat) {
      const addTab = (id, label) => {
        const b = makeBtn(label, () => {
          activeSubView = id;
          if (id === 'pretty') textValue = structuredObj?.prettyText || state.editableText;
          else if (id === 'source') textValue = state.editableText;
          drawBody(); drawSubbar();
        });
        if (activeSubView === id) b.classList.add('btn-primary');
        if (id === 'tree' && !structuredObj) b.disabled = true;
        els.subbarLeft.appendChild(b);
      };
      addTab('tree', 'Tree View');
      addTab('pretty', `Pretty ${structuredFormat.toUpperCase()}`);
      addTab('source', 'Raw');
      if (activeSubView === 'tree' && activeTreeApi) {
        els.subbarLeft.appendChild(makeBtn('Expand / Collapse', () => {
          activeTreeApi.toggleAll();
        }));
      }
    }

    if (!structuredFormat && resp.kind !== 'markdown' && resp.kind !== 'html' && activeSubView === 'source') {
      if (isLogFile || meta.kind === 'code') {
        if (isLogFile && !state.archiveEntry) {
          const tailBtn = makeBtn(tailFollow ? 'Follow: ON' : 'Follow (Tail)', () => {
            if (tailFollow) stopTail();
            else startTail();
            drawSubbar();
          });
          if (tailFollow) tailBtn.classList.add('btn-primary');
          els.subbarLeft.appendChild(tailBtn);
        }
        if (isLogFile) {
          for (const [lvl, lbl] of [['all', 'ALL'], ['error', 'ERROR'], ['warn', 'WARN'], ['info', 'INFO']]) {
            const lb = makeBtn(lbl, () => {
              logLevelFilter = lvl;
              linePage = 0;
              drawBody();
              drawSubbar();
            });
            if (logLevelFilter === lvl) lb.classList.add('btn-primary');
            els.subbarLeft.appendChild(lb);
          }
        }
      }
    }

    if (activeSubView !== 'tree') {
      els.subbarLeft.appendChild(makeBtn(state.wordWrap ? 'Wrap: ON' : 'Wrap: OFF', () => {
        state.wordWrap = !state.wordWrap;
        drawBody(); drawSubbar();
      }));
    }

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
      stopTail();
      state.encoding = encSelect.value;
      state.mode = 'text';
      await loadCurrent();
    };
    els.subbarLeft.appendChild(encSelect);
    els.findBox.style.display = 'flex';
  };

  const appendParseWarningIfNeeded = (hostEl) => {
    if (!structuredErr || parseWarningDismissed) return;
    const bar = createDismissibleBanner(`Parser note (${structuredFormat.toUpperCase()}): ${structuredErr}`);
    const closeBtn = bar.querySelector('.recovery-banner-close');
    if (closeBtn) {
      closeBtn.onclick = () => {
        parseWarningDismissed = true;
        bar.remove();
      };
    }
    hostEl.appendChild(bar);
  };

  const drawBody = () => {
    els.viewerHost.innerHTML = '';
    activeTreeApi = null;

    if (structuredObj && activeSubView === 'tree') {
      appendParseWarningIfNeeded(els.viewerHost);
      activeTreeApi = buildStructuredTreeView(structuredObj.data, structuredObj.format);
      els.viewerHost.appendChild(activeTreeApi.el);
      state.activeScrollEl = activeTreeApi.el;
      const domSearch = createDomSearcher(() => activeTreeApi.el);
      state.searchCtrl = domSearch;
      if (state.findQuery) domSearch.onQuery(state.findQuery);
      bindScrollProgressTracker(activeTreeApi.el);
      return;
    }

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
      if (state.readingState?.progress?.scrollTop) {
        requestAnimationFrame(() => { wrap.scrollTop = state.readingState.progress.scrollTop; });
      }
      bindScrollProgressTracker(wrap);
      state.jumpPositionFn = (bm) => { if (bm?.scrollTop != null) wrap.scrollTop = bm.scrollTop; };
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
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      iframe.style.cssText = 'flex:1;width:100%;min-height:0;border:none;background:#fff;';
      const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:;">`;
      const rawHtml = state.editableText || '';
      iframe.srcdoc = /<head\b[^>]*>/i.test(rawHtml)
        ? rawHtml.replace(/<head\b[^>]*>/i, (m) => `${m}${cspMeta}`)
        : `${cspMeta}${rawHtml}`;

      shell.appendChild(banner);
      shell.appendChild(iframe);
      els.viewerHost.appendChild(shell);
      return;
    }

    // If user saved highlights or text-box/pencil annotations on this text file, render with overlays visible!
    if ((state.textHighlights.length > 0 || state.docTextAnnotations.length > 0 || state.docPencilAnnotations.length > 0) && !state.findQuery) {
      appendParseWarningIfNeeded(els.viewerHost);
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
    appendParseWarningIfNeeded(els.viewerHost);
    state.activeScrollEl = container;
    const rawLines = textValue.split(/\r?\n/);
    const linesWithMeta = [];
    for (let i = 0; i < rawLines.length; i++) {
      const lvl = isLogFile ? detectLogLevel(rawLines[i]) : 'other';
      if (isLogFile && logLevelFilter !== 'all' && lvl !== logLevelFilter) continue;
      linesWithMeta.push({ lineNo: i + 1, text: rawLines[i], lvl });
    }
    const query = (state.findQuery || '').toLowerCase();

    let displayEntries;
    if (query) {
      displayEntries = [];
      for (let i = 0; i < linesWithMeta.length; i++) {
        if (linesWithMeta[i].text.toLowerCase().includes(query)) {
          displayEntries.push(linesWithMeta[i]);
          if (displayEntries.length >= LINES_PER_PAGE) break;
        }
      }
    } else {
      const startIdx = linePage * LINES_PER_PAGE;
      displayEntries = linesWithMeta.slice(startIdx, startIdx + LINES_PER_PAGE);
    }

    let highlightedLines = null;
    const pageRaw = displayEntries.map(e => e.text).join('\n');
    if (!query && !isLogFile && (isCodingFile(meta) || structuredFormat) && pageRaw.length < 40000) {
      try { highlightedLines = hljs.highlightAuto(pageRaw).value.split('\n'); } catch {}
    }

    const table = document.createElement('table');
    table.className = 'code-table';
    const tbody = document.createElement('tbody');
    const frag = document.createDocumentFragment();

    for (let i = 0; i < displayEntries.length; i++) {
      const entry = displayEntries[i];
      const tr = document.createElement('tr');
      if (isLogFile && entry.lvl !== 'other') {
        tr.className = `log-line-${entry.lvl}`;
      }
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
      els.findCount.textContent = query ? '0 matches' : `${linesWithMeta.length.toLocaleString()} lines`;
    }
    els.viewerHost.appendChild(container);
    if (!query && !tailFollow && state.readingState?.progress?.scrollTop && linePage === 0) {
      requestAnimationFrame(() => { container.scrollTop = state.readingState.progress.scrollTop; });
    }
    bindScrollProgressTracker(container);
    state.jumpPositionFn = (bm) => { if (bm?.scrollTop != null) container.scrollTop = bm.scrollTop; };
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
  const savedProg = state.readingState?.progress;
  let idx = (savedProg?.chapter != null && savedProg.chapter >= 0 && savedProg.chapter < parsed.chapters.length)
    ? savedProg.chapter
    : 0;
  let initialScrollDone = false;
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
  function drawCh(restoreScroll = false) {
    main.innerHTML = '';
    const paper = document.createElement('div');
    paper.className = `paper${state.paperLight ? ' light-paper' : ''}`;
    paper.innerHTML = sanitizeHtml(parsed.chapters[idx]?.html || '');
    paperEl = paper;
    main.appendChild(paper);
    if (restoreScroll && !initialScrollDone && savedProg?.scrollTop) {
      initialScrollDone = true;
      requestAnimationFrame(() => { main.scrollTop = savedProg.scrollTop; });
    } else {
      main.scrollTop = 0;
      scheduleSaveReadingProgress({ chapter: idx, scrollTop: 0 });
    }
    if (state.findQuery) domSearch.onQuery(state.findQuery);
  }
  split.appendChild(sidebar); split.appendChild(main);
  els.viewerHost.appendChild(split);
  state.activeScrollEl = main;
  bindScrollProgressTracker(main, () => ({ chapter: idx }));
  state.jumpPositionFn = (bm) => {
    if (bm?.chapter != null && bm.chapter >= 0 && bm.chapter < parsed.chapters.length && bm.chapter !== idx) {
      idx = bm.chapter;
      drawSide();
      drawCh(false);
    }
    if (bm?.scrollTop != null) {
      requestAnimationFrame(() => { main.scrollTop = bm.scrollTop; });
    }
  };
  drawSide(); drawCh(true);
}

function buildInteractiveTableHelper(headers, allDataRows, opts = {}) {
  const { sheetName = 'Export', onStatus } = opts;
  let sortCol = -1;
  let sortDir = 0; // 0 = none, 1 = asc, -1 = desc
  let filterText = '';
  let filterCol = -1; // -1 = all
  let page = 0;
  const ROWS_PER_PAGE = 300;

  const bar = document.createElement('div');
  bar.className = 'sheet-toolbar';

  const colSel = document.createElement('select');
  colSel.className = 'select-input';
  colSel.innerHTML = '<option value="-1">All Columns</option>';
  headers.forEach((h, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = h || `Col ${i + 1}`;
    colSel.appendChild(o);
  });

  const qIn = document.createElement('input');
  qIn.type = 'text';
  qIn.className = 'text-input';
  qIn.placeholder = 'Filter rows...';
  qIn.style.minWidth = '180px';

  const countSpan = document.createElement('span');
  countSpan.style.cssText = 'font-size:12px;color:var(--text-muted);';

  const getProcessedRows = () => {
    const q = filterText.trim().toLowerCase();
    let list = [];
    for (let r = 0; r < allDataRows.length; r++) {
      const row = allDataRows[r];
      if (q) {
        if (filterCol >= 0) {
          if (!String(row[filterCol] ?? '').toLowerCase().includes(q)) continue;
        } else if (!row.some(c => String(c ?? '').toLowerCase().includes(q))) {
          continue;
        }
      }
      list.push({ origIdx: r, row });
    }
    if (sortCol >= 0 && sortDir !== 0) {
      list = [...list].sort((a, b) => {
        const av = String(a.row[sortCol] ?? '').trim();
        const bv = String(b.row[sortCol] ?? '').trim();
        const an = Number(av);
        const bn = Number(bv);
        if (av !== '' && bv !== '' && Number.isFinite(an) && Number.isFinite(bn)) {
          return (an - bn) * sortDir;
        }
        return av.localeCompare(bv, undefined, { numeric: true, sensitivity: 'base' }) * sortDir;
      });
    }
    return list;
  };

  const safeFormulaWrap = document.createElement('label');
  safeFormulaWrap.className = 'formula-safe-toggle';
  safeFormulaWrap.title = 'Prefix cells starting with = or formula syntax with a single quote (\') so Excel/LibreOffice will not execute them as formulas';
  const safeFormulaChk = document.createElement('input');
  safeFormulaChk.type = 'checkbox';
  safeFormulaChk.checked = true;
  const safeFormulaTxt = document.createElement('span');
  safeFormulaTxt.textContent = 'Neutralize formulas for Excel safety';
  safeFormulaWrap.appendChild(safeFormulaChk);
  safeFormulaWrap.appendChild(safeFormulaTxt);

  const exportCsvBtn = makeBtn('Export CSV', async () => {
    const processed = getProcessedRows().map(item => item.row);
    const outPath = await saveDialog({
      title: 'Export Table as CSV',
      defaultPath: `${sheetName}.csv`,
      filters: [{ name: 'CSV Files', extensions: ['csv'] }]
    });
    if (!outPath) return;
    await invoke('save_text_file', {
      filePath: outPath,
      text: exportTableToCsv([headers, ...processed], { neutralizeFormulas: safeFormulaChk.checked })
    });
    onStatus?.(`Exported ${processed.length} rows to CSV.`);
  });

  const exportJsonBtn = makeBtn('Export JSON', async () => {
    const processed = getProcessedRows().map(item => {
      const obj = {};
      headers.forEach((h, i) => { obj[h || `col_${i + 1}`] = item.row[i] ?? ''; });
      return obj;
    });
    const outPath = await saveDialog({
      title: 'Export Table as JSON',
      defaultPath: `${sheetName}.json`,
      filters: [{ name: 'JSON Files', extensions: ['json'] }]
    });
    if (!outPath) return;
    await invoke('save_text_file', { filePath: outPath, text: JSON.stringify(processed, null, 2) });
    onStatus?.(`Exported ${processed.length} rows to JSON.`);
  });

  const exportXlsxBtn = makeBtn('Export XLSX', async () => {
    const processed = getProcessedRows().map(item => item.row);
    const outPath = await saveDialog({
      title: 'Export Table as Excel (.xlsx)',
      defaultPath: `${sheetName}.xlsx`,
      filters: [{ name: 'Excel Workbook', extensions: ['xlsx'] }]
    });
    if (!outPath) return;
    const u8 = exportTableToXlsxBytes(sheetName, [headers, ...processed], { neutralizeFormulas: safeFormulaChk.checked });
    await invoke('save_binary_file', { filePath: outPath, base64Data: uint8ArrayToBase64(u8) });
    onStatus?.(`Exported ${processed.length} rows to XLSX.`);
  });

  const prevBtn = makeBtn('◀ Prev 300', () => { if (page > 0) { page--; draw(); } });
  const nextBtn = makeBtn('Next 300 ▶', () => { page++; draw(); });

  bar.appendChild(colSel);
  bar.appendChild(qIn);
  bar.appendChild(prevBtn);
  bar.appendChild(nextBtn);
  bar.appendChild(countSpan);
  bar.appendChild(safeFormulaWrap);
  bar.appendChild(exportCsvBtn);
  bar.appendChild(exportJsonBtn);
  bar.appendChild(exportXlsxBtn);

  const grid = document.createElement('div');
  grid.className = 'grid-scroll';

  const draw = () => {
    grid.innerHTML = '';
    const processed = getProcessedRows();
    const totalPages = Math.max(1, Math.ceil(processed.length / ROWS_PER_PAGE));
    if (page >= totalPages) page = totalPages - 1;
    const startIdx = page * ROWS_PER_PAGE;
    const pageRows = processed.slice(startIdx, startIdx + ROWS_PER_PAGE);
    prevBtn.disabled = page === 0;
    nextBtn.disabled = page + 1 >= totalPages;
    countSpan.textContent = `${processed.length ? startIdx + 1 : 0}-${startIdx + pageRows.length} of ${processed.length.toLocaleString()}`;

    const table = document.createElement('table');
    table.className = 'data-grid';
    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    htr.innerHTML = '<th class="row-num">#</th>';
    headers.forEach((h, c) => {
      const th = document.createElement('th');
      th.className = 'sortable';
      const arrow = sortCol === c ? (sortDir === 1 ? ' ▲' : ' ▼') : '';
      th.textContent = `${h || `Col ${c + 1}`}${arrow}`;
      th.title = 'Click to sort column';
      th.onclick = () => {
        if (sortCol !== c) { sortCol = c; sortDir = 1; }
        else if (sortDir === 1) sortDir = -1;
        else { sortCol = -1; sortDir = 0; }
        page = 0;
        draw();
      };
      htr.appendChild(th);
    });
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    const frag = document.createDocumentFragment();
    for (const item of pageRows) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td class="row-num">${item.origIdx + 1}</td>`;
      for (let c = 0; c < headers.length; c++) {
        const td = document.createElement('td');
        const val = item.row[c] ?? '';
        td.textContent = String(val);
        if (val === '#REF!') td.className = 'cell-ref-err';
        tr.appendChild(td);
      }
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
    table.appendChild(tbody);
    grid.appendChild(table);
  };

  colSel.onchange = () => { filterCol = Number(colSel.value); page = 0; draw(); };
  qIn.oninput = () => { filterText = qIn.value; page = 0; draw(); };
  draw();

  return {
    bar,
    grid,
    setExternalFilter: (q) => {
      filterText = q || '';
      qIn.value = filterText;
      page = 0;
      draw();
    }
  };
}

function renderSpreadsheet(parsed) {
  let active = 0;
  const container = document.createElement('div');
  container.className = 'sheet-container';
  const tabs = document.createElement('div');
  tabs.className = 'sheet-tabs';
  const bodyHost = document.createElement('div');
  bodyHost.style.cssText = 'flex:1;display:flex;flex-direction:column;min-height:0;';
  els.findBox.style.display = 'flex';
  let activeTableCtrl = null;
  state.searchCtrl = {
    onQuery: (q) => { activeTableCtrl?.setExternalFilter(q); },
    onNext: () => {},
    onPrev: () => {}
  };

  function drawTabs() {
    tabs.innerHTML = '';
    parsed.sheets.forEach((s, i) => {
      const t = document.createElement('button');
      t.className = `sheet-tab${i === active ? ' active' : ''}`;
      t.textContent = `${s.name} (${s.totalRows.toLocaleString()})`;
      t.onclick = () => { active = i; drawTabs(); drawSheet(); };
      tabs.appendChild(t);
    });
  }
  function drawSheet() {
    const sh = parsed.sheets[active];
    bodyHost.innerHTML = '';
    els.subbarLeft.innerHTML = '';
    const rows = sh.rows || [];
    if (!rows.length) {
      els.subbarLeft.textContent = `Sheet: ${sh.name} • 0 rows`;
      bodyHost.innerHTML = '<div style="padding:24px;color:#8b949e;">Empty sheet</div>';
      return;
    }
    const cols = Math.max(...rows.slice(0, 100).map(r => r.length), 1);
    const headers = Array.from({ length: cols }, (_, c) => String(rows[0][c] || `Col ${c + 1}`));
    const dataRows = rows.slice(1);
    els.subbarLeft.textContent = `Sheet: ${sh.name} • ${dataRows.length.toLocaleString()} data rows${sh.totalRows > rows.length ? ` (capped from ${sh.totalRows.toLocaleString()})` : ''}`;

    activeTableCtrl = buildInteractiveTableHelper(headers, dataRows, {
      sheetName: sh.name,
      onStatus: (msg) => { els.statusLeft.textContent = msg; }
    });
    if (state.findQuery) activeTableCtrl.setExternalFilter(state.findQuery);
    bodyHost.appendChild(activeTableCtrl.bar);
    bodyHost.appendChild(activeTableCtrl.grid);
    state.activeScrollEl = activeTableCtrl.grid;
  }
  container.appendChild(tabs);
  if (parsed.recovered) {
    container.appendChild(
      createDismissibleBanner(
        parsed.recoveryWarning || 'Partial Recovery Mode: This spreadsheet had damaged XML/structure. Showing salvaged rows.'
      )
    );
  }
  container.appendChild(bodyHost);
  els.viewerHost.appendChild(container);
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
  const pdfMainCol = document.createElement('div');
  pdfMainCol.style.cssText = 'flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;';
  const pdfTopbar = document.createElement('div');
  pdfTopbar.className = 'pdf-canvas-topbar';
  const stage = document.createElement('div');
  stage.className = 'pdf-canvas-area';
  stage.tabIndex = 0;
  pdfMainCol.appendChild(pdfTopbar);
  pdfMainCol.appendChild(stage);
  wrap.appendChild(pdfMainCol);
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
      pdfRedoStack: [],
      currentBytes: null,
      scale: null,
      annotationsLoaded: false,
      pdfPassword: null
    };
  }
  const pdfDraft = activeTab?.pdfDraft || { textAnnotations: [], hlAnnotations: [], pencilAnnotations: [], pdfUndoStack: [], pdfRedoStack: [], currentBytes: null, scale: null, annotationsLoaded: false, pdfPassword: null };
  pdfDraft.pencilAnnotations = pdfDraft.pencilAnnotations || [];
  pdfDraft.pdfRedoStack = pdfDraft.pdfRedoStack || [];
  let currentBytes = pdfDraft.currentBytes || resp?.rawBytes || null;
  if (currentBytes && !pdfDraft.currentBytes) pdfDraft.currentBytes = currentBytes;
  let pdfDoc = null;

  async function openPdfWithPrompt(buildSource) {
    let pw = pdfDraft.pdfPassword || null;
    let errHint = '';
    while (true) {
      try {
        const src = buildSource();
        src.isEvalSupported = false;
        if (pw !== null) src.password = pw;
        const doc = await pdfjsLib.getDocument(src).promise;
        pdfDraft.pdfPassword = pw;
        return doc;
      } catch (err) {
        const isPwErr = err?.name === 'PasswordException' || /password/i.test(String(err?.message || ''));
        if (!isPwErr) throw err;
        errHint = err?.code === 2 ? 'Incorrect password. Please try again.' : '';
        pw = await promptPasswordModal(
          `Unlock PDF — ${meta.name}`,
          'This PDF is encrypted. Enter its password to decrypt in memory (never saved to disk).',
          errHint
        );
        if (pw === null) return null;
      }
    }
  }

  try {
    if (currentBytes) {
      pdfDoc = await openPdfWithPrompt(() => ({ data: currentBytes.slice() }));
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
      pdfDoc = await openPdfWithPrompt(() => ({
        length: meta.size,
        range: transport,
        rangeChunkSize: chunkSz
      }));
    } else {
      const rawBuf = await invoke('read_file_bytes', {
        filePath: reqPath,
        archiveEntry: reqEntry,
        offset: null,
        length: null
      });
      currentBytes = new Uint8Array(rawBuf);
      pdfDraft.currentBytes = currentBytes;
      state.rawBytes = currentBytes;
      if (activeTab) activeTab.rawBytes = currentBytes;
      pdfDoc = await openPdfWithPrompt(() => ({ data: currentBytes.slice() }));
    }
  } catch (err) {
    els.viewerHost.innerHTML = `<div class="reader-scroll"><div class="info-card" style="max-width:640px;margin:40px auto;border-color:#ef4444;"><h3 style="color:#fca5a5;">Unable to read PDF</h3><p>${escapeHtml(err?.message || 'This PDF file appears to be corrupted or uses an unsupported cipher.')}</p></div></div>`;
    els.statusLeft.textContent = 'Error opening PDF';
    return;
  }

  if (!pdfDoc) {
    els.viewerHost.innerHTML = '';
    const cardWrap = document.createElement('div');
    cardWrap.className = 'reader-scroll';
    const card = document.createElement('div');
    card.className = 'info-card';
    card.style.cssText = 'max-width:520px;margin:40px auto;';
    card.innerHTML = '<h3>Password-Protected PDF</h3><p>Decryption cancelled. Enter the document password to view this PDF offline in memory.</p>';
    const unlockBtn = makeBtn('Enter Password', () => {
      els.viewerHost.innerHTML = '';
      renderPdf(meta, resp);
    });
    unlockBtn.classList.add('btn-primary');
    card.appendChild(unlockBtn);
    cardWrap.appendChild(card);
    els.viewerHost.appendChild(cardWrap);
    els.statusLeft.textContent = 'Encrypted PDF locked';
    return;
  }

  if (!pdfDraft.annotationsLoaded && !reqEntry && meta.path && !meta.path.includes('::')) {
    pdfDraft.annotationsLoaded = true;
    try {
      const savedAnns = await invoke('load_file_annotations', { filePath: meta.path });
      if (Array.isArray(savedAnns?.textNotes)) pdfDraft.textAnnotations.push(...savedAnns.textNotes);
      if (Array.isArray(savedAnns?.hlAnnotations)) pdfDraft.hlAnnotations.push(...savedAnns.hlAnnotations);
      if (Array.isArray(savedAnns?.pencilStrokes)) pdfDraft.pencilAnnotations.push(...savedAnns.pencilStrokes);
    } catch {}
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
  const pdfRedoStack = pdfDraft.pdfRedoStack;

  const snapshotPdfState = () => ({
    texts: textAnnotations.map(a => ({ ...a })),
    hls: hlAnnotations.map(h => ({ ...h })),
    pencils: pencilAnnotations.map(s => ({ ...s, points: s.points.map(pt => ({ ...pt })) }))
  });

  const pushPdfUndo = (customSnap = null) => {
    pdfUndoStack.push(customSnap || snapshotPdfState());
    if (pdfUndoStack.length > 80) pdfUndoStack.shift();
    pdfRedoStack.length = 0;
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

  const applyPdfSnapshot = (snap) => {
    textAnnotations.length = 0;
    textAnnotations.push(...snap.texts);
    hlAnnotations.length = 0;
    hlAnnotations.push(...snap.hls);
    pencilAnnotations.length = 0;
    if (snap.pencils) pencilAnnotations.push(...snap.pencils);
    setDirty(textAnnotations.length > 0 || hlAnnotations.length > 0 || pencilAnnotations.length > 0);
    refreshOverlaysOnCards();
    drawControls();
  };

  const undoPdf = () => {
    const prev = pdfUndoStack.pop();
    if (!prev) {
      els.statusLeft.textContent = 'Nothing to undo.';
      return;
    }
    pdfRedoStack.push(snapshotPdfState());
    if (pdfRedoStack.length > 80) pdfRedoStack.shift();
    applyPdfSnapshot(prev);
    els.statusLeft.textContent = 'Undid last PDF edit.';
  };

  const redoPdf = () => {
    const next = pdfRedoStack.pop();
    if (!next) {
      els.statusLeft.textContent = 'Nothing to redo.';
      return;
    }
    pdfUndoStack.push(snapshotPdfState());
    if (pdfUndoStack.length > 80) pdfUndoStack.shift();
    applyPdfSnapshot(next);
    els.statusLeft.textContent = 'Redid PDF edit.';
  };
  state.undoFn = undoPdf;
  state.redoFn = redoPdf;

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

  const getCurrentPdfPage = () => {
    const wraps = stage.querySelectorAll('.pdf-page-wrap');
    const mid = stage.scrollTop + stage.clientHeight * 0.35;
    for (const w of wraps) {
      if (w.offsetTop + w.offsetHeight >= mid) return Number(w.dataset.pageNum) || 1;
    }
    return 1;
  };

  let ocrPaneEl = null;
  function showPdfOcrPane(pageNum, ocrRes) {
    if (ocrPaneEl) ocrPaneEl.remove();
    wrap.classList.add('ocr-split');
    stage.style.flex = '1';
    ocrPaneEl = document.createElement('div');
    ocrPaneEl.className = 'ocr-pane';
    const head = document.createElement('div');
    head.className = 'ocr-pane-head';
    head.innerHTML = `<span>Offline OCR — Page ${pageNum} (${Math.round(ocrRes.confidence || 0)}% conf)</span>`;
    const acts = document.createElement('div');
    acts.style.cssText = 'display:flex;gap:6px;';
    const copyBtn = makeBtn('Copy Text', async () => {
      await navigator.clipboard.writeText(ocrRes.text || '');
      copyBtn.textContent = 'Copied!';
      setTimeout(() => { copyBtn.textContent = 'Copy Text'; }, 1000);
    });
    const closeBtn = makeBtn('×', () => {
      ocrPaneEl?.remove();
      ocrPaneEl = null;
      wrap.classList.remove('ocr-split');
    });
    acts.appendChild(copyBtn);
    acts.appendChild(closeBtn);
    head.appendChild(acts);

    const ta = document.createElement('textarea');
    ta.className = 'ocr-textarea';
    ta.readOnly = true;
    ta.value = ocrRes.text || '(No text detected on this page)';
    ocrPaneEl.appendChild(head);
    ocrPaneEl.appendChild(ta);
    wrap.appendChild(ocrPaneEl);
  }

  async function runPdfPageOcr(pageNum, btn) {
    const prevTxt = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'OCR...'; }
    els.statusLeft.textContent = `Running 100% offline Tesseract OCR on page ${pageNum}...`;
    try {
      if (ensurePageRenderedFn) await ensurePageRenderedFn(pageNum);
      const pWrap = stage.querySelector(`.pdf-page-wrap[data-page-num="${pageNum}"]`);
      const card = pWrap?.querySelector('.pdf-page-card');
      const canvas = card?.querySelector('canvas');
      if (!card || !canvas || !canvas.width) throw new Error('Page canvas not ready');
      const res = await runLocalOcr(canvas);
      card.querySelector('.ocr-overlay-layer')?.remove();
      const layer = document.createElement('div');
      layer.className = 'ocr-overlay-layer';
      const cw = canvas.width;
      const ch = canvas.height;
      for (const w of res.words || []) {
        if (!w.bbox || !w.text) continue;
        const span = document.createElement('span');
        span.className = 'ocr-word-box';
        span.textContent = `${w.text} `;
        span.style.left = `${(w.bbox.x0 / cw) * 100}%`;
        span.style.top = `${(w.bbox.y0 / ch) * 100}%`;
        span.style.width = `${Math.max(1, ((w.bbox.x1 - w.bbox.x0) / cw) * 100)}%`;
        span.style.height = `${Math.max(1, ((w.bbox.y1 - w.bbox.y0) / ch) * 100)}%`;
        layer.appendChild(span);
      }
      card.appendChild(layer);
      showPdfOcrPane(pageNum, res);
      els.statusLeft.textContent = `Offline OCR complete for page ${pageNum} (${(res.words || []).length} words extracted).`;
    } catch (err) {
      els.statusLeft.textContent = `OCR failed: ${err?.message || err}`;
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = prevTxt || 'Extract Text (OCR)'; }
    }
  }

  let pdfUndoBtnRef = null;
  let pdfRedoBtnRef = null;
  const syncPdfUndoState = () => {
    if (pdfUndoBtnRef) pdfUndoBtnRef.disabled = pdfUndoStack.length === 0;
    if (pdfRedoBtnRef) pdfRedoBtnRef.disabled = pdfRedoStack.length === 0;
    if (stage.__syncNoteToolbar) stage.__syncNoteToolbar();
  };

  const drawControls = () => {
    // 1) PDF Canvas Header Bar directly above the PDF viewport (page counter, zoom, pan, OCR)
    pdfTopbar.innerHTML = '';
    const leftTop = document.createElement('div');
    leftTop.className = 'pdf-canvas-topbar-group';
    const pgBadge = document.createElement('span');
    pgBadge.className = 'pdf-canvas-page-badge';
    pgBadge.id = 'pdfCanvasPageBadge';
    pgBadge.textContent = textMode ? `Text View • ${pdfDoc.numPages} pg` : `Page ${getCurrentPdfPage()} of ${pdfDoc.numPages}`;
    leftTop.appendChild(pgBadge);

    leftTop.appendChild(makeBtn('−', () => {
      if (textMode) applyDefaultTextZoom(state.readerTextZoom - 0.12);
      else scheduleZoomRender(scale - 0.2, 0);
    }));
    const resetPctBtn = makeBtn(textMode ? `${Math.round(state.readerTextZoom * 100)}%` : `${Math.round(scale * 100)}%`, () => {
      if (textMode) applyDefaultTextZoom(1.0);
      else scheduleZoomRender(1.25, 0);
    });
    resetPctBtn.title = 'Reset zoom';
    leftTop.appendChild(resetPctBtn);
    leftTop.appendChild(makeBtn('+', () => {
      if (textMode) applyDefaultTextZoom(state.readerTextZoom + 0.12);
      else scheduleZoomRender(scale + 0.2, 0);
    }));

    if (!textMode) {
      const panBtn = makeBtn(panMode ? 'Pan: ON' : 'Pan / Move', () => {
        panMode = !panMode;
        if (panMode) {
          addTextMode = false;
          pencilMode = false;
          eraserMode = false;
          hideEraserDomCursor();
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
      leftTop.appendChild(panBtn);
    }

    pdfTopbar.appendChild(leftTop);

    // 2) Main Sub-Toolbar: clean Reading Mode OR strict single-row Editing Bar
    els.subbarLeft.innerHTML = '';

    if (!state.editMode) {
      els.subbarLeft.appendChild(makeBtn(textMode ? 'View Pages' : 'Text & Sections', () => {
        textMode = !textMode;
        addTextMode = false;
        panMode = false;
        stage.classList.remove('pan-mode');
        drawControls();
        renderPages();
      }));
      if (!textMode) {
        const ocrVisibleBtn = makeBtn('OCR Page', async () => {
          const curPg = getCurrentPdfPage();
          await runPdfPageOcr(curPg, ocrVisibleBtn);
        });
        els.subbarLeft.appendChild(ocrVisibleBtn);
      }
      return;
    }

    if (textMode) {
      els.subbarLeft.appendChild(makeBtn('View Pages', () => {
        textMode = false;
        drawControls();
        renderPages();
      }));
      return;
    }

    if (state.editMode && !textMode) {
      const undoBtn = makeBtn('Undo (Ctrl+Z)', undoPdf);
      undoBtn.disabled = pdfUndoStack.length === 0;
      pdfUndoBtnRef = undoBtn;
      els.subbarLeft.appendChild(undoBtn);

      const redoBtn = makeBtn('Redo (Ctrl+Y)', redoPdf);
      redoBtn.disabled = pdfRedoStack.length === 0;
      pdfRedoBtnRef = redoBtn;
      els.subbarLeft.appendChild(redoBtn);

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

      const richCtrls = buildRichTextToolbarControls({
        container: els.subbarLeft,
        makeBtn,
        getActiveNote: () => activeNote,
        getDefaults: () => ({ fontSize: nextFontSize, color: nextTextColor, bg: nextTextBg, bold: nextBold, italic: nextItalic }),
        setDefaults: (patch) => {
          if (patch.fontSize !== undefined) nextFontSize = patch.fontSize;
          if (patch.color !== undefined) nextTextColor = patch.color;
          if (patch.bg !== undefined) nextTextBg = patch.bg;
          if (patch.bold !== undefined) nextBold = patch.bold;
          if (patch.italic !== undefined) nextItalic = patch.italic;
        },
        pushUndo: () => pushPdfUndo(),
        getFontScale: () => scale,
        setDirty,
        onAfterBoxStyle: () => syncPdfUndoState()
      });
      stage.__syncNoteToolbar = richCtrls.syncToolbar;

      const pencilBtn = makeBtn(pencilMode ? 'Drawing (Pencil)' : 'Draw: Pencil', () => {
        pencilMode = !pencilMode;
        if (pencilMode) {
          eraserMode = false;
          hideEraserDomCursor();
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
        } else {
          hideEraserDomCursor();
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
      if (eraserMode) els.subbarLeft.appendChild(buildEraserSizeControl());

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
      pushPdfUndo(prevSnapshot);
      setDirty(textAnnotations.length > 0 || hlAnnotations.length > 0 || pencilAnnotations.length > 0);
      syncPdfUndoState();
      sel.removeAllRanges();
      if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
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
    setRichNoteContent(editable, ann, scale);
    editable.addEventListener('focus', () => { selectNote(ann, note, editable); });
    let noteTypedAt = 0;
    editable.addEventListener('beforeinput', () => {
      const now = Date.now();
      if (now - noteTypedAt > 700) {
        pushPdfUndo();
        noteTypedAt = now;
        syncPdfUndoState();
      }
    });
    editable.oninput = () => {
      ann.html = sanitizeNoteHtml(editable.innerHTML);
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
      syncPdfUndoState();
    };

    if (state.editMode) {
      note.appendChild(delBtn);
      attachNoteBoxInteractions({
        note,
        editable,
        delBtn,
        ann,
        containerEl: card,
        selectNote,
        pushUndo: (phase, snap) => (phase === 'snapshot' ? snapshotPdfState() : pushPdfUndo(snap)),
        onCommit: () => syncPdfUndoState(),
        setDirty,
        getFontScale: () => scale
      });
    }
    note.appendChild(editable);
    card.appendChild(note);
    return { note, editable };
  }

  async function savePdf(opt = false) {
    const isObj = opt && typeof opt === 'object';
    const exportCopy = isObj ? Boolean(opt.exportCopy) : Boolean(opt);
    const overwriteOriginal = isObj ? Boolean(opt.overwriteOriginal) : false;
    const canTrackLocal = !reqEntry && meta.path && !meta.path.includes('::');

    // Default Save (Ctrl+S): store annotations non-destructively without touching original file
    if (!exportCopy && !overwriteOriginal && canTrackLocal) {
      await invoke('save_file_annotations', {
        filePath: meta.path,
        annotations: {
          textNotes: textAnnotations,
          pencilStrokes: pencilAnnotations,
          hlAnnotations,
          editedText: null
        }
      });
      setDirty(false);
      els.statusLeft.textContent = 'Saved annotations safely to local store (original PDF unchanged). Use Save Copy / Export to bake into a new file.';
      return true;
    }

    let targetPath = null;
    if (overwriteOriginal && canTrackLocal) {
      const ok = await confirmOverwriteModal(
        'Overwrite Original PDF?',
        `This will permanently bake your highlights, text notes, and pencil strokes directly into "${meta.name}" on disk.`
      );
      if (!ok) return false;
      targetPath = meta.path;
    } else {
      const basePdf = (meta.name || 'document.pdf').replace(/\.pdf$/i, '');
      targetPath = await saveDialog({
        title: 'Save Annotated Copy (.pdf)',
        defaultPath: `${basePdf}_annotated.pdf`,
        filters: [{ name: 'PDF Document (*.pdf)', extensions: ['pdf'] }]
      });
      if (!targetPath) return false;
      if (canTrackLocal && targetPath === meta.path) {
        const ok = await confirmOverwriteModal(
          'Overwrite Original PDF?',
          `"${meta.name}" is the original file on disk. Do you really want to overwrite it directly?`
        );
        if (!ok) return false;
      }
    }

    if (!currentBytes && canTrackLocal) {
      const rawBuf = await invoke('read_file_bytes', {
        filePath: reqPath,
        archiveEntry: reqEntry,
        offset: null,
        length: null
      });
      currentBytes = new Uint8Array(rawBuf);
    }
    if (!currentBytes) throw new Error('PDF bytes unavailable for export');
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

    if (canTrackLocal && targetPath === meta.path) {
      await invoke('save_file_annotations', {
        filePath: meta.path,
        annotations: { textNotes: [], pencilStrokes: [], hlAnnotations: [], editedText: null }
      });
      currentBytes = new Uint8Array(savedBytes);
      pdfDraft.currentBytes = currentBytes;
      textAnnotations.length = 0;
      hlAnnotations.length = 0;
      pencilAnnotations.length = 0;
      pdfUndoStack.length = 0;
      addTextMode = false;
      pencilMode = false;
      eraserMode = false;
      pdfDoc = await pdfjsLib.getDocument({ data: currentBytes.slice(), isEvalSupported: false }).promise;
      drawControls();
      await renderPages();
    } else if (canTrackLocal) {
      await invoke('save_file_annotations', {
        filePath: meta.path,
        annotations: {
          textNotes: textAnnotations,
          pencilStrokes: pencilAnnotations,
          hlAnnotations,
          editedText: null
        }
      });
    }
    setDirty(false);
    els.statusLeft.textContent = `Exported annotated PDF to ${targetPath}`;
    return true;
  }

  state.pdfState = {
    savePdfFn: savePdf,
    saveCopyFn: () => savePdf({ exportCopy: true }),
    applyHighlightFromSelection: applyPdfSelectionHighlight,
    setEditMode: (isEditing) => {
      if (!stage.isConnected) return false;
      addTextMode = false;
      pencilMode = false;
      eraserMode = false;
      state.activeHlColor = null;
      hideEraserDomCursor();
      panMode = !isEditing;
      stage.classList.toggle('pan-mode', panMode);
      for (const card of stage.querySelectorAll('.pdf-page-card')) {
        card.classList.remove('add-text-cursor', 'pencil-cursor', 'eraser-cursor');
      }
      refreshOverlaysOnCards();
      drawControls();
      return true;
    }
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
                pushPdfUndo(preErase);
                setDirty(textAnnotations.length > 0 || hlAnnotations.length > 0 || pencilAnnotations.length > 0);
                syncPdfUndoState();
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
          pushPdfUndo(preStroke);
          pencilAnnotations.push(stroke);
          setDirty(true);
          syncPdfUndoState();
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
        addTextMode = false;
        for (const c of stage.querySelectorAll('.pdf-page-card')) {
          c.classList.remove('add-text-cursor');
        }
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
      if (p === 1) {
        renderSinglePage(1, pWrap, card, canvas, textLayerDiv);
      }
      pageObserver.observe(pWrap);
    }
  }

  drawControls();
  await renderPages();
  if (!textMode && state.readingState?.progress) {
    const prog = state.readingState.progress;
    requestAnimationFrame(() => {
      if (prog.scrollTop != null) stage.scrollTop = prog.scrollTop;
      else if (prog.page && prog.page >= 1 && prog.page <= pdfDoc.numPages) {
        const el = stage.querySelector(`.pdf-page-wrap[data-page-num="${prog.page}"]`);
        if (el) el.scrollIntoView({ behavior: 'auto', block: 'start' });
      }
    });
  }
  stage.addEventListener('scroll', () => {
    const b = pdfTopbar.querySelector('#pdfCanvasPageBadge');
    if (b && !textMode) b.textContent = `Page ${getCurrentPdfPage()} of ${pdfDoc.numPages}`;
  }, { passive: true });
  bindScrollProgressTracker(stage, () => ({ page: getCurrentPdfPage() }));
  state.jumpPositionFn = (bm) => {
    if (bm?.page && bm.page >= 1 && bm.page <= pdfDoc.numPages) {
      const el = stage.querySelector(`.pdf-page-wrap[data-page-num="${bm.page}"]`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (bm?.scrollTop != null) {
      stage.scrollTop = bm.scrollTop;
    }
  };
}

/* ---------- SQLITE / PARQUET / ARCHIVE / MEDIA / BINARY / HEX / INFO ---------- */
async function renderSqlite(resp) {
  const SQL = await initSqlJs({ locateFile: () => '/sql-wasm.wasm' });
  const db = new SQL.Database(resp.rawBytes);
  const tRes = db.exec("SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name;");
  const tableRows = tRes.length ? tRes[0].values : [];
  const tables = tableRows.map(v => v[0]);

  const split = document.createElement('div'); split.className = 'split-view';
  const sidebar = document.createElement('div'); sidebar.className = 'sidebar';
  const right = document.createElement('div'); right.className = 'sheet-container';
  const qBar = document.createElement('div');
  qBar.style.cssText = 'display:flex;gap:8px;padding:10px;border-bottom:1px solid var(--border);background:var(--bg-elevated);flex-wrap:wrap;';
  const sqlIn = document.createElement('input');
  sqlIn.className = 'text-input';
  sqlIn.style.cssText = 'flex:1;min-width:220px;font-family:var(--mono);';
  sqlIn.value = tables[0] ? `SELECT * FROM "${tables[0]}" LIMIT 500;` : 'SELECT name, sql FROM sqlite_master;';
  const runBtn = makeBtn('Run SQL', () => runQ(sqlIn.value));
  runBtn.classList.add('btn-primary');
  const schemaBtn = makeBtn('Inspect Schema', () => {
    if (!activeTable) {
      runQ("SELECT name, type, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%';");
      return;
    }
    const safeName = activeTable.replace(/"/g, '""');
    runQ(`PRAGMA table_info("${safeName}");`, `Schema for ${activeTable}`);
  });
  qBar.appendChild(sqlIn); qBar.appendChild(runBtn); qBar.appendChild(schemaBtn);
  const resultHost = document.createElement('div');
  resultHost.style.cssText = 'flex:1;display:flex;flex-direction:column;min-height:0;';
  right.appendChild(qBar); right.appendChild(resultHost);
  split.appendChild(sidebar); split.appendChild(right);
  els.viewerHost.appendChild(split);

  let activeTable = tables[0] || null;
  function drawSide() {
    sidebar.innerHTML = '<div style="font-size:11px;color:#8b949e;padding:4px 8px;">TABLES &amp; VIEWS</div>';
    for (const [t, typ] of tableRows) {
      let cnt = '?';
      try { cnt = db.exec(`SELECT COUNT(*) FROM "${t.replace(/"/g, '""')}";`)[0].values[0][0]; } catch {}
      const it = document.createElement('div');
      it.className = `sidebar-item${t === activeTable ? ' active' : ''}`;
      it.innerHTML = `<span>${escapeHtml(t)} <small style="opacity:.6">(${escapeHtml(typ)})</small></span><span class="format-chip">${cnt}</span>`;
      it.onclick = () => {
        activeTable = t;
        sqlIn.value = `SELECT * FROM "${t.replace(/"/g, '""')}" LIMIT 500;`;
        drawSide();
        runQ(sqlIn.value);
      };
      sidebar.appendChild(it);
    }
  }
  function runQ(sql, headingNote = '') {
    resultHost.innerHTML = '';
    try {
      const trimmed = String(sql || '').trim();
      const singleStmt = trimmed.replace(/;\s*$/, '');
      if (
        !/^(select|pragma|with|explain)\b/i.test(singleStmt) ||
        singleStmt.includes(';') ||
        /\b(insert|update|delete|drop|alter|create|attach|detach|replace|vacuum|reindex)\b/i.test(singleStmt)
      ) {
        resultHost.innerHTML = '<div style="padding:20px;color:#fcd34d;">Read-only SQLite browser: only a single SELECT, PRAGMA, WITH, or EXPLAIN statement is permitted (stacked queries and write/DDL keywords are blocked).</div>';
        return;
      }
      const res = db.exec(trimmed);
      if (!res.length) { resultHost.innerHTML = '<div style="padding:20px;color:#8b949e;">0 rows returned.</div>'; return; }
      const { columns, values } = res[0];
      const rowsStr = values.map(r => r.map(v => (v === null ? 'NULL' : String(v))));
      const tbl = buildInteractiveTableHelper(columns, rowsStr, {
        sheetName: activeTable || 'sqlite_query',
        onStatus: (msg) => { els.statusLeft.textContent = msg; }
      });
      if (headingNote) {
        resultHost.appendChild(createDismissibleBanner(headingNote));
      }
      resultHost.appendChild(tbl.bar);
      resultHost.appendChild(tbl.grid);
      state.activeScrollEl = tbl.grid;
    } catch (e) {
      resultHost.innerHTML = `<div style="padding:20px;color:#fca5a5;">${escapeHtml(e.message)}</div>`;
    }
  }
  drawSide(); runQ(sqlIn.value);
}

async function renderParquet(meta) {
  let data;
  try {
    data = await invoke('inspect_parquet', { filePath: meta.path });
  } catch (err) {
    els.viewerHost.innerHTML = `<div class="reader-scroll"><div class="info-card" style="max-width:640px;margin:40px auto;"><h3>Unable to inspect Parquet file</h3><p>${escapeHtml(String(err))}</p></div></div>`;
    return;
  }

  let viewTab = data.previewRows && data.previewRows.length > 0 ? 'preview' : 'schema';
  const container = document.createElement('div');
  container.className = 'sheet-container';
  const tabs = document.createElement('div');
  tabs.className = 'sheet-tabs';
  const host = document.createElement('div');
  host.style.cssText = 'flex:1;display:flex;flex-direction:column;min-height:0;';

  const draw = () => {
    tabs.innerHTML = '';
    host.innerHTML = '';
    els.subbarLeft.textContent = `Parquet v${data.version} • ${data.numRows.toLocaleString()} total rows • ${data.columns.length} columns • ${data.rowGroups.length} row group(s)`;

    const mkTab = (id, lbl) => {
      const b = document.createElement('button');
      b.className = `sheet-tab${viewTab === id ? ' active' : ''}`;
      b.textContent = lbl;
      b.onclick = () => { viewTab = id; draw(); };
      tabs.appendChild(b);
    };
    mkTab('preview', `Preview Rows (${(data.previewRows || []).length})`);
    mkTab('schema', `Schema (${data.columns.length})`);
    mkTab('groups', `Row Groups (${data.rowGroups.length})`);

    if (data.previewNote) {
      host.appendChild(createDismissibleBanner(data.previewNote));
    }

    if (viewTab === 'preview') {
      if (!data.previewRows || data.previewRows.length === 0) {
        host.innerHTML += '<div style="padding:24px;color:var(--text-muted);">No decoded preview rows available for this encoding/compression; switch to the <strong>Schema</strong> tab to inspect all columns and types.</div>';
        return;
      }
      const tbl = buildInteractiveTableHelper(data.previewHeaders, data.previewRows, {
        sheetName: meta.name.replace(/\.parquet$/i, ''),
        onStatus: (msg) => { els.statusLeft.textContent = msg; }
      });
      host.appendChild(tbl.bar);
      host.appendChild(tbl.grid);
      state.activeScrollEl = tbl.grid;
      return;
    }

    if (viewTab === 'schema') {
      const schemaRows = data.columns.map(c => [
        c.path || c.name,
        c.physicalType,
        c.logicalType,
        c.repetition,
        c.codec,
        formatBytes(c.compressedSize),
        formatBytes(c.uncompressedSize)
      ]);
      const tbl = buildInteractiveTableHelper(
        ['Column', 'Physical Type', 'Logical Type', 'Repetition', 'Codec', 'Compressed', 'Uncompressed'],
        schemaRows,
        { sheetName: `${meta.name}_schema`, onStatus: (msg) => { els.statusLeft.textContent = msg; } }
      );
      host.appendChild(tbl.bar);
      host.appendChild(tbl.grid);
      state.activeScrollEl = tbl.grid;
      return;
    }

    const rgRows = data.rowGroups.map(g => [
      String(g.index),
      g.numRows.toLocaleString(),
      formatBytes(g.totalByteSize),
      data.createdBy || '—'
    ]);
    const tbl = buildInteractiveTableHelper(
      ['Row Group #', 'Rows', 'Total Byte Size', 'Created By'],
      rgRows,
      { sheetName: `${meta.name}_rowgroups`, onStatus: (msg) => { els.statusLeft.textContent = msg; } }
    );
    host.appendChild(tbl.bar);
    host.appendChild(tbl.grid);
    state.activeScrollEl = tbl.grid;
  };

  container.appendChild(tabs);
  container.appendChild(host);
  els.viewerHost.appendChild(container);
  draw();
}

function isComicImageEntry(entry) {
  if (!entry || entry.dir) return false;
  const p = String(entry.path || '');
  const base = p.split('/').pop() || '';
  if (p.startsWith('__MACOSX/') || base.startsWith('._')) return false;
  return /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(p);
}

function comicImageMime(path) {
  const lower = String(path || '').toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.avif')) return 'image/avif';
  return 'image/jpeg';
}

function renderComic(meta, parsed) {
  const pages = (parsed.entries || [])
    .filter(isComicImageEntry)
    .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));

  if (pages.length === 0) {
    els.subbarLeft.textContent = 'No supported comic page images found — showing archive entries';
    renderArchive(meta, parsed);
    return;
  }

  const archiveFile = state.archiveParent || meta.path;
  const savedComic = !state.archiveEntry ? state.readingState?.progress : null;
  let layout = (savedComic?.layout === 'single' || savedComic?.layout === 'double' || savedComic?.layout === 'strip') ? savedComic.layout : 'strip';
  let rtl = false;
  let pageIdx = (savedComic?.page != null && savedComic.page >= 1 && savedComic.page <= pages.length) ? savedComic.page - 1 : 0;
  let zoomMode = 'fit-width'; // 'fit-width' | 'fit-page' | 'custom'
  let zoomPct = 100;
  let renderSeq = 0;
  let obs = null;
  const blobCache = new Map(); // pageIndex -> { url, w, h }
  const inflight = new Map();

  const cleanupUrls = () => {
    for (const item of blobCache.values()) {
      if (item?.url) URL.revokeObjectURL(item.url);
    }
    blobCache.clear();
    inflight.clear();
  };

  const stage = document.createElement('div');
  stage.className = 'comic-stage';
  stage.tabIndex = 0;
  els.viewerHost.appendChild(stage);
  state.activeScrollEl = stage;

  const observerCleanup = new MutationObserver(() => {
    if (!stage.isConnected) {
      if (obs) { obs.disconnect(); obs = null; }
      cleanupUrls();
      observerCleanup.disconnect();
    }
  });
  observerCleanup.observe(els.viewerHost, { childList: true });

  const loadPageBlob = async (idx) => {
    if (blobCache.has(idx)) return blobCache.get(idx);
    if (inflight.has(idx)) return inflight.get(idx);
    const p = pages[idx];
    const prom = (async () => {
      const rawBuf = await invoke('read_file_bytes', {
        filePath: archiveFile,
        archiveEntry: p.path,
        offset: null,
        length: null
      });
      if (!stage.isConnected) return null;
      const url = URL.createObjectURL(new Blob([new Uint8Array(rawBuf)], { type: comicImageMime(p.path) }));
      const dims = await new Promise((resolve) => {
        const probe = new Image();
        probe.onload = () => resolve({ w: probe.naturalWidth || 900, h: probe.naturalHeight || 1300 });
        probe.onerror = () => resolve({ w: 900, h: 1300 });
        probe.src = url;
      });
      if (!stage.isConnected) {
        URL.revokeObjectURL(url);
        return null;
      }
      const val = { url, w: dims.w, h: dims.h };
      blobCache.set(idx, val);
      return val;
    })();
    inflight.set(idx, prom);
    try {
      return await prom;
    } finally {
      inflight.delete(idx);
    }
  };

  const computePageDisplayWidth = (natW, natH) => {
    const availW = Math.max(260, stage.clientWidth - (layout === 'double' ? 84 : 56));
    const availH = Math.max(240, stage.clientHeight - 64);
    if (zoomMode === 'fit-width') {
      const divisor = layout === 'double' ? 2 : 1;
      return Math.max(180, Math.floor(availW / divisor));
    }
    if (zoomMode === 'fit-page') {
      const divisor = layout === 'double' ? 2 : 1;
      const scale = Math.min((availW / divisor) / natW, availH / natH);
      return Math.max(160, Math.floor(natW * scale));
    }
    return Math.max(160, Math.round(natW * (zoomPct / 100)));
  };

  const applyZoomToVisible = () => {
    for (const img of stage.querySelectorAll('img[data-nat-w]')) {
      const nw = Number(img.dataset.natW) || 900;
      const nh = Number(img.dataset.natH) || 1300;
      const targetW = computePageDisplayWidth(nw, nh);
      img.style.width = `${targetW}px`;
      img.style.height = 'auto';
    }
    updateReaderHudLabel();
  };

  const updateZoomLabel = () => {
    if (zoomMode === 'fit-width') return 'Fit W';
    if (zoomMode === 'fit-page') return 'Fit P';
    return `${zoomPct}%`;
  };

  state.zoomInFn = () => {
    if (zoomMode !== 'custom') zoomPct = 100;
    zoomMode = 'custom';
    zoomPct = Math.min(300, zoomPct + 15);
    drawToolbar();
    applyZoomToVisible();
  };
  state.zoomOutFn = () => {
    if (zoomMode !== 'custom') zoomPct = 100;
    zoomMode = 'custom';
    zoomPct = Math.max(30, zoomPct - 15);
    drawToolbar();
    applyZoomToVisible();
  };
  state.zoomResetFn = () => {
    zoomMode = 'fit-width';
    drawToolbar();
    applyZoomToVisible();
  };
  state.getZoomLabelFn = updateZoomLabel;

  const stepPage = (delta) => {
    const step = layout === 'double' ? 2 : 1;
    const next = Math.max(0, Math.min(pages.length - 1, pageIdx + delta * step));
    if (next === pageIdx) return;
    pageIdx = next;
    scheduleSaveReadingProgress({ page: pageIdx + 1, layout });
    drawComicBody();
    drawToolbar();
  };

  state.keyNavFn = (e) => {
    if (layout === 'strip') return false;
    if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      e.preventDefault();
      stepPage(rtl && layout === 'double' ? -1 : 1);
      return true;
    }
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      stepPage(rtl && layout === 'double' ? 1 : -1);
      return true;
    }
    return false;
  };

  const makePageCard = (idx) => {
    const p = pages[idx];
    const card = document.createElement('div');
    card.className = 'comic-page-card';
    card.dataset.pageIdx = String(idx);

    const lbl = document.createElement('div');
    lbl.className = 'comic-page-label';
    lbl.textContent = `Page ${idx + 1} / ${pages.length} — ${p.name || p.path}`;

    const frame = document.createElement('div');
    frame.className = 'comic-page-frame';
    frame.innerHTML = `<div class="comic-page-placeholder">Loading page ${idx + 1}...</div>`;

    card.appendChild(lbl);
    card.appendChild(frame);
    return { card, frame };
  };

  const paintPageCard = async (idx, frame, mySeq) => {
    if (frame.dataset.loaded === '1') return;
    frame.dataset.loaded = '1';
    try {
      const info = await loadPageBlob(idx);
      if (!info || mySeq !== renderSeq || !frame.isConnected) return;
      const img = document.createElement('img');
      img.src = info.url;
      img.alt = pages[idx].name || `Page ${idx + 1}`;
      img.draggable = false;
      img.dataset.natW = String(info.w);
      img.dataset.natH = String(info.h);
      img.style.width = `${computePageDisplayWidth(info.w, info.h)}px`;
      frame.innerHTML = '';
      frame.appendChild(img);
    } catch (err) {
      if (!frame.isConnected) return;
      frame.innerHTML = `<div class="comic-page-placeholder">Failed to load page ${idx + 1}: ${escapeHtml(String(err))}</div>`;
    }
  };

  const drawComicBody = () => {
    const mySeq = ++renderSeq;
    if (obs) { obs.disconnect(); obs = null; }
    stage.innerHTML = '';
    stage.scrollTop = 0;

    if (layout === 'strip') {
      const cardFrames = new Map();
      obs = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const idx = Number(entry.target.dataset.pageIdx);
          const frame = cardFrames.get(idx);
          if (frame) paintPageCard(idx, frame, mySeq);
        }
      }, { root: stage, rootMargin: '800px 0px' });

      for (let i = 0; i < pages.length; i++) {
        const { card, frame } = makePageCard(i);
        cardFrames.set(i, frame);
        stage.appendChild(card);
        obs.observe(card);
      }
      if (savedComic?.scrollTop) {
        requestAnimationFrame(() => { stage.scrollTop = savedComic.scrollTop; });
      }
      return;
    }

    const spread = document.createElement('div');
    spread.className = `comic-spread${rtl && layout === 'double' ? ' rtl' : ''}`;
    const indices = layout === 'double' && pageIdx + 1 < pages.length ? [pageIdx, pageIdx + 1] : [pageIdx];
    for (const idx of indices) {
      const { card, frame } = makePageCard(idx);
      spread.appendChild(card);
      paintPageCard(idx, frame, mySeq);
    }
    stage.appendChild(spread);
    // Preload next page quietly
    if (indices[indices.length - 1] + 1 < pages.length) {
      loadPageBlob(indices[indices.length - 1] + 1).catch(() => {});
    }
  };

  function drawToolbar() {
    els.subbarLeft.innerHTML = '';
    const countSpan = document.createElement('span');
    countSpan.style.fontWeight = '600';
    countSpan.textContent = `${pages.length} pages`;
    els.subbarLeft.appendChild(countSpan);

    const makeModeBtn = (id, label) => {
      const b = makeBtn(label, () => {
        layout = id;
        drawToolbar();
        drawComicBody();
      });
      if (layout === id) b.classList.add('btn-primary');
      return b;
    };
    els.subbarLeft.appendChild(makeModeBtn('strip', 'Strip'));
    els.subbarLeft.appendChild(makeModeBtn('single', 'Single'));
    els.subbarLeft.appendChild(makeModeBtn('double', 'Double'));

    if (layout !== 'strip') {
      const prevBtn = makeBtn('◀ Prev', () => stepPage(-1));
      prevBtn.disabled = pageIdx === 0;
      const nextBtn = makeBtn('Next ▶', () => stepPage(1));
      nextBtn.disabled = layout === 'double' ? pageIdx + 2 >= pages.length : pageIdx + 1 >= pages.length;
      els.subbarLeft.appendChild(prevBtn);
      els.subbarLeft.appendChild(nextBtn);

      if (layout === 'double') {
        const rtlBtn = makeBtn(rtl ? 'Manga RTL: On' : 'Manga RTL: Off', () => {
          rtl = !rtl;
          drawToolbar();
          drawComicBody();
        });
        if (rtl) rtlBtn.classList.add('btn-primary');
        els.subbarLeft.appendChild(rtlBtn);
      }
    }

    const sel = document.createElement('select');
    sel.className = 'select';
    sel.title = 'Jump to comic page';
    for (let i = 0; i < pages.length; i++) {
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = `Page ${i + 1}`;
      if (i === pageIdx) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.onchange = () => {
      pageIdx = Number(sel.value) || 0;
      if (layout === 'strip') {
        const target = stage.querySelector(`.comic-page-card[data-page-idx="${pageIdx}"]`);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else {
        drawToolbar();
        drawComicBody();
      }
    };
    els.subbarLeft.appendChild(sel);

    els.subbarLeft.appendChild(makeBtn('−', state.zoomOutFn));
    const fitWBtn = makeBtn('Fit W', () => { zoomMode = 'fit-width'; drawToolbar(); applyZoomToVisible(); });
    if (zoomMode === 'fit-width') fitWBtn.classList.add('btn-primary');
    els.subbarLeft.appendChild(fitWBtn);
    const fitPBtn = makeBtn('Fit P', () => { zoomMode = 'fit-page'; drawToolbar(); applyZoomToVisible(); });
    if (zoomMode === 'fit-page') fitPBtn.classList.add('btn-primary');
    els.subbarLeft.appendChild(fitPBtn);
    els.subbarLeft.appendChild(makeBtn('+', state.zoomInFn));

    els.subbarLeft.appendChild(makeBtn('Archive Files', () => {
      if (obs) { obs.disconnect(); obs = null; }
      cleanupUrls();
      state.keyNavFn = null;
      els.viewerHost.innerHTML = '';
      els.subbarLeft.innerHTML = '';
      renderArchive(meta, parsed);
    }));
    updateReaderHudLabel();
  }

  stage.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (e.deltaY < 0) state.zoomInFn();
      else state.zoomOutFn();
    }
  }, { passive: false });

  let dragPan = null;
  stage.addEventListener('mousedown', (e) => {
    if (e.button !== 0 && e.button !== 1) return;
    if (e.target.closest('button, select, input')) return;
    e.preventDefault();
    stage.focus();
    stage.classList.add('panning');
    dragPan = { x: e.clientX, y: e.clientY, sl: stage.scrollLeft, st: stage.scrollTop };
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragPan || !stage.isConnected) return;
    stage.scrollLeft = dragPan.sl - (e.clientX - dragPan.x);
    stage.scrollTop = dragPan.st - (e.clientY - dragPan.y);
  });
  window.addEventListener('mouseup', () => {
    if (!dragPan) return;
    dragPan = null;
    stage.classList.remove('panning');
  });

  drawToolbar();
  drawComicBody();
  bindScrollProgressTracker(stage, () => {
    if (layout === 'strip') {
      const cards = stage.querySelectorAll('.comic-page-card');
      const mid = stage.scrollTop + stage.clientHeight * 0.35;
      for (const c of cards) {
        if (c.offsetTop + c.offsetHeight >= mid) {
          return { page: (Number(c.dataset.pageIdx) || 0) + 1, layout };
        }
      }
    }
    return { page: pageIdx + 1, layout };
  });
  state.jumpPositionFn = (bm) => {
    if (bm?.page && bm.page >= 1 && bm.page <= pages.length) {
      pageIdx = bm.page - 1;
      if (layout === 'strip') {
        const target = stage.querySelector(`.comic-page-card[data-page-idx="${pageIdx}"]`);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else {
        drawToolbar();
        drawComicBody();
      }
    } else if (bm?.scrollTop != null) {
      stage.scrollTop = bm.scrollTop;
    }
  };
}

function renderArchive(meta, parsed) {
  let filter = '';
  let sessionPassword = null;
  const archiveFile = state.archiveParent || meta.path;

  const updateSubbar = () => {
    els.subbarLeft.innerHTML = '';
    const msgSpan = document.createElement('span');
    msgSpan.textContent = meta.encrypted
      ? `${parsed.entries.length} entries (Encrypted Archive — password kept in memory only)`
      : `${parsed.entries.length} entries — click Read to inspect any file inside`;
    els.subbarLeft.appendChild(msgSpan);

    if (meta.encrypted) {
      const pwBtn = makeBtn(sessionPassword ? 'Change Password' : 'Unlock Archive', async () => {
        await unlockArchiveEntries();
      });
      pwBtn.classList.add('btn-primary');
      els.subbarLeft.appendChild(pwBtn);
    }

    if (!meta.encrypted && (parsed.entries || []).some(isComicImageEntry)) {
      const comicBtn = makeBtn('Read as Comic', () => {
        els.viewerHost.innerHTML = '';
        els.subbarLeft.innerHTML = '';
        renderComic(meta, parsed);
      });
      comicBtn.classList.add('btn-primary');
      els.subbarLeft.appendChild(comicBtn);
    }
  };

  async function unlockArchiveEntries() {
    let errText = '';
    while (true) {
      const pw = await promptPasswordModal(
        `Unlock Archive — ${meta.name}`,
        `Enter password for "${meta.name}" (${meta.encryptionKind || 'encrypted archive'}). Password stays in RAM only.`,
        errText
      );
      if (pw === null) return false;
      try {
        const entries = await invoke('list_encrypted_archive_entries', { filePath: archiveFile, password: pw });
        sessionPassword = pw;
        parsed.entries = Array.isArray(entries) ? entries : [];
        updateSubbar();
        draw();
        els.statusLeft.textContent = `Unlocked "${meta.name}" (${parsed.entries.length} entries).`;
        return true;
      } catch (err) {
        errText = String(err || 'Incorrect password or failed to list entries.');
      }
    }
  }

  async function openEncryptedEntry(entryPath) {
    let errText = '';
    while (true) {
      if (sessionPassword === null) {
        const pw = await promptPasswordModal(
          `Decrypt Entry — ${entryPath.split(/[\\/]/).pop()}`,
          `Enter archive password for "${meta.name}". Password stays in RAM only.`,
          errText
        );
        if (pw === null) return;
        sessionPassword = pw;
      }
      try {
        els.statusLeft.textContent = `Decrypting ${entryPath} in memory...`;
        const buf = await invoke('read_archive_entry_with_password', {
          filePath: archiveFile,
          archiveEntry: entryPath,
          password: sessionPassword
        });
        const entryName = entryPath.split(/[\\/]/).pop() || entryPath;
        await openVirtualAttachmentTab(entryName, new Uint8Array(buf));
        return;
      } catch (err) {
        sessionPassword = null;
        errText = `Failed to decrypt (${err}). Try another password.`;
      }
    }
  }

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
    if (meta.encrypted && (!parsed.entries || parsed.entries.length === 0)) {
      const box = document.createElement('div');
      box.className = 'info-card';
      box.style.cssText = 'max-width:540px;margin:40px auto;';
      box.innerHTML = `<h3>Encrypted Archive</h3><p>This container uses header encryption (${escapeHtml(meta.encryptionKind || 'encrypted')}). Unlock it in memory to list and view its contents safely.</p>`;
      const btn = makeBtn('Enter Password to Unlock', unlockArchiveEntries);
      btn.classList.add('btn-primary');
      box.appendChild(btn);
      scroll.appendChild(box);
      return;
    }
    const table = document.createElement('table'); table.className = 'data-grid';
    table.innerHTML = '<thead><tr><th>Path inside archive</th><th>Type</th><th>Uncompressed</th><th>Compressed</th><th>Action</th></tr></thead>';
    const tbody = document.createElement('tbody');
    const frag = document.createDocumentFragment();
    let shown = 0;
    for (const e of parsed.entries) {
      if (filter && !e.path.toLowerCase().includes(filter)) continue;
      if (++shown > 1000) break;
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${e.dir ? '📁 ' : '📄 '}${escapeHtml(e.path)}</td><td>${e.dir ? 'Folder' : 'File'}</td><td>${e.dir ? '—' : formatBytes(e.uncompressedSize)}</td><td>${e.dir ? '—' : formatBytes(e.compressedSize)}</td><td></td>`;
      if (!e.dir) {
        const b = makeBtn('Read', async () => {
          if (meta.encrypted || e.encrypted) {
            await openEncryptedEntry(e.path);
          } else {
            try {
              await openArchiveEntry(archiveFile, e.path);
            } catch (err) {
              if (/encrypt|password|decrypt/i.test(String(err))) {
                await openEncryptedEntry(e.path);
              } else {
                els.statusLeft.textContent = `Unable to read entry: ${err}`;
              }
            }
          }
        });
        tr.lastElementChild.appendChild(b);
      }
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
    table.appendChild(tbody); scroll.appendChild(table);
  }
  updateSubbar();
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
  const outer = document.createElement('div');
  outer.className = 'viewer-host';
  outer.style.cssText = 'flex:1;display:flex;min-width:0;min-height:0;';
  els.viewerHost.appendChild(outer);

  const stage = document.createElement('div');
  stage.className = `media-stage image-pan${checker ? ' checker' : ''}`;
  stage.tabIndex = 0;
  outer.appendChild(stage);
  state.activeScrollEl = stage;

  const obs = new MutationObserver(() => {
    if (!outer.isConnected) {
      URL.revokeObjectURL(src);
      obs.disconnect();
    }
  });
  obs.observe(els.viewerHost, { childList: true });

  const inner = document.createElement('div');
  inner.className = 'media-stage-inner';
  inner.style.position = 'relative';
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
    if (e.target.closest('.ocr-overlay-layer')) return;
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

  let ocrPane = null;
  const runImageOcr = async (btn) => {
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Running OCR...';
    els.statusLeft.textContent = 'Running 100% offline Tesseract WASM OCR on image...';
    try {
      const res = await runLocalOcr(img);
      inner.querySelector('.ocr-overlay-layer')?.remove();
      const overlay = document.createElement('div');
      overlay.className = 'ocr-overlay-layer';
      const baseW = natW || img.naturalWidth || 1;
      const baseH = natH || img.naturalHeight || 1;
      for (const w of res.words || []) {
        if (!w.bbox || !w.text) continue;
        const s = document.createElement('span');
        s.className = 'ocr-word-box';
        s.textContent = `${w.text} `;
        s.style.left = `${(w.bbox.x0 / baseW) * 100}%`;
        s.style.top = `${(w.bbox.y0 / baseH) * 100}%`;
        s.style.width = `${Math.max(1, ((w.bbox.x1 - w.bbox.x0) / baseW) * 100)}%`;
        s.style.height = `${Math.max(1, ((w.bbox.y1 - w.bbox.y0) / baseH) * 100)}%`;
        overlay.appendChild(s);
      }
      inner.appendChild(overlay);

      if (ocrPane) ocrPane.remove();
      outer.classList.add('ocr-split');
      ocrPane = document.createElement('div');
      ocrPane.className = 'ocr-pane';
      const head = document.createElement('div');
      head.className = 'ocr-pane-head';
      head.innerHTML = `<span>Offline OCR (${res.confidence}% conf)</span>`;
      const hActs = document.createElement('div');
      hActs.style.cssText = 'display:flex;gap:6px;';
      const cpBtn = makeBtn('Copy All', async () => {
        await navigator.clipboard.writeText(res.text || '');
        cpBtn.textContent = 'Copied!';
        setTimeout(() => { cpBtn.textContent = 'Copy All'; }, 1000);
      });
      const clsBtn = makeBtn('×', () => {
        ocrPane?.remove();
        ocrPane = null;
        outer.classList.remove('ocr-split');
      });
      hActs.appendChild(cpBtn);
      hActs.appendChild(clsBtn);
      head.appendChild(hActs);
      const ta = document.createElement('textarea');
      ta.className = 'ocr-textarea';
      ta.readOnly = true;
      ta.value = res.text || '(No text detected)';
      ocrPane.appendChild(head);
      ocrPane.appendChild(ta);
      outer.appendChild(ocrPane);
      els.statusLeft.textContent = `Offline OCR extracted ${(res.words || []).length} words.`;
    } catch (err) {
      els.statusLeft.textContent = `OCR failed: ${err?.message || err}`;
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  };

  const exportImageCopy = async () => {
    const stem = (meta.name || 'image').replace(/\.[^.]+$/, '');
    const outPath = await saveDialog({
      title: 'Save Copy (.png)',
      defaultPath: `${stem}_annotated.png`,
      filters: [{ name: 'PNG Image (*.png)', extensions: ['png'] }]
    });
    if (!outPath) return;
    if (!state.archiveEntry && meta.path && outPath === meta.path) {
      const ok = await confirmOverwriteModal('Overwrite Original Image?', `Overwrite "${meta.name}" on disk?`);
      if (!ok) return;
    }
    const c = document.createElement('canvas');
    const swapped = rot % 180 !== 0;
    c.width = swapped ? (natH || img.naturalHeight) : (natW || img.naturalWidth);
    c.height = swapped ? (natW || img.naturalWidth) : (natH || img.naturalHeight);
    const ctx = c.getContext('2d');
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate((rot * Math.PI) / 180);
    ctx.drawImage(img, -(natW || img.naturalWidth) / 2, -(natH || img.naturalHeight) / 2);
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    const u8 = new Uint8Array(await blob.arrayBuffer());
    await invoke('save_binary_file', { filePath: outPath, base64Data: uint8ArrayToBase64(u8) });
    els.statusLeft.textContent = `Saved image copy to ${outPath}`;
    return true;
  };
  state.imageExportFn = exportImageCopy;

  els.subbarLeft.appendChild(makeBtn('Zoom -', () => { zoom = Math.max(0.1, zoom * 0.85); apply(true); }));
  els.subbarLeft.appendChild(makeBtn('Zoom +', () => { zoom = Math.min(8, zoom * 1.18); apply(true); }));
  els.subbarLeft.appendChild(makeBtn('Reset', () => { zoom = 1; rot = 0; apply(false); }));
  els.subbarLeft.appendChild(makeBtn('Rotate 90°', () => { rot = (rot + 90) % 360; apply(false); }));
  els.subbarLeft.appendChild(makeBtn('Grid', () => { checker = !checker; apply(false); }));
  const ocrBtn = makeBtn('Extract Text (OCR)', () => runImageOcr(ocrBtn));
  ocrBtn.classList.add('btn-primary');
  els.subbarLeft.appendChild(ocrBtn);
}

function stripSvgScriptsAndHandlers(rawSvg) {
  let s = String(rawSvg || '');
  try {
    const doc = new DOMParser().parseFromString(s, 'image/svg+xml');
    if (doc && doc.documentElement && !doc.querySelector('parsererror')) {
      for (const sc of Array.from(doc.querySelectorAll('script'))) sc.remove();
      for (const el of Array.from(doc.querySelectorAll('*'))) {
        for (const attr of Array.from(el.attributes)) {
          const nm = attr.name.toLowerCase();
          const val = String(attr.value || '').replace(/[\x00-\x20]+/g, '');
          if (nm.startsWith('on') || ((nm === 'href' || nm === 'xlink:href') && /^(javascript|vbscript|data:text\/html):/i.test(val))) {
            el.removeAttribute(attr.name);
          }
        }
      }
      return new XMLSerializer().serializeToString(doc.documentElement);
    }
  } catch {}
  s = s.replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<script\b[^>]*\/?>/gi, '');
  s = s.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  return s;
}

function renderSvg(meta, resp) {
  let checker = true;
  let showSource = false;
  const svgSource = resp.text || new TextDecoder('utf-8', { fatal: false }).decode(resp.rawBytes || new Uint8Array());
  const safeSvg = stripSvgScriptsAndHandlers(svgSource);
  const stage = document.createElement('div');
  stage.className = 'media-stage checker';
  els.viewerHost.appendChild(stage);
  state.activeScrollEl = stage;

  function draw() {
    stage.innerHTML = '';
    stage.className = `media-stage${!showSource && checker ? ' checker' : ''}`;
    if (showSource) {
      const pre = document.createElement('pre');
      pre.style.cssText = 'width:100%;max-width:980px;margin:20px auto;padding:18px;background:var(--bg-elevated);border:1px solid var(--border);border-radius:10px;overflow:auto;font-family:var(--mono);font-size:12.5px;white-space:pre-wrap;';
      pre.textContent = svgSource;
      stage.appendChild(pre);
      return;
    }
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', '');
    iframe.style.cssText = 'width:100%;height:100%;border:none;background:transparent;';
    iframe.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none';"><style>html,body{margin:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:auto;background:transparent;}svg{max-width:92%;max-height:92%;height:auto;width:auto;}</style></head><body>${safeSvg}</body></html>`;
    stage.appendChild(iframe);
  }

  const drawSubbar = () => {
    els.subbarLeft.innerHTML = '';
    const secBadge = document.createElement('span');
    secBadge.textContent = 'Sandboxed SVG (scripts & external loads blocked)';
    els.subbarLeft.appendChild(secBadge);
    els.subbarLeft.appendChild(makeBtn(showSource ? 'Preview SVG' : 'View XML Source', () => {
      showSource = !showSource;
      drawSubbar();
      draw();
    }));
    if (!showSource) {
      els.subbarLeft.appendChild(makeBtn('Toggle Grid', () => { checker = !checker; draw(); }));
    }
  };
  drawSubbar();
  draw();
}

function formatMediaTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const remS = String(s % 60).padStart(2, '0');
  if (h > 0) return `${h}:${String(m % 60).padStart(2, '0')}:${remS}`;
  return `${m}:${remS}`;
}

function renderAudioVideo(meta, resp) {
  if (!resp.rawBytes) {
    els.viewerHost.innerHTML = '<div class="reader-scroll"><div class="info-card" style="max-width:560px;margin:40px auto;"><h3>Large Media File</h3><p>Unable to load this media file into memory. Use <strong>Info</strong> mode to inspect codec/container metadata.</p></div></div>';
    return;
  }
  const isVideo = resp.kind === 'video';
  const mime = meta.mime || (isVideo ? 'video/mp4' : 'audio/mpeg');
  const url = URL.createObjectURL(new Blob([resp.rawBytes], { type: mime }));

  const wrap = document.createElement('div');
  wrap.className = 'media-player-wrap';
  els.viewerHost.appendChild(wrap);
  state.activeScrollEl = wrap;

  const obs = new MutationObserver(() => {
    if (!wrap.isConnected) {
      URL.revokeObjectURL(url);
      obs.disconnect();
    }
  });
  obs.observe(els.viewerHost, { childList: true });

  const mediaEl = document.createElement(isVideo ? 'video' : 'audio');
  mediaEl.src = url;
  mediaEl.preload = 'metadata';
  if (isVideo) {
    mediaEl.className = 'media-video-el';
    mediaEl.controls = true;
    wrap.appendChild(mediaEl);
  }

  const card = document.createElement('div');
  card.className = 'media-audio-card';
  if (!isVideo) {
    const titleRow = document.createElement('div');
    titleRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;';
    titleRow.innerHTML = `<strong style="font-size:15px;">${escapeHtml(meta.name)}</strong><span class="format-chip">${escapeHtml(resp.formatLabel || 'Audio')}</span>`;
    card.appendChild(titleRow);
    card.appendChild(mediaEl);
  }

  const waveCanvas = document.createElement('canvas');
  waveCanvas.className = 'waveform-canvas';
  waveCanvas.width = 700;
  waveCanvas.height = 110;
  waveCanvas.title = 'Click anywhere on waveform to seek';
  card.appendChild(waveCanvas);

  let peaks = null;
  const drawWaveform = () => {
    const ctx = waveCanvas.getContext('2d');
    const w = waveCanvas.width;
    const h = waveCanvas.height;
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, w, h);
    const dur = mediaEl.duration || 0;
    const ratio = dur > 0 ? Math.min(1, Math.max(0, mediaEl.currentTime / dur)) : 0;
    const bars = 120;
    const barW = w / bars;
    for (let i = 0; i < bars; i++) {
      const amp = peaks ? peaks[i] : (0.18 + 0.55 * Math.abs(Math.sin(i * 0.42 + 0.7) * Math.cos(i * 0.17)));
      const bh = Math.max(4, amp * (h - 16));
      const played = (i / bars) <= ratio;
      ctx.fillStyle = played ? '#38bdf8' : '#334155';
      ctx.fillRect(i * barW + 1, (h - bh) / 2, Math.max(2, barW - 2), bh);
    }
  };
  drawWaveform();

  // Offline waveform decoding via Web Audio API (falls back to clean procedural bars for codecs unsupported by AudioContext)
  (async () => {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ac = new AudioCtx();
      const copyBuf = resp.rawBytes.slice().buffer;
      const decoded = await ac.decodeAudioData(copyBuf);
      const chan = decoded.getChannelData(0);
      const bars = 120;
      const step = Math.max(1, Math.floor(chan.length / bars));
      const nextPeaks = new Float32Array(bars);
      for (let i = 0; i < bars; i++) {
        let maxV = 0;
        const start = i * step;
        const end = Math.min(chan.length, start + step);
        for (let j = start; j < end; j += Math.max(1, Math.floor(step / 32))) {
          const v = Math.abs(chan[j]);
          if (v > maxV) maxV = v;
        }
        nextPeaks[i] = maxV;
      }
      peaks = nextPeaks;
      ac.close?.();
      if (waveCanvas.isConnected) drawWaveform();
    } catch {}
  })();

  const ctrlRow = document.createElement('div');
  ctrlRow.className = 'media-controls-row';
  const playBtn = makeBtn('Play', () => {
    if (mediaEl.paused) mediaEl.play().catch(() => {});
    else mediaEl.pause();
  });
  playBtn.classList.add('btn-primary');

  const scrub = document.createElement('input');
  scrub.type = 'range';
  scrub.min = '0';
  scrub.max = '1000';
  scrub.value = '0';
  scrub.className = 'media-scrub';

  const timeLbl = document.createElement('span');
  timeLbl.style.cssText = 'font-family:var(--mono);font-size:12px;color:var(--text-muted);';
  timeLbl.textContent = '0:00 / 0:00';

  const speedSel = document.createElement('select');
  speedSel.className = 'select-input';
  for (const sp of ['0.5', '0.75', '1', '1.25', '1.5', '2']) {
    const o = document.createElement('option');
    o.value = sp;
    o.textContent = `${sp}x`;
    if (sp === '1') o.selected = true;
    speedSel.appendChild(o);
  }
  speedSel.onchange = () => { mediaEl.playbackRate = Number(speedSel.value); };

  ctrlRow.appendChild(playBtn);
  ctrlRow.appendChild(scrub);
  ctrlRow.appendChild(timeLbl);
  ctrlRow.appendChild(speedSel);
  card.appendChild(ctrlRow);

  const metaLine = document.createElement('div');
  metaLine.style.cssText = 'font-size:12px;color:var(--text-muted);display:flex;flex-wrap:wrap;gap:12px;';
  card.appendChild(metaLine);
  wrap.appendChild(card);

  const syncUi = () => {
    playBtn.textContent = mediaEl.paused ? 'Play' : 'Pause';
    const dur = mediaEl.duration || 0;
    const cur = mediaEl.currentTime || 0;
    if (dur > 0) scrub.value = String(Math.round((cur / dur) * 1000));
    timeLbl.textContent = `${formatMediaTime(cur)} / ${formatMediaTime(dur)}`;
    drawWaveform();
  };
  mediaEl.addEventListener('play', syncUi);
  mediaEl.addEventListener('pause', syncUi);
  mediaEl.addEventListener('timeupdate', syncUi);
  mediaEl.addEventListener('loadedmetadata', syncUi);
  scrub.oninput = () => {
    if (mediaEl.duration > 0) mediaEl.currentTime = (Number(scrub.value) / 1000) * mediaEl.duration;
  };
  waveCanvas.onclick = (e) => {
    if (!mediaEl.duration) return;
    const r = waveCanvas.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    mediaEl.currentTime = frac * mediaEl.duration;
    syncUi();
  };

  if (!meta.archiveParent && meta.path && !meta.path.includes('::')) {
    invoke('inspect_media_metadata', { filePath: meta.path }).then((info) => {
      if (!metaLine.isConnected || !info?.fields?.length) return;
      metaLine.innerHTML = info.fields.slice(0, 8)
        .map(f => `<span><strong>${escapeHtml(f.key)}:</strong> ${escapeHtml(f.value)}</span>`)
        .join('');
    }).catch(() => {});
  }

  els.subbarLeft.appendChild(makeBtn('0.75x', () => { mediaEl.playbackRate = 0.75; speedSel.value = '0.75'; }));
  els.subbarLeft.appendChild(makeBtn('1x', () => { mediaEl.playbackRate = 1; speedSel.value = '1'; }));
  els.subbarLeft.appendChild(makeBtn('1.5x', () => { mediaEl.playbackRate = 1.5; speedSel.value = '1.5'; }));
  els.subbarLeft.appendChild(makeBtn('2x', () => { mediaEl.playbackRate = 2; speedSel.value = '2'; }));
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function renderEmailViewer(meta, parsed) {
  const messages = parsed.viewer === 'msg' && parsed.msgData
    ? [parsed.msgData]
    : (Array.isArray(parsed.messages) ? parsed.messages : []);

  if (messages.length === 0) {
    els.viewerHost.innerHTML = '<div class="reader-scroll"><div class="info-card" style="max-width:560px;margin:40px auto;"><h3>Empty Email Archive</h3><p>No messages were found in this file.</p></div></div>';
    return;
  }

  let activeIdx = 0;
  let viewPlain = false;

  const root = document.createElement('div');
  root.className = messages.length > 1 ? 'split-view' : 'email-shell';
  els.viewerHost.appendChild(root);

  let sidebar = null;
  if (messages.length > 1) {
    sidebar = document.createElement('div');
    sidebar.className = 'sidebar';
    root.appendChild(sidebar);
  }
  const mainShell = document.createElement('div');
  mainShell.className = 'email-shell';
  root.appendChild(mainShell);
  state.activeScrollEl = mainShell;

  const drawSidebar = () => {
    if (!sidebar) return;
    sidebar.innerHTML = `<div style="font-size:11px;color:#8b949e;padding:4px 8px;">MESSAGES (${messages.length})</div>`;
    messages.forEach((m, idx) => {
      const it = document.createElement('div');
      it.className = `sidebar-item${idx === activeIdx ? ' active' : ''}`;
      it.innerHTML = `<div style="min-width:0;"><div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(m.subject || '(No Subject)')}</div><div style="font-size:11px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(m.from || '')}</div></div>`;
      it.onclick = () => {
        activeIdx = idx;
        drawSidebar();
        drawMessage();
      };
      sidebar.appendChild(it);
    });
  };

  const drawMessage = () => {
    const msg = messages[activeIdx] || {};
    mainShell.innerHTML = '';
    els.subbarLeft.innerHTML = '';
    const hasHtml = Boolean(msg.bodyHtml && msg.bodyHtml.trim());
    const hasText = Boolean(msg.bodyText && msg.bodyText.trim());
    if (hasHtml && hasText) {
      els.subbarLeft.appendChild(makeBtn(viewPlain ? 'View Sanitized HTML' : 'View Plain Text', () => {
        viewPlain = !viewPlain;
        drawMessage();
      }));
    }
    const secNote = document.createElement('span');
    secNote.textContent = 'Tracking pixels & scripts blocked (sandboxed)';
    els.subbarLeft.appendChild(secNote);

    const hdr = document.createElement('div');
    hdr.className = 'email-header-card';
    hdr.innerHTML = `<div class="email-subject">${escapeHtml(msg.subject || '(No Subject)')}</div>
      <div class="email-meta-line"><strong>From:</strong> ${escapeHtml(msg.from || '—')}</div>
      <div class="email-meta-line"><strong>To:</strong> ${escapeHtml(msg.to || '—')}${msg.cc ? ` &nbsp;•&nbsp; <strong>Cc:</strong> ${escapeHtml(msg.cc)}` : ''}</div>
      <div class="email-meta-line"><strong>Date:</strong> ${escapeHtml(msg.date || '—')}</div>`;
    mainShell.appendChild(hdr);

    const atts = Array.isArray(msg.attachments) ? msg.attachments : [];
    if (atts.length > 0) {
      const attBar = document.createElement('div');
      attBar.className = 'email-attachments';
      for (const att of atts) {
        const chip = document.createElement('div');
        chip.className = 'email-att-chip';
        const attBytes = att.bytes instanceof Uint8Array
          ? att.bytes
          : base64ToUint8Array(att.dataB64 || '');
        const attSize = att.size ?? attBytes.length;
        chip.innerHTML = `<span>📎 ${escapeHtml(att.filename || 'attachment')} (${formatBytes(attSize)})</span>`;
        const openBtn = makeBtn('Open Tab', async () => {
          await openVirtualAttachmentTab(att.filename || 'attachment.bin', attBytes);
        });
        const saveBtn = makeBtn('Save', async () => {
          const out = await saveDialog({ title: 'Save Attachment', defaultPath: att.filename || 'attachment' });
          if (out) {
            const b64 = att.dataB64 || uint8ArrayToBase64(attBytes);
            await invoke('save_binary_file', { filePath: out, base64Data: b64 });
            els.statusLeft.textContent = `Saved attachment to ${out}`;
          }
        });
        chip.appendChild(openBtn);
        chip.appendChild(saveBtn);
        attBar.appendChild(chip);
      }
      mainShell.appendChild(attBar);
    }

    if (hasHtml && !viewPlain) {
      const safeBody = parsed.viewer === 'msg' ? sanitizeEmailHtml(msg.bodyHtml) : msg.bodyHtml;
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', '');
      iframe.style.cssText = 'flex:1;width:100%;min-height:360px;border:none;background:#ffffff;';
      iframe.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none';"><style>body{font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.55;color:#111827;padding:20px;margin:0;word-break:break-word;}img{max-width:100%;height:auto;}</style></head><body>${safeBody}</body></html>`;
      mainShell.appendChild(iframe);
    } else {
      const pre = document.createElement('pre');
      pre.style.cssText = 'flex:1;margin:0;padding:20px;overflow:auto;white-space:pre-wrap;font-family:var(--mono);font-size:13px;line-height:1.6;';
      pre.textContent = msg.bodyText || '(No text body)';
      mainShell.appendChild(pre);
    }
  };

  drawSidebar();
  drawMessage();
}

function renderEncryptedOoxml(meta, _resp) {
  const scroll = document.createElement('div');
  scroll.className = 'reader-scroll';
  const card = document.createElement('div');
  card.className = 'info-card';
  card.style.cssText = 'max-width:560px;margin:40px auto;';
  card.innerHTML = `<h3>Encrypted Office Document</h3><p>"${escapeHtml(meta.name)}" is protected with Office encryption (<code>${escapeHtml(meta.encryptionKind || 'ms-offcrypto')}</code>). Enter the password to decrypt it strictly in memory without writing secrets to disk.</p>`;

  const unlock = async () => {
    let errText = '';
    while (true) {
      const pw = await promptPasswordModal(
        `Unlock Office Document — ${meta.name}`,
        'Enter document password (decrypted in memory only; never saved to disk).',
        errText
      );
      if (pw === null) return;
      try {
        els.statusLeft.textContent = `Decrypting ${meta.name} in memory...`;
        const streams = await invoke('read_encrypted_ooxml', { filePath: meta.path });
        const plainBytes = await decryptOoxmlStreams(streams.encryptionInfoB64, streams.encryptedPackageB64, pw);
        await openVirtualAttachmentTab(meta.name, plainBytes);
        els.statusLeft.textContent = `Unlocked ${meta.name} in memory.`;
        return;
      } catch (err) {
        errText = String(err || 'Incorrect password or unsupported Office encryption flavor.');
      }
    }
  };

  const btn = makeBtn('Enter Password to Unlock', unlock);
  btn.classList.add('btn-primary');
  card.appendChild(btn);
  scroll.appendChild(card);
  els.viewerHost.appendChild(scroll);
  state.activeScrollEl = scroll;
  setTimeout(() => { if (scroll.isConnected) unlock(); }, 60);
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
    if (['image', 'video', 'audio', 'svg'].includes(state.resp?.kind) || /\.(jpg|jpeg|png|webp|mp4|mkv|webm|mov|mp3|flac|wav|ogg|m4a)$/i.test(meta.name || '')) {
      invoke('inspect_media_metadata', { filePath: meta.path }).then((info) => {
        if (!scroll.isConnected || !info?.fields?.length) return;
        const grid = scroll.querySelector('.info-grid');
        if (!grid) return;
        const card = document.createElement('div');
        card.className = 'info-card';
        card.innerHTML = `<h3>EXIF &amp; Codec Metadata (${escapeHtml(info.container || 'Media')})</h3>` +
          info.fields.map(f => `<div class="kv-row"><span class="kv-key">${escapeHtml(f.key)}</span><span class="kv-val">${escapeHtml(f.value)}</span></div>`).join('');
        grid.appendChild(card);
      }).catch(() => {});
    }
  } else {
    scroll.querySelector('#infoMd5').textContent = 'Archive entry';
    scroll.querySelector('#infoSha256').textContent = 'Archive entry';
  }
}

/* ---------- NON-DESTRUCTIVE SAVE (Ctrl+S), EXPORT COPY & EXPLICIT OVERWRITE ---------- */
async function saveCurrentFile() {
  if (!state.resp) return false;
  try {
    if (state.resp.kind === 'pdf' && state.pdfState) {
      return await state.pdfState.savePdfFn(false);
    }
    const textToSave = ensureEditableText();
    const baseText = extractPlainTextForEdit(state.resp, state.parsed);
    const hasFile = !state.archiveEntry && state.resp.meta?.path && !state.resp.meta.path.includes('::');
    const docAnns = {
      textNotes: state.docTextAnnotations,
      pencilStrokes: state.docPencilAnnotations,
      hlAnnotations: [],
      editedText: (textToSave !== baseText) ? textToSave : null
    };

    if (hasFile) {
      // Non-destructive save: NEVER overwrite original file silently on Save / Ctrl+S
      await invoke('save_file_highlights', { filePath: state.resp.meta.path, highlights: state.textHighlights });
      await invoke('save_file_annotations', { filePath: state.resp.meta.path, annotations: docAnns });
      syncParsedTextAfterEdit();
      setDirty(false);
      els.statusLeft.textContent = `Saved edits & annotations non-destructively (original "${state.resp.meta.name}" untouched). Use Save Copy / Export to write a file.`;
      return true;
    }

    return await saveCopyOrExport();
  } catch (err) {
    els.statusLeft.textContent = `Save failed: ${err}`;
    return false;
  }
}

async function saveCopyOrExport() {
  if (!state.resp) return false;
  try {
    if (state.resp.kind === 'pdf' && state.pdfState) {
      return await state.pdfState.savePdfFn({ exportCopy: true });
    }
    if (state.resp.kind === 'image' && state.imageExportFn) {
      return await state.imageExportFn();
    }
    const meta = state.resp.meta;
    const textToSave = ensureEditableText();
    const hasFile = !state.archiveEntry && meta?.path && !meta.path.includes('::');
    const docAnns = {
      textNotes: state.docTextAnnotations,
      pencilStrokes: state.docPencilAnnotations,
      hlAnnotations: [],
      editedText: textToSave
    };

    if (state.parsed?.isDocx && state.docxRawBytes) {
      const baseName = (meta.name || 'document').replace(/\.docx$/i, '');
      const outPath = await saveDialog({
        title: 'Save Annotated Word Copy (.docx)',
        defaultPath: `${baseName}_annotated.docx`,
        filters: [{ name: 'Word Document (*.docx)', extensions: ['docx'] }]
      });
      if (!outPath) return false;
      if (hasFile && outPath === meta.path) {
        const ok = await confirmOverwriteModal('Overwrite Original Document?', `"${meta.name}" is the original file on disk. Do you really want to overwrite it directly?`);
        if (!ok) return false;
      }
      els.statusLeft.textContent = 'Exporting annotated Word document (.docx)...';
      const updatedDocx = await updateDocxWithEdits(state.docxRawBytes, textToSave, state.textHighlights);
      const base64Data = uint8ArrayToBase64(updatedDocx);
      await invoke('save_binary_file', { filePath: outPath, base64Data });
      await invoke('save_file_highlights', { filePath: outPath, highlights: state.textHighlights });
      await invoke('save_file_annotations', { filePath: outPath, annotations: docAnns });
      if (hasFile && outPath === meta.path) state.docxRawBytes = updatedDocx;
      syncParsedTextAfterEdit();
      setDirty(false);
      els.statusLeft.textContent = `Exported annotated copy to ${outPath}`;
      return true;
    }

    const ext = (meta?.extension || '').replace(/^\./, '');
    const stem = (meta?.name || 'file').replace(/\.[^.]+$/, '');
    const defaultExt = isNativeTextEditable(state.resp, state.parsed) && ext ? ext : 'txt';
    const outPath = await saveDialog({
      title: 'Save Copy / Export',
      defaultPath: `${stem}_annotated.${defaultExt}`,
      filters: [
        { name: `${defaultExt.toUpperCase()} File (*.${defaultExt})`, extensions: [defaultExt] },
        { name: 'All Files (*.*)', extensions: ['*'] }
      ]
    });
    if (!outPath) return false;
    if (hasFile && outPath === meta.path) {
      const ok = await confirmOverwriteModal('Overwrite Original File?', `"${meta.name}" is the original file on disk. Do you really want to overwrite it directly?`);
      if (!ok) return false;
    }
    await invoke('save_text_file', { filePath: outPath, text: textToSave });
    await invoke('save_file_highlights', { filePath: outPath, highlights: state.textHighlights });
    await invoke('save_file_annotations', { filePath: outPath, annotations: docAnns });
    syncParsedTextAfterEdit();
    setDirty(false);
    els.statusLeft.textContent = `Exported copy to ${outPath}`;
    return true;
  } catch (err) {
    els.statusLeft.textContent = `Export failed: ${err}`;
    return false;
  }
}

async function overwriteOriginalFile() {
  if (!state.resp) return false;
  if (state.resp.kind === 'pdf' && state.pdfState) {
    return await state.pdfState.savePdfFn({ overwriteOriginal: true });
  }
  const meta = state.resp.meta;
  if (state.archiveEntry || !meta?.path || meta.path.includes('::')) {
    return await saveCopyOrExport();
  }
  const ok = await confirmOverwriteModal(
    'Overwrite Original File?',
    `This will permanently overwrite "${meta.name}" on disk with your edited contents.`
  );
  if (!ok) return false;
  try {
    const textToSave = ensureEditableText();
    const docAnns = { textNotes: state.docTextAnnotations, pencilStrokes: state.docPencilAnnotations, hlAnnotations: [], editedText: null };
    if (state.parsed?.isDocx && state.docxRawBytes) {
      const updatedDocx = await updateDocxWithEdits(state.docxRawBytes, textToSave, state.textHighlights);
      await invoke('save_binary_file', { filePath: meta.path, base64Data: uint8ArrayToBase64(updatedDocx) });
      state.docxRawBytes = updatedDocx;
    } else if (isNativeTextEditable(state.resp, state.parsed)) {
      await invoke('save_text_file', { filePath: meta.path, text: textToSave });
    } else {
      return await saveCopyOrExport();
    }
    await invoke('save_file_highlights', { filePath: meta.path, highlights: state.textHighlights });
    await invoke('save_file_annotations', { filePath: meta.path, annotations: docAnns });
    syncParsedTextAfterEdit();
    setDirty(false);
    els.statusLeft.textContent = `Overwrote original file ${meta.path}`;
    return true;
  } catch (err) {
    els.statusLeft.textContent = `Overwrite failed: ${err}`;
    return false;
  }
}

function openSaveChoiceModal() {
  if (!state.resp || !els.saveChoiceModal) return saveCurrentFile();
  if (els.saveChoiceModal.style.display === 'flex') {
    els.saveChoiceModal.style.display = 'none';
    return;
  }
  const meta = state.resp.meta;
  const hasFile = !state.archiveEntry && meta?.path && !meta.path.includes('::');
  const canOverwrite = hasFile && (state.resp.kind === 'pdf' || state.parsed?.isDocx || isNativeTextEditable(state.resp, state.parsed));
  if (els.saveChoiceLocalBtn) els.saveChoiceLocalBtn.style.display = hasFile ? 'flex' : 'none';
  if (els.saveChoiceOverwriteBtn) els.saveChoiceOverwriteBtn.style.display = canOverwrite ? 'flex' : 'none';
  if (els.saveChoiceMsg) {
    els.saveChoiceMsg.innerHTML = hasFile
      ? `Choose how to save changes for <strong>${escapeHtml(meta?.name || 'this file')}</strong>. Original stays untouched unless overwritten.`
      : `Export a copy of <strong>${escapeHtml(meta?.name || 'this file')}</strong> to disk.`;
  }
  const btnRight = els.btnSave?.getBoundingClientRect?.().right ?? 400;
  if (btnRight < 330) {
    els.saveChoiceModal.style.left = '0';
    els.saveChoiceModal.style.right = 'auto';
  } else {
    els.saveChoiceModal.style.right = '0';
    els.saveChoiceModal.style.left = 'auto';
  }
  els.saveChoiceModal.style.display = 'flex';
}

if (els.saveChoiceModal) {
  const closeSaveModal = () => { els.saveChoiceModal.style.display = 'none'; };
  if (els.saveChoiceCloseBtn) els.saveChoiceCloseBtn.onclick = closeSaveModal;
  els.saveChoiceModal.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', (e) => {
    if (els.saveChoiceModal.style.display !== 'flex') return;
    if (e.target === els.btnSave || els.btnSave?.contains(e.target)) return;
    if (els.saveChoiceModal.contains(e.target)) return;
    closeSaveModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && els.saveChoiceModal.style.display === 'flex') {
      closeSaveModal();
    }
  });
  if (els.saveChoiceLocalBtn) {
    els.saveChoiceLocalBtn.onclick = async () => {
      closeSaveModal();
      await saveCurrentFile();
    };
  }
  if (els.saveChoiceCopyBtn) {
    els.saveChoiceCopyBtn.onclick = async () => {
      closeSaveModal();
      await saveCopyOrExport();
    };
  }
  if (els.saveChoiceOverwriteBtn) {
    els.saveChoiceOverwriteBtn.onclick = async () => {
      closeSaveModal();
      await overwriteOriginalFile();
    };
  }
}

/* ---------- FLOATING SELECTION POPUP (COPY + 4 HIGHLIGHT COLORS) ---------- */
function hideSelectionPopup() {
  els.selectionPopup.style.display = 'none';
}

function updateSelectionPopup() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
    if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
  hideSelectionPopup();
    return;
  }
  const text = sel.toString().trim();
  if (!text) {
    if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
  hideSelectionPopup();
    return;
  }
  const range = sel.getRangeAt(0);
  const anchorEl = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  if (anchorEl?.closest?.('.pdf-text-note')) {
    if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
  hideSelectionPopup();
    return;
  }
  if (!els.viewerHost.contains(range.commonAncestorContainer)) {
    if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
  hideSelectionPopup();
    return;
  }
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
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
      if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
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
els.btnOpenHero.onclick = openFilePicker;
if (els.btnOpenFolderHero) {
  els.btnOpenFolderHero.onclick = () => {
    openDrawerPane('folder');
    els.fdPickBtn?.click();
  };
}
if (els.btnCmdPaletteHero) {
  els.btnCmdPaletteHero.onclick = () => openCommandPalette();
}

/* ---------- QUICK COMMAND PALETTE (CTRL+K / CTRL+P) ---------- */
let cmdPaletteItems = [];
let cmdPaletteActiveIdx = 0;

function getCommandPaletteEntries() {
  const entries = [];
  for (const t of state.tabs) {
    const title = t.title || t.resp?.name || 'Untitled';
    const sub = t.resp?.path || (t.isMemoryOnly ? 'Opened in memory' : '');
    entries.push({
      section: 'Open Tabs',
      title,
      subtitle: sub || (t.dirty ? 'Unsaved changes' : 'Switch to open tab'),
      badge: t.id === state.activeTabId ? 'Active Tab' : 'Tab',
      keywords: `tab open ${title} ${sub}`,
      run: () => switchToTab(t.id)
    });
  }

  const actions = [
    {
      title: 'Open File',
      subtitle: 'Browse for one or more files on disk',
      badge: 'Ctrl+O',
      keywords: 'open file browse picker',
      run: () => openFilePicker()
    },
    {
      title: 'Open Folder',
      subtitle: 'Open a folder in the left Explorer drawer',
      badge: 'Folder',
      keywords: 'open folder directory explorer',
      run: () => {
        openDrawerPane('folder');
        els.fdPickBtn?.click();
      }
    },
    {
      title: 'Search Folder',
      subtitle: 'Search text across all files inside a folder',
      badge: 'Ctrl+Shift+F',
      keywords: 'search folder find grep directory',
      run: () => openFolderSearchModal()
    },
    {
      title: 'Toggle Split View',
      subtitle: state.splitMode ? 'Exit side-by-side Split View' : 'Open side-by-side Split View',
      badge: 'Split',
      keywords: 'split view compare side by side',
      run: () => toggleSplitMode()
    },
    {
      title: 'Switch to Smart View',
      subtitle: 'Render active file in Smart View',
      badge: 'View',
      keywords: 'view smart auto',
      run: () => switchViewMode('auto')
    },
    {
      title: 'Switch to Text View',
      subtitle: 'Render active file as plain text',
      badge: 'View',
      keywords: 'view text plain source',
      run: () => switchViewMode('text')
    },
    {
      title: 'Switch to Strings View',
      subtitle: 'Inspect extracted printable strings',
      badge: 'View',
      keywords: 'view strings binary extract',
      run: () => switchViewMode('strings')
    },
    {
      title: 'Switch to Hex View',
      subtitle: 'Inspect raw hexadecimal bytes',
      badge: 'View',
      keywords: 'view hex binary bytes',
      run: () => switchViewMode('hex')
    },
    {
      title: 'Switch to Info View',
      subtitle: 'Inspect file metadata, hashes, and format details',
      badge: 'View',
      keywords: 'view info metadata exif hash',
      run: () => switchViewMode('info')
    },
    {
      title: 'Toggle Edit Mode',
      subtitle: state.editMode ? 'Finish editing annotations/text' : 'Enter Editing Mode on active file',
      badge: 'Edit',
      keywords: 'edit mode annotate highlight pencil text',
      run: () => {
        if (!state.resp || !canEditCurrentFile(state.resp, state.parsed)) {
          els.statusLeft.textContent = 'Edit Mode is available when an editable document, PDF, text, or image is open.';
          return;
        }
        els.btnEdit?.click();
      }
    },
    {
      title: 'Extract Text (OCR)',
      subtitle: 'Run 100% offline Tesseract OCR on the active PDF page or image',
      badge: 'OCR',
      keywords: 'ocr extract text scan tesseract pdf image',
      run: () => {
        const btns = Array.from(document.querySelectorAll('#subbarLeft button, #viewerHost button'));
        const ocrBtn = btns.find((b) => {
          const txt = (b.textContent || '').trim();
          return txt === 'Extract Text (OCR)' || txt === 'OCR Page';
        });
        if (ocrBtn) ocrBtn.click();
        else els.statusLeft.textContent = 'Extract Text (OCR) is available when viewing an image or PDF page.';
      }
    },
    {
      title: 'Toggle Theme (Light / Dark / System)',
      subtitle: `Current: ${document.documentElement.dataset.themeChoice || 'system'}`,
      badge: 'Theme',
      keywords: 'theme light dark system appearance',
      run: () => {
        const order = ['light', 'dark', 'system'];
        const cur = document.documentElement.dataset.themeChoice || 'system';
        const next = order[(order.indexOf(cur) + 1) % order.length];
        applyTheme(next);
      }
    },
    {
      title: 'Theme: Light',
      subtitle: 'Switch appearance to Light mode',
      badge: 'Theme',
      keywords: 'theme light paper',
      run: () => applyTheme('light')
    },
    {
      title: 'Theme: Dark',
      subtitle: 'Switch appearance to Dark mode',
      badge: 'Theme',
      keywords: 'theme dark',
      run: () => applyTheme('dark')
    },
    {
      title: 'Theme: System',
      subtitle: 'Follow operating system Light/Dark preference',
      badge: 'Theme',
      keywords: 'theme system auto',
      run: () => applyTheme('system')
    },
    {
      title: 'Toggle Full Screen',
      subtitle: state.readerFullscreen ? 'Exit Full Screen Book Mode' : 'Enter Full Screen reading mode',
      badge: 'F11',
      keywords: 'fullscreen full screen book mode',
      run: () => {
        if (state.resp) setReaderFullscreen(!state.readerFullscreen);
        else els.btnFullscreen?.click();
      }
    }
  ];

  for (const a of actions) {
    entries.push({ ...a, section: 'App Actions' });
  }
  return entries;
}

function renderCommandPaletteList() {
  if (!els.cmdPaletteList) return;
  const q = (els.cmdPaletteInput?.value || '').trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const all = getCommandPaletteEntries();
  cmdPaletteItems = terms.length === 0
    ? all
    : all.filter((item) => {
        const hay = `${item.section} ${item.title} ${item.subtitle || ''} ${item.keywords || ''}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      });

  if (cmdPaletteActiveIdx >= cmdPaletteItems.length) {
    cmdPaletteActiveIdx = Math.max(0, cmdPaletteItems.length - 1);
  }
  els.cmdPaletteList.innerHTML = '';

  if (cmdPaletteItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'cmd-palette-empty';
    empty.textContent = 'No matching open tabs or actions.';
    els.cmdPaletteList.appendChild(empty);
    return;
  }

  let lastSection = null;
  cmdPaletteItems.forEach((item, idx) => {
    if (item.section !== lastSection) {
      lastSection = item.section;
      const hdr = document.createElement('div');
      hdr.className = 'cmd-palette-section';
      hdr.textContent = item.section;
      els.cmdPaletteList.appendChild(hdr);
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `cmd-palette-item${idx === cmdPaletteActiveIdx ? ' active' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', idx === cmdPaletteActiveIdx ? 'true' : 'false');
    btn.innerHTML = `
      <div class="cmd-palette-item-main">
        <span class="cmd-palette-item-title">${escapeHtml(item.title)}</span>
        ${item.subtitle ? `<span class="cmd-palette-item-sub">${escapeHtml(item.subtitle)}</span>` : ''}
      </div>
      ${item.badge ? `<span class="cmd-palette-badge">${escapeHtml(item.badge)}</span>` : ''}
    `;
    btn.onmouseenter = () => {
      cmdPaletteActiveIdx = idx;
      for (const node of els.cmdPaletteList.querySelectorAll('.cmd-palette-item')) {
        node.classList.toggle('active', node === btn);
      }
    };
    btn.onclick = () => executeCommandPaletteItem(idx);
    els.cmdPaletteList.appendChild(btn);
  });

  const activeEl = els.cmdPaletteList.querySelector('.cmd-palette-item.active');
  activeEl?.scrollIntoView({ block: 'nearest' });
}

function executeCommandPaletteItem(idx) {
  const item = cmdPaletteItems[idx];
  if (!item) return;
  closeCommandPalette();
  item.run();
}

function openCommandPalette() {
  if (!els.cmdPaletteModal || !els.cmdPaletteInput) return;
  cmdPaletteActiveIdx = 0;
  els.cmdPaletteInput.value = '';
  els.cmdPaletteModal.style.display = 'flex';
  renderCommandPaletteList();
  setTimeout(() => els.cmdPaletteInput?.focus(), 0);
}

function closeCommandPalette() {
  if (!els.cmdPaletteModal) return;
  els.cmdPaletteModal.style.display = 'none';
}

if (els.cmdPaletteInput) {
  els.cmdPaletteInput.addEventListener('input', () => {
    cmdPaletteActiveIdx = 0;
    renderCommandPaletteList();
  });
  els.cmdPaletteInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (cmdPaletteItems.length > 0) {
        cmdPaletteActiveIdx = (cmdPaletteActiveIdx + 1) % cmdPaletteItems.length;
        renderCommandPaletteList();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (cmdPaletteItems.length > 0) {
        cmdPaletteActiveIdx = (cmdPaletteActiveIdx - 1 + cmdPaletteItems.length) % cmdPaletteItems.length;
        renderCommandPaletteList();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      executeCommandPaletteItem(cmdPaletteActiveIdx);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeCommandPalette();
    }
  });
}
if (els.cmdPaletteModal) {
  els.cmdPaletteModal.addEventListener('click', (e) => {
    if (e.target === els.cmdPaletteModal) closeCommandPalette();
  });
}
els.btnSave.onclick = openSaveChoiceModal;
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
  if (state.resp?.kind === 'pdf' && state.mode === 'auto' && state.pdfState?.setEditMode && state.pdfState.setEditMode(state.editMode)) {
    document.body.classList.toggle('is-editing-mode', Boolean(state.editMode));
    els.btnEdit.classList.toggle('btn-primary', state.editMode);
    els.btnEdit.textContent = state.editMode ? 'Editing (Done)' : 'Edit';
    els.btnSave.style.display = 'inline-flex';
    return;
  }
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

if (els.btnReveal) els.btnReveal.onclick = () => { if (state.filePath) invoke('reveal_in_folder', { filePath: state.filePath }); };
if (els.btnSubBackArchive) els.btnSubBackArchive.onclick = goBackArchive;

async function switchViewMode(nextMode) {
  if (!state.resp && !state.filePath) return;
  if (state.mode === nextMode && !state.editMode) return;
  if (state.editMode && !(await ensureSafeToLeave())) return;
  state.mode = nextMode;
  state.editMode = false;
  state.activeHlColor = null;
  if (typeof hideEraserDomCursor === 'function') hideEraserDomCursor();
  hideSelectionPopup();
  // Hex and Info only depend on file metadata / range reads unless current state is an error placeholder
  if ((nextMode === 'hex' || nextMode === 'info') && state.resp && state.resp.kind !== 'error') {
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

  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key.toLowerCase() === 'k' || e.key.toLowerCase() === 'p')) {
    e.preventDefault();
    if (els.cmdPaletteModal && els.cmdPaletteModal.style.display !== 'none') {
      closeCommandPalette();
    } else {
      openCommandPalette();
    }
    return;
  }

  if (e.key === 'Escape' && els.cmdPaletteModal && els.cmdPaletteModal.style.display !== 'none') {
    e.preventDefault();
    closeCommandPalette();
    return;
  }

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
  } else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) {
    if (state.editMode && state.redoFn) {
      e.preventDefault();
      state.redoFn();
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
  } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    openFolderSearchModal();
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'f') {
    if (els.findBox.style.display !== 'none') {
      e.preventDefault();
      els.findInput.focus();
      els.findInput.select();
    }
  } else if (!isTyping && state.keyNavFn && state.keyNavFn(e)) {
    return;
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
if (els.splitDiffBtn) {
  els.splitDiffBtn.onclick = async () => {
    state.splitDiffMode = !state.splitDiffMode;
    els.splitDiffBtn.classList.toggle('btn-primary', state.splitDiffMode);
    els.splitDiffBtn.textContent = state.splitDiffMode ? 'Diff: ON' : 'Diff';
    await renderSplitPane();
  };
}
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
  state.splitSelectedPane = nextVal ? 'left' : null;
  els.viewerHost.classList.toggle('split-pane-selected', Boolean(nextVal));
  els.splitPane?.classList.remove('split-pane-selected');
  document.body.classList.toggle('split-has-selection', Boolean(nextVal));
  document.body.classList.toggle('split-reading-mode', state.splitMode);
  if (els.btnSplit) els.btnSplit.classList.toggle('btn-primary', state.splitMode);
  if (els.splitSubControls) els.splitSubControls.style.display = state.splitMode ? 'inline-flex' : 'none';

  if (!state.splitMode) {
    state.splitDiffMode = false;
    if (els.splitDiffBtn) {
      els.splitDiffBtn.classList.remove('btn-primary');
      els.splitDiffBtn.textContent = 'Diff';
    }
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

  snapshotActiveTab();
  const hasValidOtherTab = state.splitTabId && state.tabs.some(t => t.id === state.splitTabId && t.id !== state.activeTabId);
  if (!hasValidOtherTab && (!state.splitFilePath || !state.tabs.some(t => t.filePath === state.splitFilePath))) {
    const curIdx = state.tabs.findIndex(t => t.id === state.activeTabId);
    const nextTab = state.tabs.length >= 2
      ? state.tabs[(curIdx >= 0 ? curIdx + 1 : 0) % state.tabs.length]
      : null;
    if (nextTab) {
      state.splitTabId = nextTab.id;
      state.splitFilePath = nextTab.filePath;
      state.splitArchiveEntry = nextTab.archiveEntry || null;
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

  const splitTab = state.tabs.find(t => t.id === state.splitTabId) ||
    (state.splitFilePath ? state.tabs.find(t => t.filePath === state.splitFilePath && (t.archiveEntry || null) === (state.splitArchiveEntry || null)) : null);
  const tabMem = splitTab
    ? (splitTab.id === state.activeTabId
      ? {
          resp: state.resp,
          parsed: state.parsed,
          rawBytes: state.rawBytes || splitTab.pdfDraft?.currentBytes || state.resp?.rawBytes || null,
          editableText: state.editableText,
          pdfDraft: splitTab.pdfDraft
        }
      : {
          resp: splitTab.resp,
          parsed: splitTab.parsed,
          rawBytes: splitTab.rawBytes || splitTab.pdfDraft?.currentBytes || splitTab.resp?.rawBytes || null,
          editableText: splitTab.editableText,
          pdfDraft: splitTab.pdfDraft
        })
    : null;

  if (!state.splitFilePath && !tabMem?.resp) {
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
    // Prefer already-loaded in-memory tab resp/bytes so multi-selected open tabs NEVER trigger redundant disk access checks
    const resp = tabMem?.resp || await invoke('open_and_read_file', {
      req: {
        filePath: state.splitFilePath,
        mode: 'auto',
        encoding: 'auto',
        archiveEntry: state.splitArchiveEntry || null
      }
    });
    if (splitTab && !splitTab.resp) splitTab.resp = resp;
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
      const inMemPdfBytes = tabMem?.pdfDraft?.currentBytes || tabMem?.rawBytes || resp.rawBytes || null;
      const splitPw = tabMem?.pdfDraft?.pdfPassword || null;
      if (inMemPdfBytes) {
        pdfDoc = await pdfjsLib.getDocument(splitPw ? { data: inMemPdfBytes.slice(), password: splitPw, isEvalSupported: false } : { data: inMemPdfBytes.slice(), isEvalSupported: false }).promise;
      } else if (!state.splitArchiveEntry && resp.meta.size > 40 * 1024 * 1024) {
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
        pdfDoc = await pdfjsLib.getDocument({ length: resp.meta.size, range: t, rangeChunkSize: chunkSz, isEvalSupported: false }).promise;
      } else {
        const rawBuf = await invoke('read_file_bytes', {
          filePath: state.splitFilePath,
          archiveEntry: state.splitArchiveEntry || null,
          offset: null,
          length: null
        });
        const u8 = new Uint8Array(rawBuf);
        if (splitTab) splitTab.rawBytes = u8;
        pdfDoc = await pdfjsLib.getDocument({ data: u8.slice(), isEvalSupported: false }).promise;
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

    if (resp.kind === 'zip_or_office' || resp.kind === 'spreadsheet') {
      let parsed = tabMem?.parsed;
      if (!parsed) {
        let u8 = tabMem?.rawBytes;
        if (!u8) {
          const rawBuf = await invoke('read_file_bytes', {
            filePath: state.splitFilePath,
            archiveEntry: state.splitArchiveEntry || null,
            offset: null,
            length: null
          });
          u8 = new Uint8Array(rawBuf);
          if (splitTab) splitTab.rawBytes = u8;
        }
        if (seq !== splitRenderSeq) return;
        parsed = resp.kind === 'spreadsheet'
          ? await parseInWorker('spreadsheet', { bytes: u8, formatLabel: resp.formatLabel })
          : await parseInWorker('zip_or_office', { bytes: u8, resp });
        if (splitTab) splitTab.parsed = parsed;
      }
      if (seq !== splitRenderSeq) return;
      const wrap = document.createElement('div');
      wrap.className = 'paper-wrap';
      const paper = document.createElement('div');
      paper.className = 'paper';
      if (parsed.html) paper.innerHTML = sanitizeHtml(parsed.html);
      else if (parsed.slides) paper.innerHTML = parsed.slides.map(s => `<h3>Slide ${s.number}</h3><p>${escapeHtml(s.paragraphs.join('\n'))}</p>`).join('');
      else if (parsed.chapters) paper.innerHTML = parsed.chapters.map(c => sanitizeHtml(c.html)).join('<hr>');
      else if (parsed.sheets) {
        paper.innerHTML = parsed.sheets.map(sh => `<h3>${escapeHtml(sh.name)}</h3><pre style="white-space:pre-wrap;font-size:12px;">${escapeHtml(sh.rows.slice(0, 200).map(r => r.join('\t')).join('\n'))}</pre>`).join('<hr>');
      }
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
      let u8 = tabMem?.rawBytes || resp.rawBytes || null;
      if (!u8) {
        const rawBuf = await invoke('read_file_bytes', {
          filePath: state.splitFilePath,
          archiveEntry: state.splitArchiveEntry || null,
          offset: null,
          length: null
        });
        u8 = new Uint8Array(rawBuf);
        if (splitTab) splitTab.rawBytes = u8;
      }
      if (seq !== splitRenderSeq) return;
      const url = URL.createObjectURL(new Blob([u8], { type: resp.meta.mime || 'image/png' }));
      const img = document.createElement('img');
      img.src = url;
      img.style.cssText = 'max-width:100%;height:auto;margin:auto;padding:16px;';
      body.appendChild(img);
      return;
    }

    const rightText = (typeof tabMem?.editableText === 'string' && tabMem.editableText.length > 0)
      ? tabMem.editableText
      : resp.kind === 'rtf'
        ? stripRtf(resp.text || '')
        : (resp.text || (resp.strings ? resp.strings.map(s => s.text).join('\n') : ''));

    if (state.splitDiffMode) {
      const leftText = state.resp
        ? (state.editableText !== null && state.editableText !== undefined ? state.editableText : extractPlainTextForEdit(state.resp, state.parsed))
        : '';
      const diff = computeLineDiff(leftText, rightText);
      const wrap = document.createElement('div');
      wrap.className = 'diff-wrap';
      const summary = document.createElement('div');
      summary.className = 'diff-summary';
      summary.innerHTML = `<strong>Line Diff</strong> <span class="diff-stat-add">+${diff.added} added</span> <span class="diff-stat-del">-${diff.removed} removed</span>${diff.truncated ? ' <span class="format-chip">Capped at 3,000 lines</span>' : ''}`;
      const diffScroll = document.createElement('div');
      diffScroll.className = 'diff-scroll';
      const tbl = document.createElement('table');
      tbl.className = 'diff-table';
      const tbody = document.createElement('tbody');
      const frag = document.createDocumentFragment();
      for (const row of diff.rows) {
        const tr = document.createElement('tr');
        tr.className = `diff-row-${row.type}`;
        const lNo = document.createElement('td'); lNo.className = 'dln d-left'; lNo.textContent = row.leftNo ?? '';
        const lTx = document.createElement('td'); lTx.className = 'd-left'; lTx.textContent = row.leftLine || '';
        const rNo = document.createElement('td'); rNo.className = 'dln d-right'; rNo.textContent = row.rightNo ?? '';
        const rTx = document.createElement('td'); rTx.className = 'd-right'; rTx.textContent = row.rightLine || '';
        tr.appendChild(lNo); tr.appendChild(lTx); tr.appendChild(rNo); tr.appendChild(rTx);
        frag.appendChild(tr);
      }
      tbody.appendChild(frag);
      tbl.appendChild(tbody);
      diffScroll.appendChild(tbl);
      wrap.appendChild(summary);
      wrap.appendChild(diffScroll);
      body.style.overflow = 'hidden';
      body.appendChild(wrap);
      splitBodyEl = diffScroll;
      return;
    }

    const pre = document.createElement('pre');
    pre.style.cssText = 'margin:0;padding:16px;font-family:var(--mono);font-size:12.5px;line-height:1.55;white-space:pre-wrap;user-select:text;';
    pre.textContent = rightText || 'Preview unavailable in split view.';
    body.appendChild(pre);
  } catch (err) {
    body.innerHTML = `<div class="reader-scroll"><div class="info-card"><h3>Unable to load comparison file</h3><p>${escapeHtml(err?.message || String(err))}</p></div></div>`;
  }
}

/* ---------- COLLAPSIBLE LEFT ACTIVITY RAIL & DRAWER (FOLDER / SEARCH / BOOKMARKS) ---------- */
let activeDrawerTab = null; // 'folder' | 'search' | 'bookmarks' | null
let drawerRootFolder = null;
let drawerCurrentFolder = null;
let selectedSearchFolder = null;

function syncRailButtons() {
  els.railFolderBtn?.classList.toggle('active', activeDrawerTab === 'folder');
  els.railSearchBtn?.classList.toggle('active', activeDrawerTab === 'search');
  els.railBookmarksBtn?.classList.toggle('active', activeDrawerTab === 'bookmarks');
}

function closeActivityDrawer() {
  activeDrawerTab = null;
  if (els.activityDrawer) els.activityDrawer.style.display = 'none';
  syncRailButtons();
}

async function loadFolderDrawerDir(dirPath) {
  if (!drawerRootFolder || !els.fdList) return;
  drawerCurrentFolder = dirPath || drawerRootFolder;
  if (els.fdPathRow) els.fdPathRow.textContent = drawerCurrentFolder;
  if (els.fdUpBtn) {
    els.fdUpBtn.style.display = drawerCurrentFolder !== drawerRootFolder ? 'inline-flex' : 'none';
  }
  els.fdList.innerHTML = '<div style="padding:8px;color:var(--text-muted);font-size:12px;">Loading...</div>';
  try {
    const entries = await invoke('list_folder_files', {
      rootFolder: drawerRootFolder,
      subFolder: drawerCurrentFolder
    });
    els.fdList.innerHTML = '';
    if (!entries.length) {
      els.fdList.innerHTML = '<div style="padding:10px;color:var(--text-muted);font-size:12px;">Empty folder</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'fd-item';
      row.innerHTML = `<span class="fd-item-name">${entry.isDir ? '📁' : '📄'} ${escapeHtml(entry.name)}</span><span class="fd-item-meta">${entry.isDir ? 'Folder' : formatBytes(entry.size)}</span>`;
      row.onclick = async () => {
        if (entry.isDir) {
          await loadFolderDrawerDir(entry.path);
          return;
        }
        try {
          const authPath = await invoke('authorize_folder_match', {
            folderPath: drawerRootFolder,
            filePath: entry.path
          });
          await openPath(authPath);
        } catch (err) {
          els.statusLeft.textContent = `Could not open file: ${err}`;
        }
      };
      frag.appendChild(row);
    }
    els.fdList.appendChild(frag);
  } catch (err) {
    els.fdList.innerHTML = `<div style="padding:10px;color:#fca5a5;font-size:12px;">${escapeHtml(String(err))}</div>`;
  }
}

function openDrawerPane(pane) {
  if (activeDrawerTab === pane) {
    closeActivityDrawer();
    return;
  }
  activeDrawerTab = pane;
  if (els.activityDrawer) els.activityDrawer.style.display = 'flex';
  if (els.drawerPaneFolder) els.drawerPaneFolder.style.display = pane === 'folder' ? 'flex' : 'none';
  if (els.drawerPaneSearch) els.drawerPaneSearch.style.display = pane === 'search' ? 'flex' : 'none';
  if (els.drawerPaneBookmarks) els.drawerPaneBookmarks.style.display = pane === 'bookmarks' ? 'flex' : 'none';
  if (els.drawerTitle) {
    els.drawerTitle.textContent = pane === 'folder' ? 'Folder Explorer' : pane === 'search' ? 'Search Folder' : 'Bookmarks';
  }
  syncRailButtons();

  if (pane === 'bookmarks') {
    renderBookmarksDrawerList();
    setTimeout(() => els.bmLabelInput?.focus(), 30);
  } else if (pane === 'search') {
    setTimeout(() => els.fsQueryInput?.focus(), 30);
  }
}

function renderBookmarksDrawerList() {
  if (!els.bmList) return;
  els.bmList.innerHTML = '';
  if (!state.filePath || state.archiveEntry) {
    els.bmList.innerHTML = '<div style="padding:10px;color:var(--text-muted);font-size:12px;">Open a local file to save &amp; view bookmarks.</div>';
    return;
  }
  const list = state.readingState?.bookmarks || [];
  if (list.length === 0) {
    els.bmList.innerHTML = '<div style="padding:10px;color:var(--text-muted);font-size:12px;">No bookmarks saved for this file yet.</div>';
    return;
  }
  for (const bm of list) {
    const row = document.createElement('div');
    row.className = 'bm-item';
    const main = document.createElement('div');
    main.className = 'bm-item-main';
    const parts = [];
    if (bm.page) parts.push(`Page ${bm.page}`);
    if (bm.chapter != null) parts.push(`Chapter ${bm.chapter + 1}`);
    if (bm.scrollTop != null) parts.push(`Scroll ${Math.round(bm.scrollTop)}px`);
    main.innerHTML = `<div class="bm-item-title">${escapeHtml(bm.label)}</div><div class="bm-item-meta">${escapeHtml(parts.join(' • ') || 'Saved position')}</div>`;
    main.onclick = () => state.jumpPositionFn?.(bm);
    const del = makeBtn('×', async () => {
      if (!state.readingState) return;
      state.readingState.bookmarks = (state.readingState.bookmarks || []).filter(x => x.id !== bm.id);
      await invoke('save_bookmarks', { filePath: state.filePath, bookmarks: state.readingState.bookmarks });
      renderBookmarksDrawerList();
    });
    del.classList.add('btn-danger');
    row.appendChild(main);
    row.appendChild(del);
    els.bmList.appendChild(row);
  }
}

if (els.railFolderBtn) els.railFolderBtn.onclick = () => openDrawerPane('folder');
if (els.railSearchBtn) els.railSearchBtn.onclick = () => openDrawerPane('search');
if (els.railBookmarksBtn) els.railBookmarksBtn.onclick = () => openDrawerPane('bookmarks');
if (els.drawerCloseBtn) els.drawerCloseBtn.onclick = closeActivityDrawer;

if (els.fdPickBtn) {
  els.fdPickBtn.onclick = async () => {
    try {
      const folder = await invoke('pick_open_folder', { title: 'Open Folder in Explorer Drawer' });
      if (folder) {
        drawerRootFolder = folder;
        selectedSearchFolder = selectedSearchFolder || folder;
        if (els.fsFolderPath && !els.fsFolderPath.dataset.chosen) els.fsFolderPath.textContent = folder;
        await loadFolderDrawerDir(folder);
      }
    } catch (err) {
      els.statusLeft.textContent = `Folder error: ${err}`;
    }
  };
}
if (els.fdUpBtn) {
  els.fdUpBtn.onclick = async () => {
    if (!drawerCurrentFolder || !drawerRootFolder || drawerCurrentFolder === drawerRootFolder) return;
    const trimmed = drawerCurrentFolder.replace(/[\\/]+$/, '');
    const sepIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    const parent = sepIdx > 0 ? trimmed.slice(0, sepIdx) : drawerRootFolder;
    await loadFolderDrawerDir(parent.length >= drawerRootFolder.length ? parent : drawerRootFolder);
  };
}

if (els.bmAddBtn) {
  els.bmAddBtn.onclick = async () => {
    if (!state.filePath || state.archiveEntry) return;
    state.saveProgressFn?.();
    const prog = state.readingState?.progress || {};
    const rawLbl = (els.bmLabelInput?.value || '').trim();
    const label = rawLbl || (prog.page ? `Page ${prog.page}` : prog.chapter != null ? `Chapter ${prog.chapter + 1}` : 'Bookmark');
    const bm = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      label,
      page: prog.page ?? null,
      chapter: prog.chapter ?? null,
      scrollTop: state.activeScrollEl ? Math.round(state.activeScrollEl.scrollTop) : (prog.scrollTop ?? null),
      createdAt: Math.floor(Date.now() / 1000)
    };
    if (!state.readingState) state.readingState = { progress: null, bookmarks: [] };
    state.readingState.bookmarks = [bm, ...(state.readingState.bookmarks || [])];
    await invoke('save_bookmarks', { filePath: state.filePath, bookmarks: state.readingState.bookmarks });
    if (els.bmLabelInput) els.bmLabelInput.value = '';
    renderBookmarksDrawerList();
  };
}

function openFolderSearchModal() {
  if (activeDrawerTab !== 'search') openDrawerPane('search');
  else setTimeout(() => els.fsQueryInput?.focus(), 30);
}

async function runFolderSearchQuery() {
  if (!selectedSearchFolder) {
    els.fsStatus.textContent = 'Please choose a folder first.';
    return;
  }
  const q = (els.fsQueryInput?.value || '').trim();
  if (!q) {
    els.fsStatus.textContent = 'Enter a search query.';
    return;
  }
  els.fsStatus.textContent = 'Searching files locally...';
  els.fsResults.innerHTML = '';
  try {
    const res = await invoke('search_folder', {
      folderPath: selectedSearchFolder,
      query: q,
      caseSensitive: Boolean(els.fsCaseChk?.checked),
      maxResults: 250
    });
    els.fsStatus.textContent = `${res.matches.length} match(es) across ${res.scannedFiles} file(s)${res.truncated ? ' (capped)' : ''}.`;
    if (res.matches.length === 0) {
      els.fsResults.innerHTML = '<div style="padding:10px;color:var(--text-muted);font-size:12px;">No matching lines found.</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const m of res.matches) {
      const card = document.createElement('div');
      card.className = 'fs-hit';
      card.innerHTML = `<div class="fs-hit-head"><span>${escapeHtml(m.relPath)}</span><span>L${m.lineNumber}</span></div><div class="fs-hit-line">${escapeHtml(m.preview)}</div>`;
      card.onclick = async () => {
        try {
          const authPath = await invoke('authorize_folder_match', {
            folderPath: res.folder,
            filePath: m.filePath
          });
          await openPath(authPath);
          if (els.findBox.style.display !== 'none' && els.findInput) {
            els.findInput.value = q;
            state.findQuery = q;
            state.searchCtrl?.onQuery?.(q);
          }
        } catch (err) {
          els.fsStatus.textContent = `Could not open match: ${err}`;
        }
      };
      frag.appendChild(card);
    }
    els.fsResults.appendChild(frag);
  } catch (err) {
    els.fsStatus.textContent = `Search failed: ${err}`;
  }
}

if (els.fsPickBtn) {
  els.fsPickBtn.onclick = async () => {
    try {
      const folder = await invoke('pick_open_folder', { title: 'Choose Folder to Search' });
      if (folder) {
        selectedSearchFolder = folder;
        drawerRootFolder = drawerRootFolder || folder;
        els.fsFolderPath.textContent = folder;
        els.fsFolderPath.dataset.chosen = '1';
        els.fsStatus.textContent = 'Folder selected. Enter query & press Enter.';
        els.fsQueryInput?.focus();
      }
    } catch (err) {
      els.fsStatus.textContent = `Folder error: ${err}`;
    }
  };
  els.fsRunBtn.onclick = runFolderSearchQuery;
  els.fsQueryInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); runFolderSearchQuery(); }
  });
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
    els.themeFoldLabel.textContent = cap;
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
    els.settingsFold?.classList.remove('open');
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

if (els.btnSettings && els.settingsFold) {
  els.btnSettings.addEventListener('click', (e) => {
    e.stopPropagation();
    els.themeFold?.classList.remove('open');
    els.settingsFold.classList.toggle('open');
  });
  document.addEventListener('click', (e) => {
    if (els.settingsFold.classList.contains('open') && !els.settingsFold.contains(e.target)) {
      els.settingsFold.classList.remove('open');
    }
  });
  if (els.setClearRecentBtn) {
    els.setClearRecentBtn.onclick = () => {
      els.settingsFold.classList.remove('open');
      els.btnClearRecent?.click();
    };
  }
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
            errorMessage: null,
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
