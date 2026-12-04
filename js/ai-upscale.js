/* ============================================================
   ai-upscale.js — Agrandissement IA progressif et 100 % local (WebSR).

   - Utilise WebGPU (@websr/websr) lorsque disponible (localhost / HTTPS).
   - Repli automatique sur WebGL2 (@websr/webgl) en double-clic (file://)
     ou sur navigateur sans WebGPU.
   - Chargement paresseux (lazy-load) via <script src="lib/..."> uniquement
     à la première activation : zéro coût au démarrage, 100 % compatible
     file:// et CSP connect-src 'none'.
   - File GPU séquentielle (1 seul contexte GPU) pour éviter la saturation VRAM.
   - Préserve la transparence (canal alpha) pour PNG / WebP.
   ============================================================ */
'use strict';

const AiUpscaler = (() => {
  const MAX_DIM = 32767;
  const MAX_AREA = 268000000;

  // Résout automatiquement le chemin vers lib/ (depuis index.html ou tests/test.html)
  const scriptSrc = (typeof document !== 'undefined' && document.currentScript && document.currentScript.getAttribute('src')) || '';
  const LIB_BASE = scriptSrc.includes('js/ai-upscale.js')
    ? scriptSrc.replace(/js\/ai-upscale\.js.*$/, 'lib/')
    : 'lib/';

  const loadedScripts = new Map();
  let capabilityPromise = null;
  let enginePromise = null;
  let engine = null; // { backend: 'webgpu'|'webgl', network, scale: 2, websr, canvas, gpu, gl, maxDim }
  let gpuQueue = Promise.resolve();

  /** Charge un script local une seule fois (compatible file:// et CSP script-src 'self' file:). */
  function loadScript(relPath) {
    if (loadedScripts.has(relPath)) return loadedScripts.get(relPath);
    const p = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = LIB_BASE + relPath;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        loadedScripts.delete(relPath);
        reject(new Error('LOAD_FAILED: ' + relPath));
      };
      document.head.appendChild(s);
    });
    loadedScripts.set(relPath, p);
    return p;
  }

  /** Décode une chaîne base64 en ArrayBuffer (pour les poids embarqués en JS local). */
  function base64ToArrayBuffer(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  /** Charge les poids binaires d'un modèle ('websr/cnn-m' ou 'websr/cnn-s'). */
  async function loadWeightsBuffer(networkName) {
    const file = networkName === 'websr/cnn-s' ? 'weights-cnn-s.js' : 'weights-cnn-m.js';
    await loadScript(file);
    const map = globalThis.__WEBSR_WEIGHTS__;
    const b64 = map && map[networkName];
    if (!b64) throw new Error('WEIGHTS_MISSING: ' + networkName);
    return base64ToArrayBuffer(b64);
  }

  /** Sondage rapide de WebGL2 + EXT_color_buffer_float sans charger de bibliothèque. */
  function probeWebGL2() {
    try {
      const c = typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(1, 1)
        : document.createElement('canvas');
      const gl = c.getContext('webgl2');
      if (!gl) return { ok: false };
      const hasFloat = !!gl.getExtension('EXT_color_buffer_float');
      const maxUniforms = hasFloat ? gl.getParameter(gl.MAX_FRAGMENT_UNIFORM_VECTORS) : 0;
      const maxTex = hasFloat ? gl.getParameter(gl.MAX_TEXTURE_SIZE) : 0;
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
      if (!hasFloat || maxUniforms < 146) return { ok: false };
      return {
        ok: true,
        network: maxUniforms >= 290 ? 'websr/cnn-m' : 'websr/cnn-s',
        maxTex: maxTex || 4096,
      };
    } catch (e) {
      return { ok: false };
    }
  }

  /**
   * Détecte les capacités GPU du navigateur sans rien charger de lourd.
   * Retourne { available, backend: 'webgpu'|'webgl'|'none', network, isFile }.
   */
  async function detect() {
    if (capabilityPromise) return capabilityPromise;
    capabilityPromise = (async () => {
      const isFile = typeof location !== 'undefined' && location.protocol === 'file:';
      // 1. WebGPU (disponible en contexte sécurisé : localhost / HTTPS)
      if (typeof navigator !== 'undefined' && navigator.gpu) {
        try {
          const adapter = await navigator.gpu.requestAdapter();
          if (adapter) {
            return {
              available: true,
              backend: 'webgpu',
              network: 'websr/cnn-m',
              isFile,
            };
          }
        } catch (e) { /* repli WebGL2 */ }
      }
      // 2. Repli WebGL2 (fonctionne aussi en double-clic file://)
      const glInfo = probeWebGL2();
      if (glInfo.ok) {
        return {
          available: true,
          backend: 'webgl',
          network: glInfo.network,
          isFile,
        };
      }
      return { available: false, backend: 'none', network: null, isFile };
    })();
    return capabilityPromise;
  }

  /** Détermine si l'agrandissement IA doit être appliqué à une image (srcW × srcH). */
  function shouldUpscale(srcW, srcH, s) {
    if (!s || !s.aiUpscale) return false;
    if (!s.resizeMode || s.resizeMode === 'none') return true;
    const W = Number(s.resizeW) || 0;
    const H = Number(s.resizeH) || 0;
    switch (s.resizeMode) {
      case 'width': return W > srcW;
      case 'height': return H > srcH;
      case 'fit': {
        const a = W > 0 ? W / srcW : Infinity;
        const b = H > 0 ? H / srcH : Infinity;
        const scale = Math.min(a, b);
        return isFinite(scale) && scale > 1;
      }
      case 'percent': return (Number(s.resizePct) || 0) > 100;
      default: return false;
    }
  }

  /** Initialise l'instance WebSR (WebGPU) ou WebSRWebGL (WebGL2) une seule fois. */
  async function initWebGPU(canvas) {
    await loadScript('websr.js');
    if (typeof globalThis.WebSR !== 'function') throw new Error('WebSR non chargé');
    const gpu = await globalThis.WebSR.initWebGPU();
    if (!gpu) return null;
    const network = 'websr/cnn-m';
    const buf = await loadWeightsBuffer(network);
    const weights = globalThis.WebSR.parseBinaryWeights(buf);
    const websr = new globalThis.WebSR({
      network_name: network,
      weights,
      gpu,
      canvas,
    });
    const maxTex = (gpu.limits && gpu.limits.maxTextureDimension2D) || 8192;
    return { backend: 'webgpu', network, scale: 2, websr, canvas, gpu, gl: null, maxDim: Math.min(MAX_DIM, maxTex) };
  }

  async function initWebGL(canvas) {
    await loadScript('websr-webgl.js');
    if (typeof globalThis.WebSRWebGL !== 'function') throw new Error('WebSRWebGL non chargé');
    const gl = globalThis.WebSRWebGL.initWebGL(canvas);
    if (!gl) return null;
    const network = globalThis.WebSRWebGL.supportsNetwork('websr/cnn-m', gl)
      ? 'websr/cnn-m'
      : 'websr/cnn-s';
    const buf = await loadWeightsBuffer(network);
    const weights = globalThis.WebSRWebGL.parseBinaryWeights(buf);
    const websr = new globalThis.WebSRWebGL({
      network_name: network,
      weights,
      gl,
      canvas,
    });
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    return { backend: 'webgl', network, scale: 2, websr, canvas, gpu: null, gl, maxDim: Math.min(MAX_DIM, maxTex) };
  }

  function makeGpuCanvas() {
    return typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(2, 2)
      : document.createElement('canvas');
  }

  async function ensureReady(forceBackend) {
    if (engine && (!forceBackend || engine.backend === forceBackend)) return engine;
    if (enginePromise && !forceBackend) return enginePromise;

    const p = (async () => {
      const cap = await detect();
      if (!cap.available) throw new Error('AI_UNAVAILABLE');

      const wantWebGPU = forceBackend ? forceBackend === 'webgpu' : cap.backend === 'webgpu';
      if (wantWebGPU) {
        try {
          const eng = await initWebGPU(makeGpuCanvas());
          if (eng) { engine = eng; return eng; }
        } catch (e) {
          if (forceBackend === 'webgpu') throw e;
          // Repli silencieux sur WebGL2 si l'initialisation WebGPU échoue
        }
      }

      const eng = await initWebGL(makeGpuCanvas());
      if (!eng) throw new Error('AI_UNAVAILABLE');
      engine = eng;
      return eng;
    })();

    if (!forceBackend) {
      enginePromise = p.catch((err) => { enginePromise = null; throw err; });
      return enginePromise;
    }
    return p;
  }

  /** Vérifie rapidement si un canvas 2D contient au moins un pixel non opaque. */
  function hasTransparency(ctx, w, h) {
    const data = ctx.getImageData(0, 0, w, h).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 255) return true;
    }
    return false;
  }

  /** Sérialise les exécutions GPU (1 image à la fois pour éviter la saturation VRAM). */
  function enqueue(fn) {
    const next = gpuQueue.then(fn, fn);
    gpuQueue = next.catch(() => {});
    return next;
  }

  /**
   * Agrandit un ImageBitmap en ×2 via WebSR et retourne un OffscreenCanvas 2D
   * (contenant le résultat RGB + alpha préservé si nécessaire).
   */
  async function upscaleBitmapToCanvas(bmp, opts, outType, onTileProgress) {
    return enqueue(async () => {
      const eng = await ensureReady();
      const srcW = bmp.width;
      const srcH = bmp.height;
      const outW = srcW * eng.scale;
      const outH = srcH * eng.scale;
      if (outW > eng.maxDim || outH > eng.maxDim || outW * outH > MAX_AREA) {
        throw new Error('TOO_LARGE');
      }

      let sourceForGpu = bmp;
      let tempBmp = null;
      let alphaSrcCanvas = null;

      if (outType === 'image/jpeg') {
        // Pour JPEG, on aplatit sur la couleur de fond AVANT WebSR pour éviter tout liseré sombre.
        const flat = new OffscreenCanvas(srcW, srcH);
        const fctx = flat.getContext('2d');
        fctx.fillStyle = (opts && opts.bg) || '#ffffff';
        fctx.fillRect(0, 0, srcW, srcH);
        fctx.drawImage(bmp, 0, 0);
        tempBmp = await createImageBitmap(flat);
        flat.width = 0; flat.height = 0;
        sourceForGpu = tempBmp;
      } else {
        // PNG / WebP : détecte la transparence pour réappliquer le canal alpha après WebSR.
        const probe = new OffscreenCanvas(srcW, srcH);
        const pctx = probe.getContext('2d', { willReadFrequently: true });
        pctx.drawImage(bmp, 0, 0);
        if (hasTransparency(pctx, srcW, srcH)) {
          alphaSrcCanvas = probe;
        } else {
          probe.width = 0; probe.height = 0;
        }
      }

      try {
        await eng.websr.render(sourceForGpu, onTileProgress);
        if (eng.backend === 'webgpu' && eng.gpu && eng.gpu.queue && eng.gpu.queue.onSubmittedWorkDone) {
          await eng.gpu.queue.onSubmittedWorkDone();
        }

        // Capture immédiate dans un OffscreenCanvas 2D indépendant du contexte GPU
        const outCanvas = new OffscreenCanvas(outW, outH);
        const octx = outCanvas.getContext('2d');
        octx.imageSmoothingEnabled = true;
        octx.imageSmoothingQuality = 'high';
        octx.drawImage(eng.canvas, 0, 0, outW, outH);

        if (alphaSrcCanvas) {
          // Réapplique le masque alpha agrandi proprement (destination-in)
          octx.save();
          octx.globalCompositeOperation = 'destination-in';
          octx.drawImage(alphaSrcCanvas, 0, 0, outW, outH);
          octx.restore();
        }

        return {
          canvas: outCanvas,
          srcW,
          srcH,
          outW,
          outH,
          backend: eng.backend,
          network: eng.network,
          scale: eng.scale,
        };
      } finally {
        if (tempBmp && tempBmp.close) tempBmp.close();
        if (alphaSrcCanvas) { alphaSrcCanvas.width = 0; alphaSrcCanvas.height = 0; }
      }
    });
  }

  /**
   * Prépare une image (File) pour worker-code.js :
   * décode, vérifie shouldUpscale(), applique WebSR ×2 si pertinent,
   * et retourne un objet prêt à être passé en preDecoded (bitmap transférable) ou null si inutile.
   */
  async function prepareFile(file, opts, outType, onTileProgress) {
    if (!opts || !opts.aiUpscale) return null;
    let bmp;
    try {
      bmp = await createImageBitmap(file);
    } catch (e) {
      throw new Error('DECODE_FAILED');
    }
    const srcW = bmp.width;
    const srcH = bmp.height;
    if (!shouldUpscale(srcW, srcH, opts)) {
      bmp.close();
      return null;
    }
    try {
      const res = await upscaleBitmapToCanvas(bmp, opts, outType, onTileProgress);
      const outBmp = await createImageBitmap(res.canvas);
      res.canvas.width = 0; res.canvas.height = 0;
      return {
        bitmap: outBmp,
        srcW,
        srcH,
        aiUsed: true,
        aiBackend: res.backend,
        aiNetwork: res.network,
      };
    } finally {
      bmp.close();
    }
  }

  /** Libère les ressources GPU (utile pour les tests ou un changement forcé). */
  async function destroy() {
    if (engine && engine.websr && engine.websr.destroy) {
      try { await engine.websr.destroy(); } catch (e) { /* ignore */ }
    }
    if (engine && engine.gl) {
      const lose = engine.gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    }
    engine = null;
    enginePromise = null;
  }

  return {
    detect,
    shouldUpscale,
    ensureReady,
    upscaleBitmapToCanvas,
    prepareFile,
    destroy,
    get currentBackend() { return engine ? engine.backend : null; },
    get currentNetwork() { return engine ? engine.network : null; },
  };
})();
