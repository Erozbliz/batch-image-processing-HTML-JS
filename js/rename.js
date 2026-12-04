/* ============================================================
   rename.js — Renommage par motif + gestion des doublons.
   Jetons (alias FR / ES / EN acceptés quelle que soit la langue) :
     {nom} {nombre} {name}  nom d'origine sans extension
     {n} {n:3}              compteur (avec zéros de remplissage)
     {date} {fecha}         date du traitement (AAAA-MM-JJ)
     {heure} {hora} {time}  heure du traitement (HH-MM-SS)
     {l} {an} {w}           largeur finale
     {h} {al}               hauteur finale
     {ext}                  extension de sortie
   ============================================================ */
'use strict';

const Renamer = {
  EXT: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },

  extFor(type) { return this.EXT[type] || 'img'; },

  pad2(n) { return String(n).padStart(2, '0'); },

  /**
   * @param {object} s réglages (renameOn, renamePattern, renameStart, renameLower, renameSanitize)
   * @param {object} info { base, index, w, h, type, date }
   * @returns {string} nom de fichier avec extension
   */
  makeName(s, info) {
    const ext = this.extFor(info.type);
    let base = info.base;
    if (s.renameOn) {
      const d = info.date || new Date();
      const n = (Number(s.renameStart) || 0) + info.index;
      const pattern = (s.renamePattern || '').trim() || '{nom}';
      base = pattern.replace(/\{([a-zA-Z]+)(?::(\d{1,2}))?\}/g, (m, tok, pad) => {
        switch (tok.toLowerCase()) {
          case 'nom': case 'nombre': case 'name': return info.base;
          case 'n': return pad ? String(n).padStart(Number(pad), '0') : String(n);
          case 'date': case 'fecha':
            return d.getFullYear() + '-' + this.pad2(d.getMonth() + 1) + '-' + this.pad2(d.getDate());
          case 'heure': case 'hora': case 'time':
            return this.pad2(d.getHours()) + '-' + this.pad2(d.getMinutes()) + '-' + this.pad2(d.getSeconds());
          case 'l': case 'an': case 'w': return String(info.w || 0);
          case 'h': case 'al': return String(info.h || 0);
          case 'ext': return ext;
          default: return m;
        }
      });
      if (s.renameSanitize) {
        base = base.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/\s+/g, '_').replace(/[^A-Za-z0-9._-]/g, '');
      }
      if (s.renameLower) base = base.toLowerCase();
    }
    // Caractères interdits sous Windows + points/espaces finaux
    base = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim();
    if (!base) base = 'image';
    return base + '.' + ext;
  },

  /** Ajoute « (1) », « (2) »… si le chemin est déjà utilisé (insensible à la casse, comme Windows). */
  uniquePath(path, used) {
    let candidate = path;
    let k = 1;
    const dot = path.lastIndexOf('.');
    const stem = dot > path.lastIndexOf('/') ? path.slice(0, dot) : path;
    const ext = dot > path.lastIndexOf('/') ? path.slice(dot) : '';
    while (used.has(candidate.toLowerCase())) candidate = stem + ' (' + (k++) + ')' + ext;
    used.add(candidate.toLowerCase());
    return candidate;
  },
};
