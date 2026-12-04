/* ============================================================
   settings.js — Lecture/écriture du formulaire, persistance
   (localStorage) et préréglages.
   ============================================================ */
'use strict';

const Settings = {
  form: null,
  defaults: null,
  KEY: 'bip.settings',
  PRESETS_KEY: 'bip.presets',

  /** Préréglages classiques intégrés (appliqués sur une base propre). */
  BUILTIN: {
    pPngToJpg:   { format: 'image/jpeg', quality: 90, targetKB: 0,   resizeMode: 'none', anonymize: true,  renameOn: false },
    pWeb:        { format: 'image/jpeg', quality: 82, targetKB: 0,   resizeMode: 'fit',  resizeW: 1920, resizeH: 1920, noUpscale: true, anonymize: true, renameOn: false },
    pWebp:       { format: 'image/webp', quality: 78, targetKB: 0,   resizeMode: 'fit',  resizeW: 1600, resizeH: 1600, noUpscale: true, anonymize: true, renameOn: false },
    pSocial:     { format: 'image/jpeg', quality: 85, targetKB: 0,   resizeMode: 'fit',  resizeW: 1080, resizeH: 1080, noUpscale: true, anonymize: true, renameOn: false },
    pMail:       { format: 'image/jpeg', quality: 80, targetKB: 300, resizeMode: 'fit',  resizeW: 1280, resizeH: 1280, noUpscale: true, anonymize: true, renameOn: false },
    pSmall:      { format: 'image/jpeg', quality: 65, targetKB: 0,   resizeMode: 'fit',  resizeW: 1280, resizeH: 1280, noUpscale: true, anonymize: true, renameOn: false },
    pHd:         { format: 'image/jpeg', quality: 85, targetKB: 0,   resizeMode: 'fit',  resizeW: 1920, resizeH: 1080, noUpscale: true, anonymize: true, renameOn: false },
    p4k:         { format: 'image/jpeg', quality: 90, targetKB: 0,   resizeMode: 'fit',  resizeW: 3840, resizeH: 3840, noUpscale: true, anonymize: true, renameOn: false },
    pThumb:      { format: 'image/jpeg', quality: 78, targetKB: 0,   resizeMode: 'fit',  resizeW: 400,  resizeH: 400,  noUpscale: true, anonymize: true, renameOn: false },
    pAiUpscale:  { format: 'image/jpeg', quality: 90, targetKB: 0,   resizeMode: 'none', aiUpscale: true, anonymize: true, renameOn: false },
    pAnon:       { format: 'same',       quality: 92, targetKB: 0,   resizeMode: 'none', anonymize: true,  renameOn: false, sigOn: false },
    pAnonRename: { format: 'same',       quality: 92, targetKB: 0,   resizeMode: 'none', anonymize: true,  renameOn: true,  renamePattern: 'photo_{n:3}', renameStart: 1, sigOn: false },
    pArchive:    { format: 'image/png',  quality: 100, targetKB: 0,  resizeMode: 'none', anonymize: false, renameOn: false, sigOn: false },
  },

  init(form) {
    this.form = form;
    this.defaults = this.read();
    // Valeur par défaut des workers = nombre de cœurs logiques
    this.defaults.workers = Math.max(1, Math.min(32, navigator.hardwareConcurrency || 4));
  },

  /** Lit le formulaire → objet plat {nom: valeur}. */
  read() {
    const out = {};
    for (const el of this.form.elements) {
      if (!el.name) continue;
      if (el.type === 'checkbox') out[el.name] = el.checked;
      else if (el.type === 'radio') { if (el.checked) out[el.name] = el.value; }
      else if (el.type === 'number' || el.type === 'range') out[el.name] = el.value === '' ? 0 : Number(el.value);
      else out[el.name] = el.value;
    }
    return out;
  },

  /** Écrit un objet (même partiel) dans le formulaire. */
  write(obj) {
    for (const el of this.form.elements) {
      if (!el.name || !(el.name in obj)) continue;
      const v = obj[el.name];
      if (el.type === 'checkbox') el.checked = el.disabled ? false : !!v;
      else if (el.type === 'radio') el.checked = (el.value === String(v));
      else if (el.tagName === 'SELECT') {
        if ([...el.options].some((o) => o.value === String(v) && !o.disabled)) el.value = String(v);
      } else el.value = v;
    }
  },

  save() {
    try { localStorage.setItem(this.KEY, JSON.stringify(this.read())); } catch (e) { /* ignore */ }
  },

  load() {
    this.write(this.defaults);
    try {
      const raw = localStorage.getItem(this.KEY);
      if (raw) this.write(JSON.parse(raw));
    } catch (e) { /* ignore */ }
  },

  reset() { this.write(this.defaults); this.save(); },

  // ---------- Préréglages utilisateur ----------
  userPresets() {
    try { return JSON.parse(localStorage.getItem(this.PRESETS_KEY) || '{}') || {}; } catch (e) { return {}; }
  },

  savePreset(name) {
    const all = this.userPresets();
    const data = this.read();
    delete data.outMode; // la destination reste un choix ponctuel
    all[name] = data;
    try { localStorage.setItem(this.PRESETS_KEY, JSON.stringify(all)); } catch (e) { /* ignore */ }
  },

  deletePreset(name) {
    const all = this.userPresets();
    delete all[name];
    try { localStorage.setItem(this.PRESETS_KEY, JSON.stringify(all)); } catch (e) { /* ignore */ }
  },

  /** id = 'b:pWeb' (intégré) ou 'u:Nom' (utilisateur). */
  applyPreset(id) {
    if (!id) return false;
    if (id.startsWith('b:')) {
      const p = this.BUILTIN[id.slice(2)];
      if (!p) return false;
      // On repart des valeurs par défaut (hors préférences de sortie/performance/signature)
      const cur = this.read();
      const base = Object.assign({}, this.defaults, {
        workers: cur.workers, outMode: cur.outMode, keepTree: cur.keepTree, zipSplitMB: cur.zipSplitMB,
      }, p);
      this.write(base);
    } else if (id.startsWith('u:')) {
      const p = this.userPresets()[id.slice(2)];
      if (!p) return false;
      this.write(p);
    }
    this.save();
    return true;
  },
};
