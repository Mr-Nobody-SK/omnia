/* Offline Font Waterfall & Interactive 3D / CAD (Three.js) Viewers */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { escapeHtml } from './parsers.js';

function parseSfntMetadata(bytes) {
  const info = { family: '', subfamily: '', version: '', copyright: '', license: '', numGlyphs: null, weight: null };
  try {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (tag !== 'OTTO' && tag !== 'true' && !(bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0)) {
      return info;
    }
    const numTables = dv.getUint16(4, false);
    const tables = {};
    for (let i = 0; i < numTables && 12 + i * 16 + 16 <= bytes.length; i++) {
      const off = 12 + i * 16;
      const tName = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
      tables[tName] = { offset: dv.getUint32(off + 8, false), length: dv.getUint32(off + 12, false) };
    }
    if (tables.maxp && tables.maxp.offset + 6 <= bytes.length) {
      info.numGlyphs = dv.getUint16(tables.maxp.offset + 4, false);
    }
    if (tables['OS/2'] && tables['OS/2'].offset + 6 <= bytes.length) {
      info.weight = dv.getUint16(tables['OS/2'].offset + 4, false);
    }
    if (tables.name && tables.name.offset + 6 <= bytes.length) {
      const base = tables.name.offset;
      const count = dv.getUint16(base + 2, false);
      const strOff = base + dv.getUint16(base + 4, false);
      for (let i = 0; i < count; i++) {
        const rec = base + 6 + i * 12;
        if (rec + 12 > bytes.length) break;
        const pid = dv.getUint16(rec, false);
        const nid = dv.getUint16(rec + 6, false);
        const len = dv.getUint16(rec + 8, false);
        const off = strOff + dv.getUint16(rec + 10, false);
        if (off + len > bytes.length) continue;
        const slice = bytes.subarray(off, off + len);
        let decoded = '';
        if (pid === 3 || pid === 0) {
          decoded = new TextDecoder('utf-16be', { fatal: false }).decode(slice);
        } else {
          decoded = new TextDecoder('latin1', { fatal: false }).decode(slice);
        }
        decoded = decoded.replace(/\0/g, '').trim();
        if (!decoded) continue;
        if (nid === 1 && !info.family) info.family = decoded;
        if (nid === 2 && !info.subfamily) info.subfamily = decoded;
        if (nid === 5 && !info.version) info.version = decoded;
        if (nid === 0 && !info.copyright) info.copyright = decoded;
        if ((nid === 13 || nid === 14) && !info.license) info.license = decoded;
      }
    }
  } catch {}
  return info;
}

export async function renderFontViewer({ viewerHost, subbarLeft, meta, bytes, setActiveScroll }) {
  const fontMeta = parseSfntMetadata(bytes);
  const faceName = `OmniaFont_${Date.now()}`;
  const blobUrl = URL.createObjectURL(new Blob([bytes], { type: meta.mime || 'font/ttf' }));
  let loadedFace = null;

  try {
    const face = new FontFace(faceName, `url(${blobUrl})`);
    loadedFace = await face.load();
    document.fonts.add(loadedFace);
  } catch (err) {
    URL.revokeObjectURL(blobUrl);
    viewerHost.innerHTML = `<div class="reader-scroll"><div class="info-card"><h3>Unable to load font preview</h3><p>${escapeHtml(String(err))}</p></div></div>`;
    return;
  }

  let sampleText = 'The quick brown fox jumps over the lazy dog 0123456789 !@#$%&*()';
  const wrap = document.createElement('div');
  wrap.className = 'reader-scroll';
  viewerHost.appendChild(wrap);
  setActiveScroll(wrap);

  const cleanupObs = new MutationObserver(() => {
    if (!wrap.isConnected) {
      if (loadedFace) document.fonts.delete(loadedFace);
      URL.revokeObjectURL(blobUrl);
      cleanupObs.disconnect();
    }
  });
  cleanupObs.observe(viewerHost, { childList: true });

  subbarLeft.innerHTML = '';
  const sampleIn = document.createElement('input');
  sampleIn.className = 'text-input';
  sampleIn.style.width = '340px';
  sampleIn.value = sampleText;
  sampleIn.placeholder = 'Custom preview text...';
  subbarLeft.appendChild(sampleIn);

  const draw = () => {
    wrap.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'font-viewer-wrap';

    const metaCard = document.createElement('div');
    metaCard.className = 'info-card';
    metaCard.innerHTML = `<h3>Font Metadata</h3>
      <div class="kv-row"><span class="kv-key">Family</span><span class="kv-val">${escapeHtml(fontMeta.family || meta.name)}</span></div>
      <div class="kv-row"><span class="kv-key">Style / Subfamily</span><span class="kv-val">${escapeHtml(fontMeta.subfamily || 'Regular')}</span></div>
      <div class="kv-row"><span class="kv-key">Weight</span><span class="kv-val">${escapeHtml(fontMeta.weight ?? '—')}</span></div>
      <div class="kv-row"><span class="kv-key">Glyph Count</span><span class="kv-val">${escapeHtml(fontMeta.numGlyphs != null ? fontMeta.numGlyphs.toLocaleString() : '—')}</span></div>
      <div class="kv-row"><span class="kv-key">Version</span><span class="kv-val">${escapeHtml(fontMeta.version || '—')}</span></div>
      ${fontMeta.license ? `<div class="kv-row"><span class="kv-key">License</span><span class="kv-val">${escapeHtml(fontMeta.license)}</span></div>` : ''}
      ${fontMeta.copyright ? `<div class="kv-row"><span class="kv-key">Copyright</span><span class="kv-val">${escapeHtml(fontMeta.copyright)}</span></div>` : ''}`;
    grid.appendChild(metaCard);

    const wfCard = document.createElement('div');
    wfCard.className = 'info-card';
    wfCard.innerHTML = '<h3>Live Size Waterfall</h3>';
    for (const px of [12, 16, 22, 30, 42, 58, 72]) {
      const row = document.createElement('div');
      row.className = 'font-waterfall-row';
      const lbl = document.createElement('span');
      lbl.className = 'font-size-tag';
      lbl.textContent = `${px}px`;
      const txt = document.createElement('div');
      txt.className = 'font-sample-line';
      txt.style.fontFamily = `"${faceName}", sans-serif`;
      txt.style.fontSize = `${px}px`;
      txt.textContent = sampleText;
      row.appendChild(lbl);
      row.appendChild(txt);
      wfCard.appendChild(row);
    }
    grid.appendChild(wfCard);

    const glyphCard = document.createElement('div');
    glyphCard.className = 'info-card';
    glyphCard.innerHTML = '<h3>Character Set</h3>';
    const glyphGrid = document.createElement('div');
    glyphGrid.className = 'font-glyph-grid';
    glyphGrid.style.fontFamily = `"${faceName}", sans-serif`;
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()-_=+[]{};:\'",.<>/?\\|~`€£¥©®™±×÷∞√∑∆πΩ';
    for (const ch of chars) {
      const cell = document.createElement('div');
      cell.className = 'font-glyph-cell';
      cell.textContent = ch;
      cell.title = `U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
      glyphGrid.appendChild(cell);
    }
    glyphCard.appendChild(glyphGrid);
    grid.appendChild(glyphCard);

    wrap.appendChild(grid);
  };

  sampleIn.oninput = () => {
    sampleText = sampleIn.value || 'Sample text';
    for (const el of wrap.querySelectorAll('.font-sample-line')) el.textContent = sampleText;
  };
  draw();
}

export async function renderModel3dViewer({ viewerHost, subbarLeft, meta, bytes, makeBtn, resolveSiblingAsset = null }) {
  const stage = document.createElement('div');
  stage.className = 'model3d-stage';
  viewerHost.appendChild(stage);

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  } catch (err) {
    viewerHost.innerHTML = `<div class="reader-scroll"><div class="info-card"><h3>WebGL Unavailable</h3><p>${escapeHtml(String(err))}</p></div></div>`;
    return;
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x0f141d, 1);
  stage.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 10000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;

  scene.add(new THREE.AmbientLight(0xffffff, 0.75));
  const dir1 = new THREE.DirectionalLight(0xffffff, 1.15);
  dir1.position.set(6, 10, 7);
  scene.add(dir1);
  const dir2 = new THREE.DirectionalLight(0x7dd3fc, 0.55);
  dir2.position.set(-6, -4, -6);
  scene.add(dir2);

  const gridHelper = new THREE.GridHelper(10, 20, 0x334155, 0x1e293b);
  scene.add(gridHelper);

  let modelRoot = null;
  let wireframe = false;
  let meshCount = 0;
  let vertexCount = 0;
  let triCount = 0;

  const ext = String(meta.extension || '').toLowerCase();
  const createdBlobUrls = [];
  const cleanupBlobs = () => {
    while (createdBlobUrls.length > 0) {
      try { URL.revokeObjectURL(createdBlobUrls.pop()); } catch {}
    }
  };
  try {
    if (ext === '.obj') {
      const txt = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      modelRoot = new OBJLoader().parse(txt);
    } else if (ext === '.stl') {
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const geom = new STLLoader().parse(ab);
      geom.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.45, metalness: 0.25 });
      modelRoot = new THREE.Mesh(geom, mat);
    } else {
      let parseInput = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const resolvedUriMap = new Map();
      const validateGltfUri = async (rawUri) => {
        const uri = String(rawUri || '').trim();
        if (!uri) return uri;
        if (/^(?:data:|blob:)/i.test(uri)) return uri;
        if (/^(?:https?:|file:|\/\/|[A-Za-z]:|[\\/])/i.test(uri)) {
          throw new Error(`Blocked remote or absolute URI ("${uri}") in 3D model: Omnia operates strictly offline.`);
        }
        let decoded = uri;
        try { decoded = decodeURIComponent(uri); } catch {}
        const segments = decoded.split(/[\\/]+/);
        if (decoded.includes('\\') || segments.some(s => s === '..')) {
          throw new Error(`Blocked parent directory traversal URI ("${uri}") in 3D model.`);
        }
        if (resolvedUriMap.has(uri)) return resolvedUriMap.get(uri);
        if (!resolveSiblingAsset) {
          throw new Error(`External glTF asset "${uri}" requires opening this model from an authorized local folder.`);
        }
        const assetBytes = await resolveSiblingAsset(decoded);
        const mime = /\.png$/i.test(decoded) ? 'image/png'
          : /\.jpe?g$/i.test(decoded) ? 'image/jpeg'
          : /\.webp$/i.test(decoded) ? 'image/webp'
          : 'application/octet-stream';
        const bUrl = URL.createObjectURL(new Blob([assetBytes], { type: mime }));
        createdBlobUrls.push(bUrl);
        resolvedUriMap.set(uri, bUrl);
        return bUrl;
      };

      if (ext === '.gltf') {
        const jsonTxt = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        const gltfJson = JSON.parse(jsonTxt);
        for (const list of [gltfJson?.buffers, gltfJson?.images]) {
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            if (item && typeof item.uri === 'string') {
              item.uri = await validateGltfUri(item.uri);
            }
          }
        }
        parseInput = JSON.stringify(gltfJson);
      }

      const manager = new THREE.LoadingManager();
      manager.setURLModifier((url) => {
        if (/^(?:data:|blob:)/i.test(url)) return url;
        if (resolvedUriMap.has(url)) return resolvedUriMap.get(url);
        throw new Error(`Blocked external glTF resource URI ("${url}"): Omnia operates strictly offline.`);
      });

      const gltf = await new Promise((resolve, reject) => {
        new GLTFLoader(manager).parse(parseInput, '', resolve, reject);
      });
      modelRoot = gltf.scene || gltf.scenes?.[0];
    }
  } catch (err) {
    cleanupBlobs();
    renderer.dispose();
    viewerHost.innerHTML = `<div class="reader-scroll"><div class="info-card"><h3>Unable to parse 3D model</h3><p>${escapeHtml(String(err))}</p></div></div>`;
    return;
  }

  if (!modelRoot) {
    renderer.dispose();
    viewerHost.innerHTML = '<div class="reader-scroll"><div class="info-card"><h3>Empty 3D model</h3></div></div>';
    return;
  }

  modelRoot.traverse((obj) => {
    if (obj.isMesh && obj.geometry) {
      meshCount++;
      const pos = obj.geometry.attributes?.position;
      if (pos) vertexCount += pos.count;
      triCount += obj.geometry.index ? obj.geometry.index.count / 3 : (pos ? pos.count / 3 : 0);
      if (!obj.material) {
        obj.material = new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.5, metalness: 0.2 });
      }
    }
  });

  const box = new THREE.Box3().setFromObject(modelRoot);
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  box.getCenter(center);
  box.getSize(size);
  const maxDim = Math.max(size.x, size.y, size.z, 0.001);
  const scale = 4 / maxDim;
  modelRoot.scale.setScalar(scale);
  modelRoot.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);
  scene.add(modelRoot);

  const resetCam = () => {
    camera.position.set(4.5, 3.2, 5.2);
    controls.target.set(0, (size.y * scale) * 0.45, 0);
    controls.update();
  };
  resetCam();

  subbarLeft.innerHTML = '';
  const stats = document.createElement('span');
  stats.style.fontWeight = '600';
  stats.textContent = `${meshCount} mesh(es) • ${vertexCount.toLocaleString()} vertices • ${Math.round(triCount).toLocaleString()} triangles`;
  subbarLeft.appendChild(stats);

  const wfBtn = makeBtn('Wireframe', () => {
    wireframe = !wireframe;
    wfBtn.classList.toggle('btn-primary', wireframe);
    modelRoot.traverse((obj) => {
      if (obj.isMesh && obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach(m => { m.wireframe = wireframe; });
        else obj.material.wireframe = wireframe;
      }
    });
  });
  const gridBtn = makeBtn('Grid: ON', () => {
    gridHelper.visible = !gridHelper.visible;
    gridBtn.textContent = gridHelper.visible ? 'Grid: ON' : 'Grid: OFF';
  });
  const resetBtn = makeBtn('Reset View', resetCam);
  subbarLeft.appendChild(wfBtn);
  subbarLeft.appendChild(gridBtn);
  subbarLeft.appendChild(resetBtn);

  const resize = () => {
    const w = Math.max(100, stage.clientWidth);
    const h = Math.max(100, stage.clientHeight);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  };
  resize();
  const ro = new ResizeObserver(resize);
  ro.observe(stage);

  let animId = 0;
  const tick = () => {
    if (!stage.isConnected) {
      cancelAnimationFrame(animId);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
      cleanupBlobs();
      return;
    }
    animId = requestAnimationFrame(tick);
    controls.update();
    renderer.render(scene, camera);
  };
  tick();
}
