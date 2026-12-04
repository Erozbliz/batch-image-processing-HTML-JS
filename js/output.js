/* ============================================================
   output.js — Destinations de sortie.
   - FolderSink : écriture directe dans un dossier (File System Access API,
     Chrome / Edge). Chaque fichier est écrit dès qu'il est prêt → mémoire constante.
   - ZipSink : ZIP téléchargé (tous navigateurs, dont Firefox), découpé
     automatiquement en plusieurs parties au-delà d'un seuil.
   ============================================================ */
'use strict';

const Output = {
  supportsFolder: typeof window !== 'undefined' && 'showDirectoryPicker' in window,

  download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  },

  stamp(d) {
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes());
  },
};

class FolderSink {
  /** Doit être appelé directement dans un clic (activation utilisateur requise). */
  static async pick() {
    const dir = await window.showDirectoryPicker({ id: 'bip-output', mode: 'readwrite' });
    return new FolderSink(dir);
  }

  constructor(dir) {
    this.dir = dir;
    this.name = dir.name;
    this.dirs = new Map([['', Promise.resolve(dir)]]);
  }

  getDir(path) {
    if (this.dirs.has(path)) return this.dirs.get(path);
    const i = path.lastIndexOf('/');
    const parentPath = i >= 0 ? path.slice(0, i) : '';
    const name = path.slice(i + 1);
    const p = this.getDir(parentPath).then((parent) => parent.getDirectoryHandle(name, { create: true }));
    this.dirs.set(path, p);
    return p;
  }

  async exists(dir, name) {
    try { await dir.getFileHandle(name); return true; } catch (e) { return false; }
  }

  /** Écrit le fichier ; ne remplace jamais un fichier existant (ajoute « (1) »). */
  async write(path, blob) {
    const i = path.lastIndexOf('/');
    const dirPath = i >= 0 ? path.slice(0, i) : '';
    let name = path.slice(i + 1);
    const dir = await this.getDir(dirPath);
    if (await this.exists(dir, name)) {
      const dot = name.lastIndexOf('.');
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let k = 1;
      while (await this.exists(dir, stem + ' (' + k + ')' + ext)) k++;
      name = stem + ' (' + k + ')' + ext;
    }
    const fh = await dir.getFileHandle(name, { create: true });
    const ws = await fh.createWritable();
    await ws.write(blob);
    await ws.close();
    return dirPath ? dirPath + '/' + name : name;
  }

  async finish() { return { kind: 'folder', name: this.name }; }
  abort() {}
}

class ZipSink {
  constructor(splitMB, date) {
    this.splitBytes = Math.min(ZipWriter.MAX_BYTES, Math.max(50, Number(splitMB) || 1000) * 1024 * 1024);
    this.base = 'images_' + Output.stamp(date || new Date());
    this.zip = new ZipWriter();
    this.part = 0;
    this.date = date || new Date();
    this.chain = Promise.resolve();
  }

  write(path, blob, crc) {
    // Sérialisé : les résultats arrivent en parallèle mais l'archive est séquentielle.
    this.chain = this.chain.then(async () => {
      const z = this.zip;
      if (z.count > 0 && (z.size + blob.size + 512 > this.splitBytes || z.count >= ZipWriter.MAX_ENTRIES)) {
        this._flush(false);
      }
      await this.zip.add(path, blob, crc, this.date);
    });
    return this.chain.then(() => path);
  }

  _flush(last) {
    this.part++;
    const name = (last && this.part === 1) ? this.base + '.zip' : this.base + '_part' + this.part + '.zip';
    Output.download(this.zip.finish(), name);
    this.zip = new ZipWriter();
  }

  async finish() {
    await this.chain;
    if (this.zip.count > 0) this._flush(true);
    return { kind: 'zip', parts: this.part };
  }

  abort() { this.zip = new ZipWriter(); }
}
