/* ============================================================
   tests/test.js — Suite d'auto-tests automatisés en navigateur.
   ============================================================ */
'use strict';

(() => {
  const resultsEl = document.getElementById('results');
  const summaryEl = document.getElementById('summary');

  function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'Assertion failed');
  }
  function assertEq(actual, expected, msg) {
    if (actual !== expected) {
      throw new Error((msg ? msg + ' — ' : '') + `attendu ${JSON.stringify(expected)}, obtenu ${JSON.stringify(actual)}`);
    }
  }

  /** Génère une image PNG (avec option bruit ou transparence). */
  async function makeTestImage(w, h, mode = 'solid', type = 'image/png') {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext('2d');
    if (mode === 'transparent') {
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#0000ff';
      ctx.fillRect(w - 10, h - 10, 10, 10);
    } else if (mode === 'noise') {
      const img = ctx.createImageData(w, h);
      let seed = 123456789;
      for (let i = 0; i < img.data.length; i += 4) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        img.data[i] = seed & 255;
        img.data[i + 1] = (seed >>> 8) & 255;
        img.data[i + 2] = (seed >>> 16) & 255;
        img.data[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
    } else {
      ctx.fillStyle = '#336699';
      ctx.fillRect(0, 0, w, h);
    }
    const blob = await c.convertToBlob({ type, quality: 0.95 });
    return new File([blob], 'sample.' + (type === 'image/jpeg' ? 'jpg' : 'png'), { type });
  }

  /** Construit un segment APP1 EXIF valide (TIFF little-endian, Orientation=6 + tag GPS/appareil). */
  async function injectFakeExif(jpegBlob, orientation = 6) {
    const src = new Uint8Array(await jpegBlob.arrayBuffer());
    assert(src[0] === 0xFF && src[1] === 0xD8, 'JPEG source invalide');

    // TIFF little-endian : en-tête (8) + IFD0 avec 2 entrées (2 + 24 + 4 = 30) + chaîne ASCII (48)
    const infoStr = new TextEncoder().encode('GPS_LAT_48.8566_LON_2.3522_Camera_TestModel\0');
    const tiff = new Uint8Array(8 + 2 + 24 + 4 + infoStr.length);
    const dv = new DataView(tiff.buffer);
    tiff[0] = 0x49; tiff[1] = 0x49; // 'II' (little-endian)
    dv.setUint16(2, 42, true);
    dv.setUint32(4, 8, true);       // IFD0 offset = 8
    dv.setUint16(8, 2, true);       // 2 entrées
    // Entrée 1 : Orientation (0x0112), SHORT (3), count 1, value = orientation
    dv.setUint16(10, 0x0112, true);
    dv.setUint16(12, 3, true);
    dv.setUint32(14, 1, true);
    dv.setUint16(18, orientation, true);
    // Entrée 2 : ImageDescription (0x010E), ASCII (2), count = infoStr.length, offset = 38
    dv.setUint16(22, 0x010E, true);
    dv.setUint16(24, 2, true);
    dv.setUint32(26, infoStr.length, true);
    dv.setUint32(30, 38, true);
    dv.setUint32(34, 0, true);      // next IFD = 0
    tiff.set(infoStr, 38);

    const prefix = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // Exif\0\0
    const segLen = prefix.length + tiff.length + 2;
    const seg = new Uint8Array(2 + segLen);
    seg[0] = 0xFF;
    seg[1] = 0xE1; // APP1
    seg[2] = (segLen >>> 8) & 0xFF;
    seg[3] = segLen & 0xFF;
    seg.set(prefix, 4);
    seg.set(tiff, 10);

    const out = new Uint8Array(src.length + seg.length);
    out.set(src.subarray(0, 2), 0);
    out.set(seg, 2);
    out.set(src.subarray(2), 2 + seg.length);
    return new File([out], 'with_exif.jpg', { type: 'image/jpeg' });
  }

  /** Lit la valeur du tag Orientation (0x0112) dans un bloc TIFF (little-endian). */
  function readTiffOrientation(tiff) {
    const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
    const le = tiff[0] === 0x49 && tiff[1] === 0x49;
    const ifd0 = dv.getUint32(4, le);
    const count = dv.getUint16(ifd0, le);
    for (let i = 0; i < count; i++) {
      const off = ifd0 + 2 + i * 12;
      if (dv.getUint16(off, le) === 0x0112) return dv.getUint16(off + 8, le);
    }
    return null;
  }

  /** Vérifie si un buffer JPEG contient un segment APP1 (FF E1) ou la chaîne ASCII "Exif". */
  function inspectJpegMetadata(bytes) {
    let hasApp1 = false;
    let i = 2;
    while (i + 3 < bytes.length && bytes[i] === 0xFF) {
      const marker = bytes[i + 1];
      if (marker === 0xDA || marker === 0xD9) break; // SOS / EOI
      if (marker === 0xE1) { hasApp1 = true; break; }
      const len = (bytes[i + 2] << 8) | bytes[i + 3];
      if (len < 2) break;
      i += 2 + len;
    }
    const ascii = new TextDecoder('latin1').decode(bytes);
    const hasExifText = ascii.includes('Exif') || ascii.includes('GPS_LAT');
    return { hasApp1, hasExifText };
  }

  async function readPixel(blob, x, y) {
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    return ctx.getImageData(x, y, 1, 1).data;
  }

  function baseOpts(extra) {
    return Object.assign({
      format: 'image/jpeg', quality: 85, targetKB: 0, bg: '#ffffff', anonymize: true,
      resizeMode: 'none', resizeW: 100, resizeH: 100, resizePct: 50, noUpscale: true,
      sigOn: false, sigMode: 'overlay', sigTextOn: true, sigText: '© Test',
      sigFont: 'Arial, sans-serif', sigBold: true, sigSize: 6, sigColor: '#ffffff',
      sigShadow: false, sigOutline: false, sigOutlineColor: '#000000',
      sigLogoOn: false, sigLogoSize: 15, sigPos: 'br', sigMargin: 2, sigOpacity: 80,
      sigTile: false, bandPos: 'bottom', bandSize: 10, bandColor: '#112233', bandAlign: 'center',
    }, extra);
  }

  /** Parseur minimal de ZIP (mode stocké) pour vérifier l'intégrité des archives produites. */
  async function parseZip(blob) {
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);
    // Cherche EOCD (0x06054b50) depuis la fin
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 1024); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    assert(eocd >= 0, 'Signature EOCD introuvable');
    const count = view.getUint16(eocd + 10, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    const dec = new TextDecoder('utf-8');
    const entries = [];
    let pos = cdOffset;
    for (let i = 0; i < count; i++) {
      assertEq(view.getUint32(pos, true), 0x02014b50, 'Signature Central Directory');
      const flags = view.getUint16(pos + 8, true);
      const crc = view.getUint32(pos + 16, true);
      const size = view.getUint32(pos + 24, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const lhOffset = view.getUint32(pos + 42, true);
      const name = dec.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
      pos += 46 + nameLen + extraLen + commentLen;

      assertEq(view.getUint32(lhOffset, true), 0x04034b50, 'Signature Local Header');
      const lhNameLen = view.getUint16(lhOffset + 26, true);
      const lhExtraLen = view.getUint16(lhOffset + 28, true);
      const dataStart = lhOffset + 30 + lhNameLen + lhExtraLen;
      const data = bytes.subarray(dataStart, dataStart + size);
      const actualCrc = ZipCRC.compute(data);
      assertEq(actualCrc, crc, 'CRC32 de ' + name);
      entries.push({ name, size, crc, flags, data });
    }
    return entries;
  }

  const tests = [
    {
      name: 'Redimensionnement : tous les modes + Ne jamais agrandir',
      async fn() {
        const eng = imageEngine(null);
        assertEq(JSON.stringify(eng.computeSize(400, 200, baseOpts({ resizeMode: 'none' }))), '{"w":400,"h":200}');
        assertEq(JSON.stringify(eng.computeSize(400, 200, baseOpts({ resizeMode: 'width', resizeW: 200 }))), '{"w":200,"h":100}');
        assertEq(JSON.stringify(eng.computeSize(400, 200, baseOpts({ resizeMode: 'height', resizeH: 50 }))), '{"w":100,"h":50}');
        assertEq(JSON.stringify(eng.computeSize(400, 200, baseOpts({ resizeMode: 'fit', resizeW: 100, resizeH: 100 }))), '{"w":100,"h":50}');
        assertEq(JSON.stringify(eng.computeSize(400, 200, baseOpts({ resizeMode: 'percent', resizePct: 25 }))), '{"w":100,"h":50}');
        // Ne jamais agrandir
        assertEq(JSON.stringify(eng.computeSize(200, 100, baseOpts({ resizeMode: 'width', resizeW: 800, noUpscale: true }))), '{"w":200,"h":100}');
        assertEq(JSON.stringify(eng.computeSize(200, 100, baseOpts({ resizeMode: 'width', resizeW: 800, noUpscale: false }))), '{"w":800,"h":400}');
      },
    },
    {
      name: 'Formats de sortie : signatures binaires JPEG, PNG, WebP',
      async fn() {
        const eng = imageEngine(null);
        const f = await makeTestImage(120, 80);

        const rJpg = await eng.processImage(f, baseOpts(), 'image/jpeg');
        const bJpg = new Uint8Array(await rJpg.blob.arrayBuffer());
        assert(bJpg[0] === 0xFF && bJpg[1] === 0xD8 && bJpg[2] === 0xFF, 'En-tête JPEG invalide');

        const rPng = await eng.processImage(f, baseOpts(), 'image/png');
        const bPng = new Uint8Array(await rPng.blob.arrayBuffer());
        assert(bPng[0] === 0x89 && bPng[1] === 0x50 && bPng[2] === 0x4E && bPng[3] === 0x47, 'En-tête PNG invalide');

        const rWebp = await eng.processImage(f, baseOpts(), 'image/webp');
        if (rWebp.blob.type === 'image/webp') {
          const bWebp = new Uint8Array(await rWebp.blob.arrayBuffer());
          const sig = new TextDecoder('latin1').decode(bWebp.subarray(0, 12));
          assert(sig.startsWith('RIFF') && sig.endsWith('WEBP'), 'En-tête WebP invalide : ' + sig);
        }
      },
    },
    {
      name: 'Anonymisation activée : suppression complète des métadonnées EXIF / GPS',
      async fn() {
        const eng = imageEngine(null);
        const cleanJpg = await makeTestImage(100, 80, 'solid', 'image/jpeg');
        const withExif = await injectFakeExif(cleanJpg, 6);

        // Vérifie que notre image de test contient bien l'EXIF avant traitement
        const beforeMeta = inspectJpegMetadata(new Uint8Array(await withExif.arrayBuffer()));
        assert(beforeMeta.hasApp1 && beforeMeta.hasExifText, 'Le fichier de test devrait contenir EXIF');

        const res = await eng.processImage(withExif, baseOpts({ anonymize: true }), 'image/jpeg');
        const afterBytes = new Uint8Array(await res.blob.arrayBuffer());
        assert(afterBytes[0] === 0xFF && afterBytes[1] === 0xD8, 'Sortie JPEG invalide');
        const afterMeta = inspectJpegMetadata(afterBytes);
        assert(!afterMeta.hasApp1, 'Segment APP1 encore présent après traitement');
        assert(!afterMeta.hasExifText, 'Données Exif/GPS encore présentes après traitement');
      },
    },
    {
      name: 'Anonymisation désactivée : conservation EXIF/GPS (JPEG, PNG, WebP) + Orientation remise à 1',
      async fn() {
        const eng = imageEngine(null);
        const cleanJpg = await makeTestImage(100, 80, 'solid', 'image/jpeg');
        const withExif = await injectFakeExif(cleanJpg, 6);

        // 1. JPEG → JPEG : EXIF + GPS conservés, Orientation 6 → 1, image décodable
        const rJpg = await eng.processImage(withExif, baseOpts({ anonymize: false }), 'image/jpeg');
        const bJpg = new Uint8Array(await rJpg.blob.arrayBuffer());
        const metaJpg = inspectJpegMetadata(bJpg);
        assert(metaJpg.hasApp1 && metaJpg.hasExifText, 'EXIF/GPS non conservé en JPEG');
        const idxExif = new TextDecoder('latin1').decode(bJpg).indexOf('Exif\0\0');
        assertEq(readTiffOrientation(bJpg.subarray(idxExif + 6)), 1, 'Orientation EXIF JPEG doit être 1');
        const bmpJpg = await createImageBitmap(rJpg.blob);
        bmpJpg.close();

        // 2. JPEG → PNG : chunk eXIf injecté avec GPS et Orientation = 1, PNG décodable
        const rPng = await eng.processImage(withExif, baseOpts({ anonymize: false }), 'image/png');
        const bPng = new Uint8Array(await rPng.blob.arrayBuffer());
        const pngAscii = new TextDecoder('latin1').decode(bPng);
        assert(pngAscii.includes('eXIf') && pngAscii.includes('GPS_LAT_48.8566'), 'Chunk eXIf/GPS absent en PNG');
        const ePos = pngAscii.indexOf('eXIf');
        assertEq(readTiffOrientation(bPng.subarray(ePos + 4)), 1, 'Orientation EXIF PNG doit être 1');
        const bmpPng = await createImageBitmap(rPng.blob);
        bmpPng.close();

        // 3. JPEG → WebP : conteneur VP8X + chunk EXIF avec GPS et Orientation = 1, WebP décodable
        const rWebp = await eng.processImage(withExif, baseOpts({ anonymize: false }), 'image/webp');
        if (rWebp.type === 'image/webp') {
          const bWebp = new Uint8Array(await rWebp.blob.arrayBuffer());
          const webpAscii = new TextDecoder('latin1').decode(bWebp);
          assert(webpAscii.includes('VP8X') && webpAscii.includes('EXIF') && webpAscii.includes('GPS_LAT_48.8566'), 'Chunk EXIF/GPS absent en WebP');
          const wPos = webpAscii.indexOf('EXIF');
          assertEq(readTiffOrientation(bWebp.subarray(wPos + 8)), 1, 'Orientation EXIF WebP doit être 1');
          const bmpWebp = await createImageBitmap(rWebp.blob);
          bmpWebp.close();
        }
      },
    },
    {
      name: 'PNG transparent → JPEG : application de la couleur de fond choisie',
      async fn() {
        const eng = imageEngine(null);
        const f = await makeTestImage(60, 60, 'transparent', 'image/png');
        const res = await eng.processImage(f, baseOpts({ bg: '#00ff00', quality: 95 }), 'image/jpeg');
        const px = await readPixel(res.blob, 5, 5); // zone qui était transparente
        assert(px[0] < 30 && px[1] > 220 && px[2] < 30, `Attendu vert (~0,255,0), obtenu (${px[0]},${px[1]},${px[2]})`);
      },
    },
    {
      name: 'Poids cible (targetKB) : réduction automatique sous le seuil',
      async fn() {
        const eng = imageEngine(null);
        const f = await makeTestImage(400, 400, 'noise', 'image/png');
        const full = await eng.processImage(f, baseOpts({ quality: 95, targetKB: 0 }), 'image/jpeg');
        assert(full.size > 40 * 1024, 'Image bruitée trop légère : ' + full.size);
        const limited = await eng.processImage(f, baseOpts({ quality: 95, targetKB: 25 }), 'image/jpeg');
        assert(limited.size <= 25 * 1024, `Poids ${limited.size} > 25 Ko`);
        assert(!limited.overTarget, 'overTarget ne devrait pas être vrai');
      },
    },
    {
      name: 'Signature : mode bandeau + mode superposé + logo',
      async fn() {
        const eng = imageEngine(null);
        const f = await makeTestImage(200, 100, 'solid', 'image/png');
        // Logo 20x20 rouge
        const lc = new OffscreenCanvas(20, 20);
        const lctx = lc.getContext('2d');
        lctx.fillStyle = '#ff0000';
        lctx.fillRect(0, 0, 20, 20);
        const logoBlob = await lc.convertToBlob({ type: 'image/png' });
        await eng.setLogo(logoBlob);

        // Mode bandeau en bas (20 % de 100 = 20 px → hauteur finale 120 px)
        const rBand = await eng.processImage(f, baseOpts({
          sigOn: true, sigMode: 'band', bandPos: 'bottom', bandSize: 20, bandColor: '#102030',
          sigTextOn: true, sigText: '© Test', sigLogoOn: true,
        }), 'image/png');
        assertEq(rBand.w, 200, 'Largeur bandeau');
        assertEq(rBand.h, 120, 'Hauteur bandeau');
        const bandPx = await readPixel(rBand.blob, 2, 118); // coin du bandeau
        assertEq(bandPx[0], 0x10, 'R bandeau');
        assertEq(bandPx[1], 0x20, 'G bandeau');
        assertEq(bandPx[2], 0x30, 'B bandeau');

        // Mode superposé avec logo en haut-gauche sans marge (opacité 100%)
        const rOver = await eng.processImage(f, baseOpts({
          sigOn: true, sigMode: 'overlay', sigPos: 'tl', sigMargin: 0, sigOpacity: 100,
          sigTextOn: false, sigLogoOn: true, sigLogoSize: 20,
        }), 'image/png');
        assertEq(rOver.w, 200);
        assertEq(rOver.h, 100);
        const logoPx = await readPixel(rOver.blob, 5, 5);
        assert(logoPx[0] > 230 && logoPx[1] < 20 && logoPx[2] < 20, `Logo rouge attendu, obtenu (${logoPx[0]},${logoPx[1]},${logoPx[2]})`);
      },
    },
    {
      name: 'Renommage : jetons FR/ES/EN, compteur, nettoyage et doublons',
      async fn() {
        const d = new Date(2026, 11, 4, 9, 5, 7);
        const s = { renameOn: true, renamePattern: 'Été {nom}_{n:3}_{date}_{l}x{h}', renameStart: 10, renameLower: true, renameSanitize: true };
        const n1 = Renamer.makeName(s, { base: 'Ma Photo', index: 0, w: 1920, h: 1080, type: 'image/jpeg', date: d });
        assertEq(n1, 'ete_ma_photo_010_2026-12-04_1920x1080.jpg');

        // Alias EN & ES
        const sEn = { renameOn: true, renamePattern: '{name}-{w}x{al}-{fecha}', renameStart: 1, renameLower: false, renameSanitize: false };
        assertEq(Renamer.makeName(sEn, { base: 'Pic', index: 0, w: 800, h: 600, type: 'image/webp', date: d }), 'Pic-800x600-2026-12-04.webp');

        // Caractères interdits Windows
        const sBad = { renameOn: true, renamePattern: 'a:b*c?d<e>f|g', renameStart: 1, renameLower: false, renameSanitize: false };
        assertEq(Renamer.makeName(sBad, { base: 'x', index: 0, w: 1, h: 1, type: 'image/png', date: d }), 'a_b_c_d_e_f_g.png');

        // Doublons (insensible à la casse)
        const used = new Set();
        assertEq(Renamer.uniquePath('sub/Photo.jpg', used), 'sub/Photo.jpg');
        assertEq(Renamer.uniquePath('sub/photo.jpg', used), 'sub/photo (1).jpg');
        assertEq(Renamer.uniquePath('sub/Photo.jpg', used), 'sub/Photo (2).jpg');
      },
    },
    {
      name: 'ZIP maison : noms UTF-8, CRC32 et relecture complète',
      async fn() {
        const z = new ZipWriter();
        const b1 = new Blob(['Bonjour le monde !'], { type: 'text/plain' });
        const b2 = new Blob([new Uint8Array([0, 1, 2, 3, 255, 128, 64])], { type: 'application/octet-stream' });
        await z.add('été/café_ñ.txt', b1);
        await z.add('dossier/données.bin', b2);
        const zipBlob = z.finish();

        const entries = await parseZip(zipBlob);
        assertEq(entries.length, 2, 'Nombre de fichiers dans le ZIP');
        assertEq(entries[0].name, 'été/café_ñ.txt');
        assertEq(entries[0].flags & 0x0800, 0x0800, 'Drapeau UTF-8');
        assertEq(new TextDecoder().decode(entries[0].data), 'Bonjour le monde !');
        assertEq(entries[1].name, 'dossier/données.bin');
        assertEq(entries[1].size, 7);
      },
    },
    {
      name: 'Pool de Web Workers multi-cœur (via Blob URL, compatible file://)',
      async fn() {
        const pool = await new WorkerPool(4).init();
        try {
          assert(!pool.usingFallback, 'Les Web Workers ne se sont pas lancés (repli mono-thread actif)');
          const f = await makeTestImage(160, 120);
          const jobs = Array.from({ length: 8 }, (_, i) => ({
            id: i + 1, file: f, opts: baseOpts({ resizeMode: 'width', resizeW: 80 }), outType: 'image/jpeg',
          }));
          const out = [];
          await pool.run(jobs, async (_job, res) => { out.push(res); });
          assertEq(out.length, 8, 'Nombre de résultats');
          assert(out.every((r) => r.ok && r.w === 80 && r.h === 60 && r.crc !== undefined), 'Tous les résultats doivent réussir avec 80x60 et CRC');
        } finally {
          pool.destroy();
        }
      },
    },
    {
      name: 'Agrandissement IA (WebSR) : calcul des tailles et détection shouldUpscale',
      async fn() {
        const eng = imageEngine(null);
        assertEq(AiUpscaler.shouldUpscale(200, 100, baseOpts({ aiUpscale: false, resizeMode: 'none' })), false);
        assertEq(AiUpscaler.shouldUpscale(200, 100, baseOpts({ aiUpscale: true, resizeMode: 'none' })), true);
        assertEq(AiUpscaler.shouldUpscale(200, 100, baseOpts({ aiUpscale: true, resizeMode: 'width', resizeW: 300 })), true);
        assertEq(AiUpscaler.shouldUpscale(200, 100, baseOpts({ aiUpscale: true, resizeMode: 'width', resizeW: 100 })), false);
        assertEq(AiUpscaler.shouldUpscale(200, 100, baseOpts({ aiUpscale: true, resizeMode: 'fit', resizeW: 1920, resizeH: 1080 })), true);
        assertEq(AiUpscaler.shouldUpscale(4000, 3000, baseOpts({ aiUpscale: true, resizeMode: 'fit', resizeW: 1920, resizeH: 1080 })), false);
        assertEq(AiUpscaler.shouldUpscale(200, 100, baseOpts({ aiUpscale: true, resizeMode: 'percent', resizePct: 50 })), false);
        assertEq(AiUpscaler.shouldUpscale(200, 100, baseOpts({ aiUpscale: true, resizeMode: 'percent', resizePct: 200 })), true);

        // computeSize avec aiUpscale
        assertEq(JSON.stringify(eng.computeSize(200, 100, baseOpts({ aiUpscale: true, resizeMode: 'none' }))), '{"w":400,"h":200}');
        assertEq(JSON.stringify(eng.computeSize(200, 100, baseOpts({ aiUpscale: true, resizeMode: 'width', resizeW: 300, noUpscale: true }))), '{"w":300,"h":150}');
        assertEq(JSON.stringify(eng.computeSize(200, 100, baseOpts({ aiUpscale: true, resizeMode: 'width', resizeW: 800, noUpscale: true }))), '{"w":400,"h":200}');
        assertEq(JSON.stringify(eng.computeSize(200, 100, baseOpts({ aiUpscale: true, resizeMode: 'width', resizeW: 800, noUpscale: false }))), '{"w":800,"h":400}');
      },
    },
    {
      name: 'Agrandissement IA (WebSR) : rendu ×2 réel, orientation, transparence et EXIF',
      async fn() {
        const cap = await AiUpscaler.detect();
        assert(cap.available, 'Aucun backend GPU (WebGPU / WebGL2) disponible pour WebSR');

        // 1. Image bicolore 64x48 (haut rouge, bas bleu) → vérifie ×2 et l'absence d'inversion Y
        const c = new OffscreenCanvas(64, 48);
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#e03030';
        ctx.fillRect(0, 0, 64, 24);
        ctx.fillStyle = '#3050e0';
        ctx.fillRect(0, 24, 64, 24);
        const biBlob = await c.convertToBlob({ type: 'image/png' });
        const biFile = new File([biBlob], 'bicolor.png', { type: 'image/png' });

        const opts = baseOpts({ aiUpscale: true, resizeMode: 'none', quality: 95 });
        const pre = await AiUpscaler.prepareFile(biFile, opts, 'image/png');
        assert(pre && pre.aiUsed && pre.bitmap, 'WebSR devrait avoir agrandi l\'image');

        const pool = await new WorkerPool(1).init();
        try {
          const res = await pool.runOne({ id: 901, file: biFile, opts, outType: 'image/png', preDecoded: pre });
          assert(res && res.ok, 'Échec pipeline worker après WebSR : ' + (res && res.error));
          assertEq(res.srcW, 64, 'srcW');
          assertEq(res.srcH, 48, 'srcH');
          assertEq(res.w, 128, 'Largeur ×2');
          assertEq(res.h, 96, 'Hauteur ×2');
          assertEq(res.aiUsed, true, 'aiUsed');

          const topPx = await readPixel(res.blob, 64, 16);
          assert(topPx[0] > 160 && topPx[2] < 90, `Haut rouge attendu, obtenu (${topPx[0]},${topPx[1]},${topPx[2]})`);
          const botPx = await readPixel(res.blob, 64, 80);
          assert(botPx[2] > 160 && botPx[0] < 90, `Bas bleu attendu, obtenu (${botPx[0]},${botPx[1]},${botPx[2]})`);
        } finally {
          pool.destroy();
        }

        // 2. Transparence PNG préservée
        const eng = imageEngine(null);
        const tc = new OffscreenCanvas(64, 64);
        const tctx = tc.getContext('2d');
        tctx.clearRect(0, 0, 64, 64);
        tctx.fillStyle = '#20d040';
        tctx.fillRect(32, 32, 32, 32);
        const tFile = new File([await tc.convertToBlob({ type: 'image/png' })], 'alpha.png', { type: 'image/png' });
        const preAlpha = await AiUpscaler.prepareFile(tFile, opts, 'image/png');
        const rAlpha = await eng.processImage(tFile, opts, 'image/png', preAlpha);
        assertEq(rAlpha.w, 128, 'Largeur alpha ×2');
        assertEq(rAlpha.h, 128, 'Hauteur alpha ×2');
        const trPx = await readPixel(rAlpha.blob, 10, 10);
        assertEq(trPx[3], 0, 'Zone transparente doit rester alpha=0');
        const opPx = await readPixel(rAlpha.blob, 110, 110);
        assert(opPx[1] > 160 && opPx[3] > 240, `Zone opaque verte attendue, obtenu (${opPx[0]},${opPx[1]},${opPx[2]},${opPx[3]})`);

        // 3. Conservation EXIF avec anonymize=false + AI ×2 (Orientation=6 pivote 64×48 → 48×64 → ×2 = 96×128)
        const cleanJpg = await makeTestImage(64, 48, 'solid', 'image/jpeg');
        const withExif = await injectFakeExif(cleanJpg, 6);
        const exifOpts = baseOpts({ aiUpscale: true, resizeMode: 'none', anonymize: false });
        const preExif = await AiUpscaler.prepareFile(withExif, exifOpts, 'image/jpeg');
        const rExif = await eng.processImage(withExif, exifOpts, 'image/jpeg', preExif);
        assertEq(rExif.w, 96, 'Largeur EXIF ×2 (pivoté Orientation=6)');
        assertEq(rExif.h, 128, 'Hauteur EXIF ×2 (pivoté Orientation=6)');
        const bExif = new Uint8Array(await rExif.blob.arrayBuffer());
        const meta = inspectJpegMetadata(bExif);
        assert(meta.hasApp1 && meta.hasExifText, 'EXIF/GPS non conservé après WebSR');
        const idxExif = new TextDecoder('latin1').decode(bExif).indexOf('Exif\0\0');
        assertEq(readTiffOrientation(bExif.subarray(idxExif + 6)), 1, 'Orientation EXIF remise à 1 après WebSR');
      },
    },
    {
      name: 'Agrandissement IA (WebSR) : repli WebGL2 (@websr/webgl) ×2 et orientation',
      async fn() {
        await AiUpscaler.destroy();
        let engGl = null;
        try {
          engGl = await AiUpscaler.ensureReady('webgl');
        } catch (e) {
          // Si WebGL2 float n'est pas disponible sur cet appareil, on passe si WebGPU l'était
          const cap = await AiUpscaler.detect();
          assert(cap.available, 'Ni WebGPU ni WebGL2 disponible');
          return;
        }
        assertEq(engGl.backend, 'webgl', 'Backend WebGL2 attendu');

        const c = new OffscreenCanvas(48, 36);
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#e03030';
        ctx.fillRect(0, 0, 48, 18);
        ctx.fillStyle = '#3050e0';
        ctx.fillRect(0, 18, 48, 18);
        const f = new File([await c.convertToBlob({ type: 'image/png' })], 'gl.png', { type: 'image/png' });

        const opts = baseOpts({ aiUpscale: true, resizeMode: 'none' });
        const pre = await AiUpscaler.prepareFile(f, opts, 'image/png');
        assert(pre && pre.aiUsed && pre.aiBackend === 'webgl', 'Rendu WebGL2 attendu');
        const eng = imageEngine(null);
        const res = await eng.processImage(f, opts, 'image/png', pre);
        assertEq(res.w, 96, 'Largeur WebGL2 ×2');
        assertEq(res.h, 72, 'Hauteur WebGL2 ×2');

        const topPx = await readPixel(res.blob, 48, 12);
        assert(topPx[0] > 160 && topPx[2] < 90, `WebGL2 haut rouge attendu, obtenu (${topPx[0]},${topPx[1]},${topPx[2]})`);
        const botPx = await readPixel(res.blob, 48, 60);
        assert(botPx[2] > 160 && botPx[0] < 90, `WebGL2 bas bleu attendu, obtenu (${botPx[0]},${botPx[1]},${botPx[2]})`);
        await AiUpscaler.destroy();
      },
    },
    {
      name: 'Traductions i18n : toutes les clés présentes en FR, ES et EN',
      async fn() {
        const frKeys = Object.keys(I18N.fr).sort();
        for (const lang of ['es', 'en']) {
          const keys = Object.keys(I18N[lang]).sort();
          const missing = frKeys.filter((k) => !keys.includes(k));
          const extra = keys.filter((k) => !frKeys.includes(k));
          assertEq(missing.length, 0, `Clés manquantes en ${lang} : ${missing.join(', ')}`);
          assertEq(extra.length, 0, `Clés en trop en ${lang} : ${extra.join(', ')}`);
          const empty = keys.filter((k) => !I18N[lang][k]);
          assertEq(empty.length, 0, `Valeurs vides en ${lang} : ${empty.join(', ')}`);
        }
      },
    },
  ];

  async function runAll() {
    resultsEl.textContent = '';
    summaryEl.className = '';
    summaryEl.textContent = 'Exécution en cours…';
    let passed = 0;
    let failed = 0;
    const t0 = performance.now();

    for (const tc of tests) {
      const row = document.createElement('div');
      row.className = 'test';
      const left = document.createElement('div');
      left.textContent = tc.name;
      const right = document.createElement('div');
      right.className = 'status';
      row.append(left, right);
      resultsEl.appendChild(row);

      const s0 = performance.now();
      try {
        await tc.fn();
        passed++;
        right.classList.add('pass');
        right.textContent = `OK (${Math.round(performance.now() - s0)} ms)`;
      } catch (err) {
        failed++;
        right.classList.add('fail');
        right.textContent = 'ÉCHEC';
        const d = document.createElement('div');
        d.className = 'detail';
        d.textContent = (err && err.message) || String(err);
        left.appendChild(d);
      }
    }

    const ms = Math.round(performance.now() - t0);
    summaryEl.className = failed ? 'fail' : 'pass';
    summaryEl.textContent = failed
      ? `${passed}/${tests.length} réussis, ${failed} échec(s) (${ms} ms)`
      : `Tous les tests ont réussi : ${passed}/${tests.length} (${ms} ms)`;
    document.title = (failed ? 'FAIL' : 'PASS') + ' — Tests';
    window.__TEST_RESULTS__ = { total: tests.length, passed, failed, ms };
  }

  document.getElementById('rerunBtn').addEventListener('click', runAll);
  runAll();
})();
