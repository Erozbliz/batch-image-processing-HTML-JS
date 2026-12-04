/* ============================================================
   zip-writer.js — Écrivain ZIP minimal, zéro dépendance.
   - Mode « stocké » (pas de recompression : inutile sur JPEG/WebP/PNG).
   - Noms de fichiers UTF-8 (bit 11) : accents corrects sous Windows.
   - Le ZIP final est un Blob composé de morceaux : pas de grosse copie mémoire.
   - Limites ZIP32 : < 4 Go et < 65 535 entrées par archive (découpage géré par output.js).
   ============================================================ */
'use strict';

const ZipCRC = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[n] = c >>> 0;
  }
  return {
    compute(bytes) {
      let c = 0xFFFFFFFF;
      for (let i = 0; i < bytes.length; i++) c = tbl[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
      return (c ^ 0xFFFFFFFF) >>> 0;
    },
  };
})();

class ZipWriter {
  constructor() {
    this.parts = [];      // en-têtes locaux + données
    this.central = [];    // entrées du répertoire central
    this.offset = 0;      // taille courante des données
    this.count = 0;
    this.encoder = new TextEncoder();
  }

  static MAX_ENTRIES = 65000;
  static MAX_BYTES = 4000 * 1024 * 1024;

  /** Taille approximative de l'archive finale. */
  get size() { return this.offset + this.central.reduce((a, c) => a + c.length, 0) + 22; }

  static dosDateTime(d) {
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
    const date = (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time, date };
  }

  /**
   * Ajoute un fichier.
   * @param {string} path chemin dans l'archive (séparateur '/')
   * @param {Blob} blob contenu
   * @param {number} [crc] CRC32 précalculé (calculé par les workers) ; sinon calculé ici
   */
  async add(path, blob, crc, date) {
    if (crc == null) crc = ZipCRC.compute(new Uint8Array(await blob.arrayBuffer()));
    const name = this.encoder.encode(path.replace(/\\/g, '/').replace(/^\/+/, ''));
    const size = blob.size;
    const { time, date: ddate } = ZipWriter.dosDateTime(date || new Date());

    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);  // signature en-tête local
    lh.setUint16(4, 20, true);          // version nécessaire
    lh.setUint16(6, 0x0800, true);      // drapeau : noms UTF-8
    lh.setUint16(8, 0, true);           // méthode : stocké
    lh.setUint16(10, time, true);
    lh.setUint16(12, ddate, true);
    lh.setUint32(14, crc >>> 0, true);
    lh.setUint32(18, size, true);       // taille compressée
    lh.setUint32(22, size, true);       // taille réelle
    lh.setUint16(26, name.length, true);
    lh.setUint16(28, 0, true);          // champ extra

    const cd = new DataView(new ArrayBuffer(46 + name.length));
    cd.setUint32(0, 0x02014b50, true);  // signature répertoire central
    cd.setUint16(4, 20, true);          // version créatrice
    cd.setUint16(6, 20, true);          // version nécessaire
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, ddate, true);
    cd.setUint32(16, crc >>> 0, true);
    cd.setUint32(20, size, true);
    cd.setUint32(24, size, true);
    cd.setUint16(28, name.length, true);
    cd.setUint16(30, 0, true);          // extra
    cd.setUint16(32, 0, true);          // commentaire
    cd.setUint16(34, 0, true);          // disque
    cd.setUint16(36, 0, true);          // attributs internes
    cd.setUint32(38, 0, true);          // attributs externes
    cd.setUint32(42, this.offset, true);
    new Uint8Array(cd.buffer, 46).set(name);

    this.parts.push(new Uint8Array(lh.buffer), name, blob);
    this.central.push(new Uint8Array(cd.buffer));
    this.offset += 30 + name.length + size;
    this.count++;
  }

  /** Termine l'archive et renvoie le Blob ZIP. */
  finish() {
    const cdSize = this.central.reduce((a, c) => a + c.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(4, 0, true);
    end.setUint16(6, 0, true);
    end.setUint16(8, this.count, true);
    end.setUint16(10, this.count, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, this.offset, true);
    end.setUint16(20, 0, true);
    return new Blob([...this.parts, ...this.central, new Uint8Array(end.buffer)], { type: 'application/zip' });
  }
}
