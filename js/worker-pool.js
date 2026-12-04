/* ============================================================
   worker-pool.js — Pool de Web Workers (un par cœur CPU).
   Chaque worker traite une image complète à la fois ; dès qu'il est
   libre, il prend la suivante dans la file (équilibrage naturel).
   ============================================================ */
'use strict';

class WorkerPool {
  /** @param {number} size nombre de workers */
  constructor(size) {
    this.size = Math.max(1, size | 0);
    this.workers = [];
    this.pending = [];
    this.logoBlob = null;
    this.cancelled = false;
    this.fallback = null; // moteur sur le thread principal si les workers sont indisponibles
    const src = '"use strict";\n(' + imageEngine.toString() + ')(self);';
    this.url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  }

  /** Crée les workers et vérifie qu'ils répondent (sinon repli mono-thread). */
  async init() {
    try {
      const w = this._spawn();
      await this._ping(w);
      this.workers.push(w);
      for (let i = 1; i < this.size; i++) this.workers.push(this._spawn());
    } catch (e) {
      this.workers.forEach((w) => w.terminate());
      this.workers = [];
      this.fallback = imageEngine(null);
      if (this.logoBlob) this.fallback.setLogo(this.logoBlob);
    }
    this.pending = new Array(this.workers.length).fill(null);
    return this;
  }

  get usingFallback() { return !!this.fallback; }

  _spawn() {
    const w = new Worker(this.url);
    w.postMessage({ type: 'logo', blob: this.logoBlob });
    return w;
  }

  _ping(w) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('worker timeout')), 4000);
      w.onmessage = (e) => {
        if (e.data && e.data.type === 'pong') { clearTimeout(timer); resolve(); }
      };
      w.onerror = (e) => { clearTimeout(timer); e.preventDefault && e.preventDefault(); reject(new Error('worker error')); };
      w.postMessage({ type: 'ping' });
    });
  }

  /** Envoie le logo (Blob PNG) à chaque worker ; null pour le retirer. */
  setLogo(blob) {
    this.logoBlob = blob || null;
    this.workers.forEach((w) => w.postMessage({ type: 'logo', blob: this.logoBlob }));
    if (this.fallback) this.fallback.setLogo(this.logoBlob);
  }

  _exec(i, job) {
    return new Promise((resolve) => {
      const w = this.workers[i];
      this.pending[i] = resolve;
      w.onmessage = (e) => {
        if (e.data && e.data.id === job.id) { this.pending[i] = null; resolve(e.data); }
      };
      w.onerror = (e) => {
        if (e.preventDefault) e.preventDefault();
        this.pending[i] = null;
        resolve({ id: job.id, ok: false, error: e.message || 'Worker error' });
      };
      const msg = { type: 'job', id: job.id, file: job.file, opts: job.opts, outType: job.outType };
      if (job.preDecoded) {
        msg.preDecoded = job.preDecoded;
        const xfer = job.preDecoded.bitmap ? [job.preDecoded.bitmap] : [];
        w.postMessage(msg, xfer);
      } else {
        w.postMessage(msg);
      }
    });
  }

  /**
   * Traite toutes les tâches. onResult(job, result) est attendu (await) avant
   * que le worker ne reprenne une tâche : contre-pression si l'écriture est lente.
   * prepareJob(job) optionnel (ex. pré-traitement GPU WebSR sérialisé).
   */
  async run(jobs, onResult, prepareJob, maxConcurrency) {
    this.cancelled = false;
    let next = 0;

    if (this.fallback) {
      while (!this.cancelled && next < jobs.length) {
        const job = jobs[next++];
        let res;
        let preDecoded = job.preDecoded || null;
        try {
          if (prepareJob && !preDecoded) {
            preDecoded = await prepareJob(job);
            if (this.cancelled) {
              if (preDecoded && preDecoded.bitmap && preDecoded.bitmap.close) preDecoded.bitmap.close();
              return;
            }
          }
          res = Object.assign({ id: job.id, ok: true }, await this.fallback.processImage(job.file, job.opts, job.outType, preDecoded));
        } catch (e) {
          if (preDecoded && preDecoded.bitmap && preDecoded.bitmap.close) preDecoded.bitmap.close();
          res = { id: job.id, ok: false, error: (e && e.message) || String(e) };
        }
        if (this.cancelled) return;
        await onResult(job, res);
      }
      return;
    }

    const active = maxConcurrency > 0 ? Math.min(this.workers.length, maxConcurrency) : this.workers.length;
    const loop = async (i) => {
      while (!this.cancelled && next < jobs.length) {
        const job = jobs[next++];
        let runJob = job;
        if (prepareJob && !job.preDecoded) {
          try {
            const preDecoded = await prepareJob(job);
            if (this.cancelled) {
              if (preDecoded && preDecoded.bitmap && preDecoded.bitmap.close) preDecoded.bitmap.close();
              return;
            }
            if (preDecoded) runJob = Object.assign({}, job, { preDecoded });
          } catch (e) {
            if (this.cancelled) return;
            await onResult(job, { id: job.id, ok: false, error: (e && e.message) || String(e) });
            continue;
          }
        }
        const res = await this._exec(i, runJob);
        if (this.cancelled || res.cancelled) return;
        await onResult(job, res);
      }
    };
    const lanes = [];
    for (let i = 0; i < active; i++) lanes.push(loop(i));
    await Promise.all(lanes);
  }

  /** Une seule tâche (utilisé pour l'aperçu). */
  async runOne(job) {
    let out = null;
    await this.run([job], async (_j, r) => { out = r; });
    return out;
  }

  /** Annule : arrête net les workers en cours et en recrée de nouveaux. */
  cancel() {
    this.cancelled = true;
    if (this.fallback) return;
    this.workers.forEach((w, i) => {
      w.terminate();
      const p = this.pending[i];
      if (p) p({ ok: false, cancelled: true });
    });
    this.workers = this.workers.map(() => this._spawn());
    this.pending = new Array(this.workers.length).fill(null);
  }

  destroy() {
    this.cancelled = true;
    this.workers.forEach((w) => w.terminate());
    this.workers = [];
    URL.revokeObjectURL(this.url);
  }
}
