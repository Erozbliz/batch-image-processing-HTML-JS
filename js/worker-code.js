/* ============================================================
   worker-code.js — Moteur de traitement d'image.

   IMPORTANT : la fonction imageEngine() doit rester AUTONOME (aucune
   référence à une variable extérieure), car son code source est
   sérialisé (toString) dans une URL Blob pour créer les Web Workers.
   C'est ce qui permet de fonctionner en double-clic (file://), où
   Chrome interdit new Worker('fichier.js').

   Utilisation :
     - dans un worker : imageEngine(self)  → écoute les messages
     - sur le thread principal (repli / aperçu / tests) : imageEngine(null)
   ============================================================ */
'use strict';

function imageEngine(scope) {
  'use strict';

  // ------------------------------------------------------------------
  // TODO HEIC (photos iPhone) — non pris en charge nativement par Chrome/Firefox.
  // Pour l'ajouter un jour :
  //   1. Copier LOCALEMENT une bibliothèque de décodage (ex. libheif-js, wasm)
  //      dans un dossier /lib du projet. Ne JAMAIS la charger depuis un CDN :
  //      l'outil doit rester 100 % hors-ligne (la CSP bloque de toute façon le réseau).
  //   2. La charger dans le worker (importScripts sur une URL Blob construite
  //      depuis le thread principal, car fetch/file:// est bloqué).
  //   3. Dans decode() ci-dessous : si file.type est 'image/heic' / 'image/heif'
  //      ou si l'extension est .heic/.heif → décoder en ImageData avec la
  //      bibliothèque, puis createImageBitmap(imageData).
  //   4. Retirer 'heic'/'heif' de la liste des formats ignorés dans app.js
  //      (HEIC_EXT) et l'ajouter à SUPPORTED_EXT.
  // ------------------------------------------------------------------

  const MAX_DIM = 32767;            // limite des canvas (Chrome/Firefox)
  const MAX_AREA = 268000000;       // ~268 Mpx

  let logoBmp = null;
  let logoReady = Promise.resolve();

  // ---------------- CRC32 (pour le ZIP, calculé ici en parallèle) ----------------
  const CRC_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      tbl[n] = c >>> 0;
    }
    return tbl;
  })();
  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  // ---------------- Dimensions cibles ----------------
  function computeSize(sw, sh, s) {
    const W = Number(s.resizeW) || 0;
    const H = Number(s.resizeH) || 0;
    let scale = 1;
    let capped = false;
    switch (s.resizeMode) {
      case 'width': if (W > 0) scale = W / sw; break;
      case 'height': if (H > 0) scale = H / sh; break;
      case 'fit': {
        const a = W > 0 ? W / sw : Infinity;
        const b = H > 0 ? H / sh : Infinity;
        scale = Math.min(a, b);
        if (!isFinite(scale)) scale = 1;
        break;
      }
      case 'percent': if (Number(s.resizePct) > 0) scale = Number(s.resizePct) / 100; break;
      default:
        if (s.aiUpscale) scale = 2;
        break;
    }
    const maxUp = s.aiUpscale ? 2 : 1;
    if (s.noUpscale && scale > maxUp) { scale = maxUp; capped = true; }
    let w = Math.max(1, Math.round(sw * scale));
    let h = Math.max(1, Math.round(sh * scale));
    // Valeur exacte demandée sur l'axe contraint (évite les arrondis à ±1 px)
    if (!capped && (scale !== 1 || (s.resizeMode !== 'none' && s.resizeMode !== 'percent'))) {
      if (s.resizeMode === 'width' && W > 0) w = W;
      if (s.resizeMode === 'height' && H > 0) h = H;
    }
    return { w, h };
  }

  // ---------------- Redimensionnement de qualité (réduction par paliers ÷2) ----------------
  function makeCanvas(w, h) {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    return [c, ctx];
  }

  function drawResized(ctx, src, dx, dy, w, h) {
    let cur = src;
    let cw = src.width;
    let ch = src.height;
    // Tant que l'on réduit de plus de moitié, on divise par 2 : évite le crénelage/moiré.
    while (cw / 2 >= w && ch / 2 >= h && cw > 2 && ch > 2) {
      const nw = Math.max(w, Math.round(cw / 2));
      const nh = Math.max(h, Math.round(ch / 2));
      const [c, cx] = makeCanvas(nw, nh);
      cx.drawImage(cur, 0, 0, nw, nh);
      if (cur !== src && cur.width) { cur.width = 0; cur.height = 0; } // libère la mémoire
      cur = c; cw = nw; ch = nh;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cur, dx, dy, w, h);
    if (cur !== src) { cur.width = 0; cur.height = 0; }
  }

  // ---------------- Signature (texte et/ou logo) ----------------
  function fontString(s, px) {
    return (s.sigBold ? 'bold ' : '') + Math.max(1, Math.round(px)) + 'px ' + (s.sigFont || 'Arial, sans-serif');
  }

  /** Mesure le bloc [logo][espace][texte]. maxH > 0 → contraint en hauteur (mode bandeau). */
  function buildBlock(ctx, s, logo, w, maxH) {
    const text = (s.sigText || '').trim();
    const useText = !!(s.sigTextOn && text);
    const useLogo = !!(s.sigLogoOn && logo);
    if (!useText && !useLogo) return null;

    let fs = Math.max(6, w * (Number(s.sigSize) || 4) / 100);
    let lw = 0;
    let lh = 0;
    if (useLogo) {
      lw = Math.max(4, w * (Number(s.sigLogoSize) || 15) / 100);
      lh = lw * logo.height / logo.width;
    }
    if (maxH > 0) {
      fs = Math.min(fs, maxH * 0.6);
      if (lh > maxH * 0.8) { const k = (maxH * 0.8) / lh; lw *= k; lh *= k; }
    }
    let tw = 0;
    if (useText) { ctx.font = fontString(s, fs); tw = ctx.measureText(text).width; }
    const gap = useText && useLogo ? fs * 0.5 : 0;
    return {
      text, useText, useLogo, fs, lw, lh, tw, gap,
      bw: lw + gap + tw,
      bh: Math.max(lh, useText ? fs * 1.25 : 0),
    };
  }

  function scaleBlock(b, k) {
    if (k >= 1) return b;
    b.fs *= k; b.lw *= k; b.lh *= k; b.tw *= k; b.gap *= k; b.bw *= k; b.bh *= k;
    return b;
  }

  function drawBlock(ctx, s, logo, b, x, y) {
    let cx = x;
    if (b.useLogo) {
      ctx.drawImage(logo, cx, y + (b.bh - b.lh) / 2, b.lw, b.lh);
      cx += b.lw + b.gap;
    }
    if (b.useText) {
      ctx.save();
      ctx.font = fontString(s, b.fs);
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const ty = y + b.bh / 2;
      if (s.sigShadow) {
        ctx.shadowColor = 'rgba(0,0,0,0.6)';
        ctx.shadowBlur = b.fs * 0.15;
        ctx.shadowOffsetX = b.fs * 0.04;
        ctx.shadowOffsetY = b.fs * 0.04;
      }
      if (s.sigOutline) {
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(1, b.fs * 0.08);
        ctx.strokeStyle = s.sigOutlineColor || '#000000';
        ctx.strokeText(b.text, cx, ty);
        ctx.shadowColor = 'transparent';
      }
      ctx.fillStyle = s.sigColor || '#ffffff';
      ctx.fillText(b.text, cx, ty);
      ctx.restore();
    }
  }

  /** geo = { w, h, band, yImg } : taille de l'image, hauteur du bandeau, position Y de l'image. */
  function drawSignature(ctx, s, logo, geo) {
    if (!s.sigOn) return;
    const { w, h, band, yImg } = geo;
    const alpha = Math.min(1, Math.max(0.05, (Number(s.sigOpacity) || 100) / 100));

    if (s.sigMode === 'band' && band > 0) {
      const by = s.bandPos === 'top' ? 0 : h;
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.fillStyle = s.bandColor || '#111111';
      ctx.fillRect(0, by, w, band);
      const b = buildBlock(ctx, s, logo, w, band);
      if (b) {
        const m = Math.max(band * 0.3, w * 0.01);
        if (b.bw > w - 2 * m) scaleBlock(b, (w - 2 * m) / b.bw);
        let x = m;
        if (s.bandAlign === 'center') x = (w - b.bw) / 2;
        else if (s.bandAlign !== 'left') x = w - m - b.bw;
        ctx.globalAlpha = alpha;
        drawBlock(ctx, s, logo, b, x, by + (band - b.bh) / 2);
      }
      ctx.restore();
      return;
    }

    // ---- Mode superposé ----
    const b = buildBlock(ctx, s, logo, w, 0);
    if (!b) return;
    const margin = Math.min(w, h) * (Number(s.sigMargin) || 0) / 100;
    const availW = Math.max(1, w - 2 * margin);
    const availH = Math.max(1, h - 2 * margin);
    scaleBlock(b, Math.min(availW / b.bw, availH / b.bh, 1));

    ctx.save();
    ctx.globalAlpha = alpha;
    if (s.sigTile) {
      // Mosaïque diagonale répétée sur toute l'image (dissuade le recadrage)
      ctx.beginPath();
      ctx.rect(0, yImg, w, h);
      ctx.clip();
      ctx.translate(w / 2, yImg + h / 2);
      ctx.rotate(-Math.PI / 6);
      const stepX = b.bw + Math.max(b.bh * 2, w * 0.06);
      const stepY = b.bh * 3.2;
      const R = Math.hypot(w, h) / 2 + Math.max(stepX, stepY);
      let row = 0;
      for (let y = -R; y < R; y += stepY, row++) {
        const off = (row % 2) * stepX / 2;
        for (let x = -R - off; x < R; x += stepX) drawBlock(ctx, s, logo, b, x, y);
      }
    } else {
      const pos = s.sigPos || 'br';
      const v = pos[0];
      const hpos = pos[1];
      const x = hpos === 'l' ? margin : hpos === 'c' ? (w - b.bw) / 2 : w - margin - b.bw;
      const y = v === 't' ? margin : v === 'm' ? (h - b.bh) / 2 : h - margin - b.bh;
      drawBlock(ctx, s, logo, b, x, yImg + y);
    }
    ctx.restore();
  }

  // ---------------- Métadonnées (conservation si anonymisation désactivée) ----------------
  const EXIF_PREFIX = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"
  const XMP_JPEG_PREFIX = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0');
  const ICC_JPEG_PREFIX = new TextEncoder().encode('ICC_PROFILE\0');
  const XMP_PNG_PREFIX = new TextEncoder().encode('XML:com.adobe.xmp\0\0\0\0\0');
  const PNG_META_TYPES = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'iCCP', 'tIME']);

  function startsWithBytes(buf, prefix) {
    if (buf.length < prefix.length) return false;
    for (let i = 0; i < prefix.length; i++) if (buf[i] !== prefix[i]) return false;
    return true;
  }

  function concatBytes(parts) {
    let total = 0;
    for (let i = 0; i < parts.length; i++) total += parts[i].length;
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].length; }
    return out;
  }

  /**
   * createImageBitmap() applique déjà la rotation EXIF sur les pixels.
   * Si l'on réinjecte l'EXIF d'origine, il faut remettre le tag Orientation (0x0112) à 1
   * pour éviter qu'un visualiseur ne pivote l'image une seconde fois.
   */
  function normalizeExifOrientation(tiff) {
    if (!tiff || tiff.length < 16) return;
    const le = tiff[0] === 0x49 && tiff[1] === 0x49;
    const be = tiff[0] === 0x4D && tiff[1] === 0x4D;
    if (!le && !be) return;
    const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
    if (dv.getUint16(2, le) !== 42) return;
    const ifd0 = dv.getUint32(4, le);
    if (ifd0 < 8 || ifd0 + 2 > tiff.length) return;
    const count = dv.getUint16(ifd0, le);
    for (let i = 0; i < count; i++) {
      const off = ifd0 + 2 + i * 12;
      if (off + 12 > tiff.length) break;
      if (dv.getUint16(off, le) === 0x0112) {
        if (dv.getUint16(off + 2, le) === 3 && dv.getUint32(off + 4, le) === 1) {
          dv.setUint16(off + 8, 1, le);
        }
        break;
      }
    }
  }

  function makePngChunk(typeStr, data) {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = typeStr.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
    return out;
  }

  function makeWebpChunk(fourcc, data) {
    const pad = data.length & 1;
    const out = new Uint8Array(8 + data.length + pad);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < 4; i++) out[i] = fourcc.charCodeAt(i);
    dv.setUint32(4, data.length, true);
    out.set(data, 8);
    return out;
  }

  /** Extrait EXIF, GPS, XMP, IPTC, ICC et commentaires depuis JPEG, PNG ou WebP. */
  function extractMetadata(bytes) {
    const meta = { jpegSegments: [], pngChunks: [], exifTiff: null, xmp: null, icc: null };
    if (!bytes || bytes.length < 12) return meta;

    // --- JPEG ---
    if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
      const iccParts = [];
      let pos = 2;
      while (pos + 1 < bytes.length) {
        while (pos < bytes.length && bytes[pos] !== 0xFF) pos++;
        while (pos < bytes.length && bytes[pos] === 0xFF) pos++;
        if (pos >= bytes.length) break;
        const marker = bytes[pos++];
        if (marker === 0xDA || marker === 0xD9) break; // SOS / EOI
        if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) continue;
        if (pos + 2 > bytes.length) break;
        const len = (bytes[pos] << 8) | bytes[pos + 1];
        if (len < 2 || pos + len > bytes.length) break;
        const segStart = pos - 2;
        const segEnd = pos + len;
        if (marker === 0xE1 || marker === 0xE2 || marker === 0xEC || marker === 0xED || marker === 0xFE) {
          const seg = bytes.slice(segStart, segEnd);
          const payload = seg.subarray(4);
          if (marker === 0xE1 && startsWithBytes(payload, EXIF_PREFIX)) {
            const tiff = payload.subarray(6);
            normalizeExifOrientation(tiff);
            if (!meta.exifTiff) meta.exifTiff = tiff.slice();
          } else if (marker === 0xE1 && startsWithBytes(payload, XMP_JPEG_PREFIX)) {
            if (!meta.xmp) meta.xmp = payload.slice(XMP_JPEG_PREFIX.length);
          } else if (marker === 0xE2 && startsWithBytes(payload, ICC_JPEG_PREFIX) && payload.length > 14) {
            const seq = payload[12];
            if (seq >= 1) iccParts[seq - 1] = payload.slice(14);
          }
          meta.jpegSegments.push(seg);
        }
        pos = segEnd;
      }
      if (iccParts.length && iccParts.every(Boolean)) meta.icc = concatBytes(iccParts);
      return meta;
    }

    // --- PNG ---
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let pos = 8;
      while (pos + 12 <= bytes.length) {
        const len = dv.getUint32(pos, false);
        if (pos + 12 + len > bytes.length) break;
        const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
        if (type === 'IEND') break;
        if (PNG_META_TYPES.has(type)) {
          const data = bytes.slice(pos + 8, pos + 8 + len);
          if (type === 'eXIf') {
            normalizeExifOrientation(data);
            if (!meta.exifTiff) meta.exifTiff = data.slice();
            meta.pngChunks.push(makePngChunk('eXIf', data));
          } else {
            if (type === 'iTXt' && startsWithBytes(data, XMP_PNG_PREFIX) && !meta.xmp) {
              meta.xmp = data.slice(XMP_PNG_PREFIX.length);
            }
            meta.pngChunks.push(bytes.slice(pos, pos + 12 + len));
          }
        }
        pos += 12 + len;
      }
      return meta;
    }

    // --- WebP ---
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let pos = 12;
      while (pos + 8 <= bytes.length) {
        const fourcc = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
        const len = dv.getUint32(pos + 4, true);
        if (pos + 8 + len > bytes.length) break;
        if (fourcc === 'EXIF' && !meta.exifTiff) {
          let tiff = bytes.slice(pos + 8, pos + 8 + len);
          if (startsWithBytes(tiff, EXIF_PREFIX)) tiff = tiff.slice(6);
          normalizeExifOrientation(tiff);
          meta.exifTiff = tiff;
        } else if (fourcc === 'XMP ' && !meta.xmp) {
          meta.xmp = bytes.slice(pos + 8, pos + 8 + len);
        } else if (fourcc === 'ICCP' && !meta.icc) {
          meta.icc = bytes.slice(pos + 8, pos + 8 + len);
        }
        pos += 8 + len + (len & 1);
      }
    }
    return meta;
  }

  function makeJpegSegment(marker, payload) {
    const len = payload.length + 2;
    const out = new Uint8Array(2 + len);
    out[0] = 0xFF;
    out[1] = marker;
    out[2] = (len >>> 8) & 0xFF;
    out[3] = len & 0xFF;
    out.set(payload, 4);
    return out;
  }

  /** Réinjecte les métadonnées dans l'image encodée (JPEG, PNG ou WebP). */
  function injectMetadata(outBytes, outType, meta, w, h) {
    if (!meta) return outBytes;

    // --- Sortie JPEG ---
    if (outType === 'image/jpeg' && outBytes.length > 4 && outBytes[0] === 0xFF && outBytes[1] === 0xD8) {
      let segs = meta.jpegSegments;
      if (!segs.length) {
        segs = [];
        if (meta.exifTiff && meta.exifTiff.length <= 65527) {
          segs.push(makeJpegSegment(0xE1, concatBytes([EXIF_PREFIX, meta.exifTiff])));
        }
        if (meta.xmp && meta.xmp.length <= 65500) {
          segs.push(makeJpegSegment(0xE1, concatBytes([XMP_JPEG_PREFIX, meta.xmp])));
        }
        if (meta.icc && meta.icc.length) {
          const maxChunk = 65519;
          const total = Math.ceil(meta.icc.length / maxChunk);
          if (total <= 255) {
            for (let i = 0; i < total; i++) {
              const part = meta.icc.subarray(i * maxChunk, (i + 1) * maxChunk);
              const hdr = new Uint8Array(14);
              hdr.set(ICC_JPEG_PREFIX, 0);
              hdr[12] = i + 1;
              hdr[13] = total;
              segs.push(makeJpegSegment(0xE2, concatBytes([hdr, part])));
            }
          }
        }
      }
      if (!segs.length) return outBytes;
      // Insérer après APP0 (JFIF) s'il est présent juste après SOI
      let ins = 2;
      if (outBytes[2] === 0xFF && outBytes[3] === 0xE0 && outBytes.length >= 6) {
        const app0Len = (outBytes[4] << 8) | outBytes[5];
        if (2 + 2 + app0Len < outBytes.length) ins = 4 + app0Len;
      }
      return concatBytes([outBytes.subarray(0, ins), ...segs, outBytes.subarray(ins)]);
    }

    // --- Sortie PNG ---
    if (outType === 'image/png' && outBytes.length > 33 && outBytes[0] === 0x89 && outBytes[1] === 0x50) {
      let chunks = meta.pngChunks;
      if (!chunks.length) {
        chunks = [];
        if (meta.exifTiff) chunks.push(makePngChunk('eXIf', meta.exifTiff));
        if (meta.xmp) chunks.push(makePngChunk('iTXt', concatBytes([XMP_PNG_PREFIX, meta.xmp])));
      }
      if (!chunks.length) return outBytes;
      const dv = new DataView(outBytes.buffer, outBytes.byteOffset, outBytes.byteLength);
      const ihdrLen = dv.getUint32(8, false);
      const ins = 8 + 12 + ihdrLen;
      if (ins >= outBytes.length) return outBytes;
      return concatBytes([outBytes.subarray(0, ins), ...chunks, outBytes.subarray(ins)]);
    }

    // --- Sortie WebP (conteneur étendu VP8X) ---
    if (outType === 'image/webp' && outBytes.length > 20 &&
        outBytes[0] === 0x52 && outBytes[1] === 0x49 && outBytes[8] === 0x57 && outBytes[9] === 0x45) {
      if (!meta.exifTiff && !meta.xmp && !meta.icc) return outBytes;
      const dv = new DataView(outBytes.buffer, outBytes.byteOffset, outBytes.byteLength);
      const bodyChunks = [];
      let hasAlpha = false;
      let existingFlags = 0;
      let pos = 12;
      while (pos + 8 <= outBytes.length) {
        const fourcc = String.fromCharCode(outBytes[pos], outBytes[pos + 1], outBytes[pos + 2], outBytes[pos + 3]);
        const len = dv.getUint32(pos + 4, true);
        const end = pos + 8 + len + (len & 1);
        if (pos + 8 + len > outBytes.length) break;
        if (fourcc === 'VP8X' && len >= 10) {
          existingFlags = outBytes[pos + 8];
          if (existingFlags & 0x10) hasAlpha = true;
        } else if (fourcc === 'ALPH') {
          hasAlpha = true;
          bodyChunks.push(outBytes.subarray(pos, end));
        } else if (fourcc === 'VP8L') {
          if (len >= 5 && (outBytes[pos + 12] & 0x10)) hasAlpha = true;
          bodyChunks.push(outBytes.subarray(pos, end));
        } else if (fourcc === 'VP8 ') {
          bodyChunks.push(outBytes.subarray(pos, end));
        }
        pos = end;
      }
      if (!bodyChunks.length) return outBytes;

      const vp8x = new Uint8Array(10);
      let flags = (existingFlags & 0x12) | (hasAlpha ? 0x10 : 0);
      if (meta.icc) flags |= 0x20;
      if (meta.exifTiff) flags |= 0x08;
      if (meta.xmp) flags |= 0x04;
      vp8x[0] = flags;
      const cw1 = Math.max(0, w - 1);
      const ch1 = Math.max(0, h - 1);
      vp8x[4] = cw1 & 0xFF; vp8x[5] = (cw1 >>> 8) & 0xFF; vp8x[6] = (cw1 >>> 16) & 0xFF;
      vp8x[7] = ch1 & 0xFF; vp8x[8] = (ch1 >>> 8) & 0xFF; vp8x[9] = (ch1 >>> 16) & 0xFF;

      const all = [makeWebpChunk('VP8X', vp8x)];
      if (meta.icc) all.push(makeWebpChunk('ICCP', meta.icc));
      for (const c of bodyChunks) all.push(c);
      if (meta.exifTiff) all.push(makeWebpChunk('EXIF', meta.exifTiff));
      if (meta.xmp) all.push(makeWebpChunk('XMP ', meta.xmp));

      const body = concatBytes(all);
      const riff = new Uint8Array(12 + body.length);
      const rdv = new DataView(riff.buffer);
      riff.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
      rdv.setUint32(4, 4 + body.length, true);
      riff.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
      riff.set(body, 12);
      return riff;
    }

    return outBytes;
  }

  // ---------------- Encodage (+ poids cible par dichotomie) ----------------
  async function encode(canvas, type, s, reserveBytes) {
    const lossy = type === 'image/jpeg' || type === 'image/webp';
    const q0 = Math.min(1, Math.max(0.01, (Number(s.quality) || 82) / 100));
    const opt = (q) => (lossy ? { type, quality: q } : { type });
    let blob = await canvas.convertToBlob(opt(q0));
    let usedQ = lossy ? q0 : null;
    let overTarget = false;
    const rawTarget = (Number(s.targetKB) || 0) * 1024;
    const target = rawTarget > 0 ? Math.max(1024, rawTarget - (reserveBytes || 0)) : 0;

    if (lossy && rawTarget > 0 && blob.size > target) {
      let lo = 0.02;
      let hi = q0;
      let best = null;
      for (let i = 0; i < 7; i++) {
        const mid = (lo + hi) / 2;
        const b = await canvas.convertToBlob(opt(mid));
        if (b.size <= target) { best = b; usedQ = mid; lo = mid; } else { hi = mid; }
      }
      if (!best) {
        best = await canvas.convertToBlob(opt(0.02));
        usedQ = 0.02;
        overTarget = best.size > target;
      }
      blob = best;
    }
    return { blob, quality: usedQ, overTarget };
  }

  // ---------------- Décodage ----------------
  async function decode(file) {
    try {
      // L'orientation EXIF est appliquée par défaut (imageOrientation: 'from-image').
      return await createImageBitmap(file);
    } catch (e) {
      throw new Error('DECODE_FAILED');
    }
  }

  // ---------------- Pipeline complet pour une image ----------------
  async function processImage(file, s, outType, preDecoded) {
    await logoReady;
    const keepMeta = s.anonymize === false;
    let meta = null;
    if (keepMeta) {
      try { meta = extractMetadata(new Uint8Array(await file.arrayBuffer())); } catch (e) { meta = null; }
    }

    const hasPre = !!(preDecoded && preDecoded.bitmap);
    const bmp = hasPre ? preDecoded.bitmap : await decode(file);
    const srcW = hasPre && preDecoded.srcW ? preDecoded.srcW : bmp.width;
    const srcH = hasPre && preDecoded.srcH ? preDecoded.srcH : bmp.height;
    const { w, h } = computeSize(srcW, srcH, s);
    const band = s.sigOn && s.sigMode === 'band'
      ? Math.max(8, Math.round(h * (Number(s.bandSize) || 8) / 100)) : 0;
    const cw = w;
    const ch = h + band;
    if (cw > MAX_DIM || ch > MAX_DIM || cw * ch > MAX_AREA) { bmp.close(); throw new Error('TOO_LARGE'); }

    const [canvas, ctx] = makeCanvas(cw, ch);
    if (outType === 'image/jpeg') {
      // Le JPEG ne gère pas la transparence : on remplit avec la couleur de fond.
      ctx.fillStyle = s.bg || '#ffffff';
      ctx.fillRect(0, 0, cw, ch);
    }
    const yImg = band && s.bandPos === 'top' ? band : 0;
    drawResized(ctx, bmp, 0, yImg, w, h);
    bmp.close();

    drawSignature(ctx, s, logoBmp, { w, h, band, yImg });

    let metaReserve = 0;
    if (meta) {
      if (outType === 'image/jpeg') metaReserve = meta.jpegSegments.reduce((a, x) => a + x.length, 0) || ((meta.exifTiff ? meta.exifTiff.length : 0) + (meta.xmp ? meta.xmp.length : 0));
      else if (outType === 'image/webp') metaReserve = (meta.exifTiff ? meta.exifTiff.length : 0) + (meta.xmp ? meta.xmp.length : 0) + (meta.icc ? meta.icc.length : 0);
    }

    const res = await encode(canvas, outType, s, metaReserve);
    const finalType = res.blob.type || outType;
    let bytes = new Uint8Array(await res.blob.arrayBuffer());
    let finalBlob = res.blob;
    if (keepMeta && meta) {
      const injected = injectMetadata(bytes, finalType, meta, cw, ch);
      if (injected !== bytes) {
        bytes = injected;
        finalBlob = new Blob([bytes], { type: finalType });
      }
    }
    const rawTarget = (Number(s.targetKB) || 0) * 1024;
    const overTarget = res.overTarget || (rawTarget > 0 && finalBlob.size > rawTarget && (finalType === 'image/jpeg' || finalType === 'image/webp'));
    const crc = crc32(bytes);
    canvas.width = 0; canvas.height = 0;
    return {
      blob: finalBlob, type: finalType, size: finalBlob.size,
      w: cw, h: ch, srcW, srcH, quality: res.quality, overTarget, crc,
      aiUsed: !!(preDecoded && preDecoded.aiUsed),
      aiBackend: (preDecoded && preDecoded.aiBackend) || null,
    };
  }

  function setLogo(blob) {
    if (logoBmp && logoBmp.close) logoBmp.close();
    logoBmp = null;
    logoReady = blob
      ? createImageBitmap(blob).then((b) => { logoBmp = b; }).catch(() => { logoBmp = null; })
      : Promise.resolve();
    return logoReady;
  }

  // ---------------- Mode worker : boucle de messages ----------------
  if (scope) {
    scope.onmessage = async (e) => {
      const d = e.data || {};
      if (d.type === 'ping') { scope.postMessage({ type: 'pong' }); return; }
      if (d.type === 'logo') { setLogo(d.blob || null); return; }
      if (d.type === 'job') {
        try {
          const r = await processImage(d.file, d.opts, d.outType, d.preDecoded || null);
          scope.postMessage(Object.assign({ id: d.id, ok: true }, r));
        } catch (err) {
          scope.postMessage({ id: d.id, ok: false, error: (err && err.message) || String(err) });
        }
      }
    };
  }

  return { processImage, setLogo, computeSize, crc32 };
}
