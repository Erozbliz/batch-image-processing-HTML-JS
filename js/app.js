/* ============================================================
   app.js — Interface : dépôt de fichiers/dossiers, liste, aperçu,
   réglages, lancement du lot et statistiques.
   ============================================================ */
'use strict';

(() => {
  const $ = (id) => document.getElementById(id);

  // Formats acceptés en entrée (décodage natif du navigateur)
  const SUPPORTED_EXT = ['jpg', 'jpeg', 'jfif', 'png', 'webp', 'gif', 'bmp', 'avif'];
  // HEIC : non pris en charge pour l'instant (voir TODO dans worker-code.js)
  const HEIC_EXT = ['heic', 'heif'];
  const IGNORED_NAMES = ['thumbs.db', 'desktop.ini', '.ds_store'];
  const EXT_TYPE = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png', webp: 'image/webp',
    gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif',
  };
  const MAX_ROWS = 400; // lignes affichées dans la liste (le lot peut être bien plus grand)

  const state = {
    files: [],
    keys: new Set(),
    nextId: 1,
    selectedId: null,
    running: false,
    supported: ['image/jpeg', 'image/png'],
    pool: null,
    previewPool: null,
    logoBlob: null,
    logoUrl: null,
    skipped: 0,
    skippedHeic: 0,
    rows: new Map(),
    thumbUrls: [],
    stats: null,
    lastPreview: null,
    aiCap: null,
    activePreset: null,
    openPanel: null,
  };

  const FEATURED_RECIPES = [
    { key: 'pWeb',        label: 'recWeb',    spec: 'recWebSpec' },
    { key: 'pWebp',       label: 'recWebp',   spec: 'recWebpSpec' },
    { key: 'pMail',       label: 'recMail',   spec: 'recMailSpec' },
    { key: 'pSocial',     label: 'recSocial', spec: 'recSocialSpec' },
    { key: 'pAnonRename', label: 'recAnon',   spec: 'recAnonSpec' },
    { key: 'pAiUpscale',  label: 'recAi',     spec: 'recAiSpec' },
  ];

  const PANEL_TITLES = {
    format: 'secFormat',
    resize: 'secResize',
    rename: 'secRename',
    sig:    'secSig',
    perf:   'secPerf',
  };

  // ---------------------------------------------------------------- utilitaires
  function fmtBytes(b) {
    const u = currentLang === 'fr' ? ['o', 'Ko', 'Mo', 'Go'] : ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let v = b;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return v.toLocaleString(currentLang, { maximumFractionDigits: i === 0 ? 0 : 1 }) + ' ' + u[i];
  }
  function fmtTime(sec) {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h ? `${h} h ${String(m).padStart(2, '0')} min` : m ? `${m} min ${String(s).padStart(2, '0')} s` : `${s} s`;
  }
  function fmtGain(inB, outB) {
    if (!inB) return '';
    const p = Math.round((outB / inB - 1) * 100);
    return (p > 0 ? '+' : '') + p + ' %';
  }
  function extOf(name) { const i = name.lastIndexOf('.'); return i >= 0 ? name.slice(i + 1).toLowerCase() : ''; }
  function baseOf(name) { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(0, i) : name; }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function errText(code) {
    if (code === 'DECODE_FAILED') return t('errDecode');
    if (code === 'TOO_LARGE') return t('errTooLarge');
    if (code === 'AI_UNAVAILABLE') return t('errAiUnavailable');
    return String(code || 'Error');
  }
  function showAlert(msg) { const a = $('globalAlert'); a.textContent = msg; a.hidden = !msg; }
  function showRunMsg(msg, kind) {
    const m = $('runMsg');
    m.textContent = msg || '';
    m.className = 'note' + (kind ? ' ' + kind : '');
    m.hidden = !msg;
  }

  /** Format de sortie effectif pour un fichier donné. */
  function resolveType(inType, fmt) {
    const sup = state.supported;
    if (fmt && fmt !== 'same') return sup.includes(fmt) ? fmt : 'image/jpeg';
    if (sup.includes(inType)) return inType;
    if (inType === 'image/avif') return 'image/jpeg';
    return 'image/png'; // GIF, BMP… → PNG (sans perte)
  }

  /** Formats que le navigateur sait réellement encoder (WebP absent sur certains). */
  async function detectEncoders() {
    const out = [];
    for (const type of ['image/jpeg', 'image/png', 'image/webp']) {
      try {
        const c = new OffscreenCanvas(2, 2);
        c.getContext('2d').fillRect(0, 0, 1, 1);
        const b = await c.convertToBlob({ type });
        if (b.type === type) out.push(type);
      } catch (e) { /* non supporté */ }
    }
    return out.length ? out : ['image/png'];
  }

  // ---------------------------------------------------------------- ajout de fichiers
  function addFiles(list) {
    let added = 0;
    for (const { file, relDir } of list) {
      const lower = file.name.toLowerCase();
      if (IGNORED_NAMES.includes(lower) || lower.startsWith('.')) continue;
      const ext = extOf(file.name);
      if (HEIC_EXT.includes(ext) || /image\/hei[cf]/.test(file.type)) { state.skippedHeic++; continue; }
      let type = file.type;
      if (!type || !Object.values(EXT_TYPE).includes(type)) type = EXT_TYPE[ext];
      if (!type || !(SUPPORTED_EXT.includes(ext) || Object.values(EXT_TYPE).includes(file.type))) { state.skipped++; continue; }
      const key = relDir + '/' + file.name + '|' + file.size + '|' + file.lastModified;
      if (state.keys.has(key)) continue;
      state.keys.add(key);
      state.files.push({
        id: state.nextId++, file, relDir, name: file.name, base: baseOf(file.name),
        type, size: file.size, status: 'pending', result: null, error: null,
      });
      added++;
    }
    if (added && state.selectedId == null) state.selectedId = state.files[0].id;
    renderList();
    if (added) schedulePreview(0);
  }

  async function walkEntry(entry, dir, out) {
    if (entry.isFile) {
      try {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        out.push({ file, relDir: dir });
      } catch (e) { /* fichier illisible */ }
    } else if (entry.isDirectory) {
      const sub = dir ? dir + '/' + entry.name : entry.name;
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const e of batch) await walkEntry(e, sub, out);
      }
    }
  }

  async function collectDrop(dt) {
    // À capturer de façon synchrone (le DataTransfer est vidé après le premier await)
    const plain = [...(dt.files || [])];
    const entries = [...(dt.items || [])]
      .map((it) => (it.kind === 'file' && it.webkitGetAsEntry ? it.webkitGetAsEntry() : null))
      .filter(Boolean);
    if (!entries.length) return plain.map((file) => ({ file, relDir: '' }));
    const out = [];
    for (const en of entries) await walkEntry(en, '', out);
    return out;
  }

  // ---------------------------------------------------------------- liste
  function selectedFile() { return state.files.find((f) => f.id === state.selectedId) || null; }

  function renderList() {
    const list = $('fileList');
    state.thumbUrls.forEach((u) => URL.revokeObjectURL(u));
    state.thumbUrls = [];
    state.rows.clear();
    list.textContent = '';
    list.dataset.empty = t('noFiles');
    const frag = document.createDocumentFragment();
    for (const f of state.files.slice(0, MAX_ROWS)) frag.appendChild(makeRow(f));
    if (state.files.length > MAX_ROWS) frag.appendChild(el('div', 'file-more', t('moreFiles', { n: state.files.length - MAX_ROWS })));
    list.appendChild(frag);
    updateSummary();
  }

  function makeRow(f) {
    const row = el('div', 'file-row' + (f.id === state.selectedId ? ' selected' : ''));
    row.dataset.id = f.id;
    const img = el('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    const u = URL.createObjectURL(f.file);
    state.thumbUrls.push(u);
    img.src = u;
    const info = el('div', 'ellipsis');
    const name = el('div', 'file-name ellipsis');
    if (f.relDir) name.appendChild(el('span', 'file-dir', f.relDir + '/'));
    name.appendChild(document.createTextNode(f.name));
    name.title = (f.relDir ? f.relDir + '/' : '') + f.name;
    info.appendChild(name);
    const out = el('div', 'muted small ellipsis');
    out.dataset.role = 'out';
    info.appendChild(out);
    const meta = el('div', 'file-meta');
    meta.dataset.role = 'meta';
    row.append(img, info, meta);
    state.rows.set(f.id, row);
    fillRow(row, f);
    return row;
  }

  function fillRow(row, f) {
    const meta = row.querySelector('[data-role=meta]');
    const out = row.querySelector('[data-role=out]');
    meta.textContent = '';
    out.textContent = '';
    if (f.status === 'done' && f.result) {
      const r = f.result;
      meta.appendChild(document.createTextNode(fmtBytes(f.size) + ' → ' + fmtBytes(r.size) + ' '));
      meta.appendChild(el('span', r.size <= f.size ? 'gain' : 'loss', fmtGain(f.size, r.size)));
      let txt = (f.outPath || '') + ' · ' + r.w + ' × ' + r.h;
      if (r.overTarget) txt += ' · ' + t('overTarget');
      out.textContent = txt;
    } else if (f.status === 'error') {
      meta.appendChild(el('span', 'err', '✕'));
      out.textContent = f.error || '';
      out.classList.add('err');
    } else {
      meta.textContent = fmtBytes(f.size);
    }
  }

  function updateRow(f) { const row = state.rows.get(f.id); if (row) fillRow(row, f); }

  function updateSummary() {
    const total = state.files.reduce((a, f) => a + f.size, 0);
    $('fileSummary').textContent = state.files.length ? t('filesSummary', { n: state.files.length, size: fmtBytes(total) }) : '';
    const msgs = [];
    if (state.skipped) msgs.push(t('skipped', { n: state.skipped }));
    if (state.skippedHeic) msgs.push(t('skippedHeic', { n: state.skippedHeic }));
    $('skipInfo').textContent = msgs.join(' ');
    $('skipInfo').hidden = !msgs.length;
  }

  function clearFiles() {
    if (state.running) return;
    state.files = [];
    state.keys.clear();
    state.selectedId = null;
    state.skipped = 0;
    state.skippedHeic = 0;
    renderList();
    clearPreview();
    showRunMsg('');
    $('progressWrap').hidden = true;
  }

  // ---------------------------------------------------------------- aperçu
  const pv = { timer: null, running: false, again: false, beforeUrl: null, afterUrl: null, beforeFor: null, aiCache: null };

  function clearAiPreviewCache() {
    if (pv.aiCache && pv.aiCache.canvas) {
      pv.aiCache.canvas.width = 0;
      pv.aiCache.canvas.height = 0;
    }
    pv.aiCache = null;
  }

  function clearPreview() {
    clearAiPreviewCache();
    if (pv.beforeUrl) URL.revokeObjectURL(pv.beforeUrl);
    if (pv.afterUrl) URL.revokeObjectURL(pv.afterUrl);
    pv.beforeUrl = pv.afterUrl = pv.beforeFor = null;
    $('pvBefore').removeAttribute('src');
    $('pvAfter').removeAttribute('src');
    $('pvBeforeInfo').textContent = '';
    $('pvAfterInfo').textContent = '';
    $('previewName').textContent = '';
    state.lastPreview = null;
    updateRenameExample();
  }

  function schedulePreview(delay = 250) {
    clearTimeout(pv.timer);
    pv.timer = setTimeout(runPreview, delay);
  }

  async function runPreview() {
    if (pv.running) { pv.again = true; return; }
    const f = selectedFile();
    if (!f || !state.previewPool) { if (!f) clearPreview(); return; }
    pv.running = true;
    $('pvBusy').hidden = false;
    try {
      if (pv.beforeFor !== f.id) {
        clearAiPreviewCache();
        if (pv.beforeUrl) URL.revokeObjectURL(pv.beforeUrl);
        pv.beforeUrl = URL.createObjectURL(f.file);
        $('pvBefore').src = pv.beforeUrl;
        pv.beforeFor = f.id;
        $('previewName').textContent = (f.relDir ? f.relDir + '/' : '') + f.name;
      }
      const s = Settings.read();
      const outType = resolveType(f.type, s.format);
      state.previewPool.setLogo(s.sigOn && s.sigLogoOn ? state.logoBlob : null);

      let preDecoded = null;
      if (s.aiUpscale && typeof AiUpscaler !== 'undefined' && state.aiCap && state.aiCap.available) {
        const cacheKey = f.id + '|' + (outType === 'image/jpeg' ? (s.bg || '#ffffff') : 'alpha');
        if (pv.aiCache && pv.aiCache.key === cacheKey) {
          if (AiUpscaler.shouldUpscale(pv.aiCache.srcW, pv.aiCache.srcH, s)) {
            const bmpCopy = await createImageBitmap(pv.aiCache.canvas);
            preDecoded = {
              bitmap: bmpCopy, srcW: pv.aiCache.srcW, srcH: pv.aiCache.srcH,
              aiUsed: true, aiBackend: pv.aiCache.backend,
            };
          }
        } else {
          let srcBmp;
          try { srcBmp = await createImageBitmap(f.file); } catch (e) { srcBmp = null; }
          if (srcBmp) {
            try {
              if (AiUpscaler.shouldUpscale(srcBmp.width, srcBmp.height, s)) {
                const up = await AiUpscaler.upscaleBitmapToCanvas(srcBmp, s, outType);
                clearAiPreviewCache();
                pv.aiCache = { key: cacheKey, canvas: up.canvas, srcW: up.srcW, srcH: up.srcH, backend: up.backend };
                updateAiStatusNote();
                const bmpCopy = await createImageBitmap(up.canvas);
                preDecoded = {
                  bitmap: bmpCopy, srcW: up.srcW, srcH: up.srcH,
                  aiUsed: true, aiBackend: up.backend,
                };
              }
            } finally {
              srcBmp.close();
            }
          }
        }
      } else if (!s.aiUpscale && pv.aiCache) {
        clearAiPreviewCache();
      }

      if (selectedFile() !== f) {
        if (preDecoded && preDecoded.bitmap) preDecoded.bitmap.close();
        return;
      }

      const r = await state.previewPool.runOne({ id: 'pv' + Date.now(), file: f.file, opts: s, outType, preDecoded });
      if (selectedFile() !== f) return;
      if (r && r.ok) {
        if (pv.afterUrl) URL.revokeObjectURL(pv.afterUrl);
        pv.afterUrl = URL.createObjectURL(r.blob);
        $('pvAfter').src = pv.afterUrl;
        state.lastPreview = { f, r };
        $('pvBeforeInfo').textContent = `${r.srcW} × ${r.srcH} · ${fmtBytes(f.size)} · ${f.type.replace('image/', '').toUpperCase()}`;
        let info = `${r.w} × ${r.h} · ${fmtBytes(r.size)} (${fmtGain(f.size, r.size)}) · ${r.type.replace('image/', '').toUpperCase()}`;
        if (r.aiUsed) info += ' · ' + t('aiUsedTag', { backend: r.aiBackend === 'webgpu' ? 'WebGPU' : 'WebGL2' });
        if (r.quality != null) info += ' · ' + t('qualityUsed', { q: Math.round(r.quality * 100) });
        if (r.overTarget) info += ' · ' + t('overTarget');
        $('pvAfterInfo').textContent = info;
      } else {
        $('pvAfter').removeAttribute('src');
        $('pvAfterInfo').textContent = errText(r && r.error);
        state.lastPreview = null;
      }
      updateRenameExample();
    } catch (e) {
      $('pvAfter').removeAttribute('src');
      $('pvAfterInfo').textContent = errText((e && e.message) || e);
      state.lastPreview = null;
    } finally {
      pv.running = false;
      $('pvBusy').hidden = true;
      if (pv.again) { pv.again = false; runPreview(); }
    }
  }

  // ---------------------------------------------------------------- logo
  async function loadLogoFile(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = () => rej(new Error('logo'));
        i.src = url;
      });
      let w = img.naturalWidth || 1000;
      let h = img.naturalHeight || 1000;
      const isSvg = /svg/.test(file.type) || extOf(file.name) === 'svg';
      // SVG : rendu en haute définition ; bitmap : limité à 2000 px
      const k = isSvg ? 1600 / Math.max(w, h) : Math.min(1, 2000 / Math.max(w, h));
      w = Math.max(1, Math.round(w * k));
      h = Math.max(1, Math.round(h * k));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
      if (blob) setLogo(blob, true);
    } catch (e) {
      showRunMsg(t('errDecode') + ' (logo)', 'err');
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function setLogo(blob, persist) {
    state.logoBlob = blob || null;
    if (state.logoUrl) URL.revokeObjectURL(state.logoUrl);
    state.logoUrl = blob ? URL.createObjectURL(blob) : null;
    const thumb = $('logoThumb');
    if (state.logoUrl) thumb.src = state.logoUrl; else thumb.removeAttribute('src');
    thumb.hidden = !blob;
    $('logoRemove').hidden = !blob;
    if (persist) {
      try {
        if (!blob) localStorage.removeItem('bip.logo');
        else {
          const fr = new FileReader();
          fr.onload = () => { try { localStorage.setItem('bip.logo', fr.result); } catch (e) { /* trop gros : non mémorisé */ } };
          fr.readAsDataURL(blob);
        }
      } catch (e) { /* ignore */ }
    }
    schedulePreview(0);
  }

  function loadSavedLogo() {
    try {
      const d = localStorage.getItem('bip.logo');
      if (!d || !d.startsWith('data:')) return;
      const [head, b64] = d.split(',');
      const mime = (head.match(/data:([^;]+)/) || [])[1] || 'image/png';
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      setLogo(new Blob([bytes], { type: mime }), false);
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------- réglages → interface
  function setOut(id, v) { const o = $(id); if (o) o.textContent = v; }

  function refreshUI() {
    const s = Settings.read();
    setOut('o-quality', s.quality);
    setOut('o-sigSize', s.sigSize);
    setOut('o-sigLogoSize', s.sigLogoSize);
    setOut('o-sigMargin', s.sigMargin);
    setOut('o-bandSize', s.bandSize);
    setOut('o-sigOpacity', s.sigOpacity);
    setOut('o-workers', s.workers);

    const png = s.format === 'image/png';
    $('grp-quality').hidden = png;
    $('grp-target').hidden = png;
    $('pngNote').hidden = !png;

    $('grp-rw').hidden = !(s.resizeMode === 'width' || s.resizeMode === 'fit');
    $('grp-rh').hidden = !(s.resizeMode === 'height' || s.resizeMode === 'fit');
    $('grp-rp').hidden = s.resizeMode !== 'percent';
    $('grp-noup').hidden = s.resizeMode === 'none';
    $('quickSizeChips').hidden = !(s.resizeMode === 'width' || s.resizeMode === 'height' || s.resizeMode === 'fit');
    $('quickPctChips').hidden = s.resizeMode !== 'percent';

    $('grp-rename').hidden = !s.renameOn;
    $('anonOffNote').hidden = !!s.anonymize;
    $('grp-sig').hidden = !s.sigOn;
    $('grp-sigtext').hidden = !s.sigTextOn;
    $('grp-siglogo').hidden = !s.sigLogoOn;
    $('grp-overlay').hidden = s.sigMode === 'band';
    $('grp-band').hidden = s.sigMode !== 'band';
    $('grp-zipsplit').hidden = s.outMode !== 'zip';

    const aiInfo = $('aiBackendInfo');
    if (aiInfo) aiInfo.hidden = !s.aiUpscale;

    $('workersHint').textContent = t('workersHint', { n: navigator.hardwareConcurrency || '?' });
    updateRenameExample(s);
    updatePipelineChips(s);
    syncQuickChips(s);
    renderRecipeCards();
  }

  function formatShortLabel(fmt) {
    if (fmt === 'same') return t('fmtSameShort');
    if (fmt === 'image/jpeg') return 'JPEG';
    if (fmt === 'image/png') return 'PNG';
    if (fmt === 'image/webp') return 'WebP';
    return fmt;
  }

  function updatePipelineChips(s) {
    const setChip = (id, text, isOff) => {
      const chip = $(id);
      if (!chip) return;
      chip.querySelector('.pipe-label').textContent = text;
      chip.classList.toggle('off', !!isOff);
    };

    // Format
    let fmtTxt = formatShortLabel(s.format);
    if (s.format !== 'image/png') {
      fmtTxt += ' ' + s.quality + '%';
      if (s.targetKB > 0) fmtTxt += ' ≤' + s.targetKB + (currentLang === 'fr' ? ' Ko' : ' KB');
    }
    setChip('chip-format', fmtTxt, false);

    // Redimensionnement
    let rsTxt = t('chipResizeNone');
    if (s.resizeMode === 'fit') rsTxt = `≤ ${s.resizeW}×${s.resizeH}`;
    else if (s.resizeMode === 'width') rsTxt = `${s.resizeW} px`;
    else if (s.resizeMode === 'height') rsTxt = `× ${s.resizeH} px`;
    else if (s.resizeMode === 'percent') rsTxt = `${s.resizePct} %`;
    setChip('chip-resize', rsTxt, s.resizeMode === 'none');

    // Anonymisation (1 clic)
    const anonChip = $('chip-anon');
    setChip('chip-anon', s.anonymize ? t('chipAnonOn') : t('chipAnonOff'), !s.anonymize);
    if (anonChip) anonChip.setAttribute('aria-pressed', String(!!s.anonymize));

    // IA ×2 (1 clic)
    const aiChip = $('chip-ai');
    setChip('chip-ai', t('chipAi'), !s.aiUpscale);
    if (aiChip) {
      aiChip.setAttribute('aria-pressed', String(!!s.aiUpscale));
      const aiAvail = !state.aiCap || state.aiCap.available;
      aiChip.disabled = !aiAvail;
      aiChip.title = aiAvail ? t('aiHint') : t('aiUnavailable');
    }

    // Renommage
    setChip('chip-rename', s.renameOn ? (s.renamePattern || '{nom}') : t('chipRenameOff'), !s.renameOn);

    // Signature
    const sigTxt = s.sigOn ? (s.sigTextOn && s.sigText ? t('chipSigOn') + ' · ' + s.sigText.slice(0, 14) : t('chipSigOn')) : t('chipSigOff');
    setChip('chip-sig', sigTxt, !s.sigOn);

    // Performance
    setChip('chip-perf', t('chipPerf', { n: s.workers }), false);
  }

  function syncQuickChips(s) {
    document.querySelectorAll('#quickTargetChips .qchip').forEach((b) => {
      b.setAttribute('aria-pressed', String(Number(b.dataset.targetKb) === Number(s.targetKB)));
    });
    document.querySelectorAll('#quickSizeChips .qchip').forEach((b) => {
      const px = Number(b.dataset.resizePx);
      const match = (s.resizeMode === 'width' && s.resizeW === px)
        || (s.resizeMode === 'height' && s.resizeH === px)
        || (s.resizeMode === 'fit' && s.resizeW === px && s.resizeH === px);
      b.setAttribute('aria-pressed', String(match));
    });
    document.querySelectorAll('#quickPctChips .qchip').forEach((b) => {
      b.setAttribute('aria-pressed', String(Number(b.dataset.resizePct) === Number(s.resizePct)));
    });
    document.querySelectorAll('#quickRenameChips .qchip').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.renamePat === s.renamePattern));
    });
  }

  function renderRecipeCards() {
    const grid = $('recipeGrid');
    if (!grid) return;
    grid.textContent = '';
    const aiAvail = !state.aiCap || state.aiCap.available;
    for (const r of FEATURED_RECIPES) {
      const id = 'b:' + r.key;
      const active = state.activePreset === id;
      const btn = el('button', 'recipe-card');
      btn.type = 'button';
      btn.dataset.preset = id;
      btn.setAttribute('aria-pressed', String(active));
      if (r.key === 'pAiUpscale' && !aiAvail) {
        btn.disabled = true;
        btn.title = t('aiUnavailable');
      }
      const head = el('span', 'recipe-name');
      head.appendChild(document.createTextNode(t(r.label)));
      if (active) head.appendChild(el('span', 'recipe-dot'));
      btn.append(head, el('span', 'recipe-spec', t(r.spec)));
      grid.appendChild(btn);
    }
  }

  function openEditorPanel(panel) {
    state.openPanel = panel || null;
    const ed = $('pipeEditor');
    ed.hidden = !state.openPanel;
    document.querySelectorAll('#pipeChips .pipe-chip[data-panel]').forEach((b) => {
      b.setAttribute('aria-expanded', String(b.dataset.panel === state.openPanel));
    });
    document.querySelectorAll('#pipeEditor .ed-section').forEach((sec) => {
      sec.hidden = sec.id !== 'ed-' + state.openPanel;
    });
    if (state.openPanel) {
      $('pipeEditorTitle').textContent = t(PANEL_TITLES[state.openPanel] || '');
      const canDisable = state.openPanel === 'rename' || state.openPanel === 'sig';
      $('pipeDisableBtn').hidden = !canDisable;
    }
  }

  function updateRenameExample(s) {
    s = s || Settings.read();
    const f = selectedFile();
    const lp = state.lastPreview;
    const type = resolveType(f ? f.type : 'image/jpeg', s.format);
    const name = Renamer.makeName(s, {
      base: f ? f.base : 'IMG_2034', index: f ? Math.max(0, state.files.indexOf(f)) : 0,
      w: lp ? lp.r.w : 1920, h: lp ? lp.r.h : 1080, type, date: new Date(),
    });
    $('renameExample').textContent = name;
  }

  function renderPresets() {
    const sel = $('presetSelect');
    const prev = sel.value;
    sel.textContent = '';
    const o0 = el('option', null, t('presetChoose'));
    o0.value = '';
    sel.appendChild(o0);
    const gb = document.createElement('optgroup');
    gb.label = t('presetBuiltIn');
    for (const key of Object.keys(Settings.BUILTIN)) {
      const o = el('option', null, t(key));
      o.value = 'b:' + key;
      gb.appendChild(o);
    }
    sel.appendChild(gb);
    const user = Object.keys(Settings.userPresets());
    if (user.length) {
      const gu = document.createElement('optgroup');
      gu.label = t('presetMine');
      for (const name of user.sort()) {
        const o = el('option', null, name);
        o.value = 'u:' + name;
        gu.appendChild(o);
      }
      sel.appendChild(gu);
    }
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
    $('presetDelete').hidden = !sel.value.startsWith('u:');
  }

  function onSettingsChanged(keepPreset) {
    if (keepPreset !== true) state.activePreset = null;
    Settings.save();
    refreshUI();
    schedulePreview();
  }

  function updateAiStatusNote() {
    const note = $('aiBackendInfo');
    if (!note) return;
    const cap = state.aiCap;
    if (!cap) {
      note.className = 'note small';
      note.textContent = t('aiStatusChecking');
      return;
    }
    if (!cap.available) {
      note.className = 'note warn small';
      note.textContent = t('aiUnavailable');
      return;
    }
    const activeBackend = (typeof AiUpscaler !== 'undefined' && AiUpscaler.currentBackend) || cap.backend;
    const activeModel = (typeof AiUpscaler !== 'undefined' && AiUpscaler.currentNetwork) || cap.network || 'websr/cnn-m';
    if (activeBackend === 'webgpu') {
      note.className = 'note ok small';
      note.textContent = t('aiStatusWebGPU', { model: activeModel });
    } else {
      note.className = 'note small';
      note.textContent = t(cap.isFile ? 'aiStatusWebGLFile' : 'aiStatusWebGL', { model: activeModel });
    }
  }

  function refreshTexts() {
    $('cpuBadge').textContent = t('cores', { n: navigator.hardwareConcurrency || '?' });
    renderPresets();
    refreshUI();
    if (state.openPanel) $('pipeEditorTitle').textContent = t(PANEL_TITLES[state.openPanel] || '');
    updateAiStatusNote();
    renderList();
    if (state.stats) updateStats();
    if (state.lastPreview) schedulePreview(0);
  }

  // ---------------------------------------------------------------- traitement par lot
  let statsTimer = null;

  function updateStats() {
    const st = state.stats;
    if (!st) return;
    const elapsed = (performance.now() - st.start) / 1000;
    const pct = st.total ? (st.done / st.total) * 100 : 0;
    $('progressBar').style.width = pct.toFixed(1) + '%';
    const speed = elapsed > 0 ? st.done / elapsed : 0;
    const parts = [];
    const b = (txt) => { const e = el('b', null, txt); return e; };
    const box = $('stats');
    box.textContent = '';
    const add = (node) => { const sp = el('span'); if (typeof node === 'string') sp.textContent = node; else sp.appendChild(node); box.appendChild(sp); };
    add(b(`${st.done} / ${st.total} (${Math.floor(pct)} %)`));
    add(t('statElapsed', { t: fmtTime(elapsed) }));
    if (state.running && st.done > 0 && st.done < st.total) add(t('statEta', { t: fmtTime((st.total - st.done) / speed) }));
    add(t('statSpeed', { v: speed.toLocaleString(currentLang, { maximumFractionDigits: 1 }) }));
    if (st.inBytes) add(`${fmtBytes(st.inBytes)} → ${fmtBytes(st.outBytes)} (${fmtGain(st.inBytes, st.outBytes)})`);
    if (st.errors) add(t('statErrors', { n: st.errors }));
    if (st.over) add(t('statOver', { n: st.over }));
    return parts;
  }

  async function ensurePool(n) {
    if (state.pool && state.pool.size === n) return state.pool;
    if (state.pool) state.pool.destroy();
    state.pool = await new WorkerPool(n).init();
    return state.pool;
  }

  async function startBatch() {
    if (state.running) return;
    showRunMsg('');
    if (!state.files.length) { showRunMsg(t('noFilesMsg'), 'warn'); return; }
    const s = Settings.read();

    // Le sélecteur de dossier doit être ouvert immédiatement (activation utilisateur).
    let sink;
    if (s.outMode === 'folder' && Output.supportsFolder) {
      try { sink = await FolderSink.pick(); } catch (e) {
        if (e && e.name === 'AbortError') return;
        showRunMsg(t('errWrite', { e: (e && e.message) || e }), 'err');
        return;
      }
    } else {
      sink = new ZipSink(s.zipSplitMB, new Date());
    }

    state.running = true;
    $('startBtn').disabled = true;
    $('cancelBtn').hidden = false;
    $('clearBtn').disabled = true;
    $('progressWrap').hidden = false;

    const n = Math.max(1, Math.min(64, Number(s.workers) || 1));
    const pool = await ensurePool(n);
    pool.setLogo(s.sigOn && s.sigLogoOn ? state.logoBlob : null);
    showAlert(pool.usingFallback ? t('fallbackWarn') : '');

    let prepareJob = null;
    let maxConc = 0;
    if (s.aiUpscale) {
      try {
        if (typeof AiUpscaler === 'undefined' || !state.aiCap || !state.aiCap.available) {
          throw new Error('AI_UNAVAILABLE');
        }
        await AiUpscaler.ensureReady();
        updateAiStatusNote();
        prepareJob = (job) => AiUpscaler.prepareFile(job.file, job.opts, job.outType);
        maxConc = Math.min(n, 2); // GPU séquentiel + jusqu'à 2 workers CPU pour l'encodage
      } catch (e) {
        sink.abort();
        showRunMsg(errText((e && e.message) || e), 'err');
        state.running = false;
        $('startBtn').disabled = false;
        $('cancelBtn').hidden = true;
        $('clearBtn').disabled = false;
        return;
      }
    }

    state.files.forEach((f) => { f.status = 'pending'; f.result = null; f.error = null; f.outPath = null; updateRow(f); });
    const date = new Date();
    const used = new Set();
    const st = state.stats = { total: state.files.length, done: 0, errors: 0, over: 0, inBytes: 0, outBytes: 0, start: performance.now() };
    updateStats();
    statsTimer = setInterval(updateStats, 400);

    const jobs = state.files.map((f, index) => ({
      id: f.id, index, f, file: f.file, opts: s, outType: resolveType(f.type, s.format),
    }));

    try {
      await pool.run(jobs, async (job, r) => {
        const f = job.f;
        if (r.ok) {
          try {
            const name = Renamer.makeName(s, { base: f.base, index: job.index, w: r.w, h: r.h, type: r.type, date });
            const dir = s.keepTree && f.relDir ? f.relDir : '';
            const path = Renamer.uniquePath(dir ? dir + '/' + name : name, used);
            f.outPath = await sink.write(path, r.blob, r.crc);
            f.status = 'done';
            f.result = { w: r.w, h: r.h, size: r.size, quality: r.quality, overTarget: r.overTarget };
            st.inBytes += f.size;
            st.outBytes += r.size;
            if (r.overTarget) st.over++;
          } catch (e) {
            f.status = 'error';
            f.error = t('errWrite', { e: (e && e.message) || e });
            st.errors++;
          }
        } else {
          f.status = 'error';
          f.error = errText(r.error);
          st.errors++;
        }
        st.done++;
        updateRow(f);
      }, prepareJob, maxConc);

      if (pool.cancelled) {
        sink.abort();
        showRunMsg(t('cancelledMsg'), 'warn');
      } else {
        const fin = await sink.finish();
        const elapsed = (performance.now() - st.start) / 1000;
        let msg = t('doneMsg', {
          n: st.done - st.errors, t: fmtTime(elapsed),
          in: fmtBytes(st.inBytes), out: fmtBytes(st.outBytes), gain: fmtGain(st.inBytes, st.outBytes),
        });
        msg += ' ' + (fin.kind === 'folder' ? t('folderDone', { name: fin.name }) : (fin.parts ? t('zipReady') : ''));
        if (st.errors) msg += ' ' + t('doneErrors', { n: st.errors });
        showRunMsg(msg, st.errors ? 'warn' : 'ok');
      }
    } catch (e) {
      showRunMsg(String((e && e.message) || e), 'err');
    } finally {
      clearInterval(statsTimer);
      state.running = false;
      updateStats();
      $('startBtn').disabled = false;
      $('cancelBtn').hidden = true;
      $('clearBtn').disabled = false;
    }
  }

  function cancelBatch() {
    if (state.running && state.pool) state.pool.cancel();
  }

  // ---------------------------------------------------------------- événements
  function bindEvents() {
    const form = $('settingsForm');
    form.addEventListener('submit', (e) => e.preventDefault());
    form.addEventListener('input', onSettingsChanged);
    form.addEventListener('change', onSettingsChanged);

    $('langSelect').addEventListener('change', (e) => { applyLanguage(e.target.value); refreshTexts(); });

    // Glisser-déposer : accepté partout dans la page
    const dz = $('dropZone');
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { dragDepth++; dz.classList.add('over'); } });
    window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dz.classList.remove('over'); });
    window.addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = state.running ? 'none' : 'copy'; });
    window.addEventListener('drop', async (e) => {
      e.preventDefault();
      dragDepth = 0;
      dz.classList.remove('over');
      if (state.running || !e.dataTransfer) return;
      addFiles(await collectDrop(e.dataTransfer));
    });
    dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('fileInput').click(); } });

    $('fileInput').addEventListener('change', (e) => {
      addFiles([...e.target.files].map((file) => ({ file, relDir: '' })));
      e.target.value = '';
    });
    $('dirInput').addEventListener('change', (e) => {
      addFiles([...e.target.files].map((file) => {
        const p = file.webkitRelativePath || '';
        const i = p.lastIndexOf('/');
        return { file, relDir: i > 0 ? p.slice(0, i) : '' };
      }));
      e.target.value = '';
    });
    $('clearBtn').addEventListener('click', clearFiles);

    $('fileList').addEventListener('click', (e) => {
      const row = e.target.closest('.file-row');
      if (!row) return;
      state.selectedId = Number(row.dataset.id);
      state.rows.forEach((r, id) => r.classList.toggle('selected', id === state.selectedId));
      schedulePreview(0);
    });

    $('logoInput').addEventListener('change', (e) => {
      const f = e.target.files[0];
      if (f) {
        loadLogoFile(f);
        const cb = form.elements.sigLogoOn;
        if (!cb.checked) { cb.checked = true; onSettingsChanged(); }
      }
      e.target.value = '';
    });
    $('logoRemove').addEventListener('click', () => setLogo(null, true));

    $('recipeGrid').addEventListener('click', (e) => {
      const card = e.target.closest('.recipe-card[data-preset]');
      if (!card || card.disabled) return;
      const id = card.dataset.preset;
      if (Settings.applyPreset(id)) {
        state.activePreset = id;
        $('presetSelect').value = '';
        $('presetDelete').hidden = true;
        onSettingsChanged(true);
      }
    });

    $('pipeChips').addEventListener('click', (e) => {
      const chip = e.target.closest('.pipe-chip');
      if (!chip || chip.disabled) return;
      if (chip.dataset.toggle) {
        const cb = form.elements[chip.dataset.toggle];
        if (cb && !cb.disabled) {
          cb.checked = !cb.checked;
          onSettingsChanged();
        }
        return;
      }
      const panel = chip.dataset.panel;
      const enableKey = chip.dataset.enable;
      if (enableKey) {
        const cb = form.elements[enableKey];
        if (cb && !cb.checked) {
          cb.checked = true;
          openEditorPanel(panel);
          onSettingsChanged();
          return;
        }
      }
      openEditorPanel(state.openPanel === panel ? null : panel);
    });

    $('pipeCloseBtn').addEventListener('click', () => openEditorPanel(null));
    $('pipeDisableBtn').addEventListener('click', () => {
      if (state.openPanel === 'rename') form.elements.renameOn.checked = false;
      else if (state.openPanel === 'sig') form.elements.sigOn.checked = false;
      openEditorPanel(null);
      onSettingsChanged();
    });

    $('quickTargetChips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-target-kb]');
      if (!b) return;
      $('f-targetKB').value = b.dataset.targetKb;
      onSettingsChanged();
    });
    $('quickSizeChips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-resize-px]');
      if (!b) return;
      const px = b.dataset.resizePx;
      const mode = Settings.read().resizeMode;
      if (mode === 'width' || mode === 'fit') $('f-resizeW').value = px;
      if (mode === 'height' || mode === 'fit') $('f-resizeH').value = px;
      onSettingsChanged();
    });
    $('quickPctChips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-resize-pct]');
      if (!b) return;
      $('f-resizePct').value = b.dataset.resizePct;
      onSettingsChanged();
    });
    $('quickRenameChips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-rename-pat]');
      if (!b) return;
      $('f-renamePattern').value = b.dataset.renamePat;
      onSettingsChanged();
    });

    $('presetSelect').addEventListener('change', (e) => {
      e.stopPropagation();
      const v = e.target.value;
      $('presetDelete').hidden = !v.startsWith('u:');
      if (v && Settings.applyPreset(v)) {
        state.activePreset = v;
        onSettingsChanged(true);
      }
    });
    $('presetSave').addEventListener('click', () => {
      const name = (window.prompt(t('presetNamePrompt')) || '').trim();
      if (!name) return;
      Settings.savePreset(name);
      renderPresets();
      $('presetSelect').value = 'u:' + name;
      $('presetDelete').hidden = false;
      state.activePreset = 'u:' + name;
      renderRecipeCards();
    });
    $('presetDelete').addEventListener('click', () => {
      const v = $('presetSelect').value;
      if (v.startsWith('u:')) {
        Settings.deletePreset(v.slice(2));
        state.activePreset = null;
        renderPresets();
        renderRecipeCards();
      }
    });
    $('presetReset').addEventListener('click', () => {
      $('presetSelect').value = '';
      $('presetDelete').hidden = true;
      state.activePreset = null;
      openEditorPanel(null);
      Settings.reset();
      onSettingsChanged();
    });

    $('startBtn').addEventListener('click', startBatch);
    $('cancelBtn').addEventListener('click', cancelBatch);

    window.addEventListener('beforeunload', (e) => {
      if (state.running) { e.preventDefault(); e.returnValue = t('leaveRunning'); return e.returnValue; }
      return undefined;
    });
  }

  // ---------------------------------------------------------------- démarrage
  async function init() {
    applyLanguage(detectLang());
    $('langSelect').value = currentLang;

    if (typeof OffscreenCanvas === 'undefined' || !('convertToBlob' in OffscreenCanvas.prototype)) {
      showAlert(t('unsupportedBrowser'));
      $('startBtn').disabled = true;
      return;
    }

    const cores = navigator.hardwareConcurrency || 4;
    $('f-workers').max = String(Math.max(4, Math.min(64, cores * 2)));
    Settings.init($('settingsForm'));

    state.supported = await detectEncoders();
    document.querySelectorAll('input[name="format"]').forEach((r) => {
      if (r.value !== 'same' && !state.supported.includes(r.value)) r.disabled = true;
    });
    if (!Output.supportsFolder) {
      const r = document.querySelector('input[name=outMode][value=folder]');
      r.disabled = true;
      $('folderUnsupported').hidden = false;
      Settings.defaults.outMode = 'zip';
    }
    Settings.load();
    if (!Output.supportsFolder) document.querySelector('input[name=outMode][value=zip]').checked = true;

    if (typeof AiUpscaler !== 'undefined') {
      state.aiCap = await AiUpscaler.detect();
      if (!state.aiCap.available) {
        const cb = $('f-aiUpscale');
        if (cb) { cb.checked = false; cb.disabled = true; }
      }
    }

    bindEvents();
    refreshTexts();

    state.previewPool = await new WorkerPool(1).init();
    loadSavedLogo();
    // Pré-démarrage du pool principal pour un lancement immédiat
    ensurePool(Math.max(1, Math.min(64, Number(Settings.read().workers) || cores)));
  }

  // Exposé pour les tests / le débogage
  window.BIP = { state, resolveType, addFiles, startBatch };

  init();
})();
