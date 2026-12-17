'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { i18n } = require('./i18n');

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

/**
 * Constant-time string equality check for bearer tokens.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Read and parse JSON request body with size limit.
 *
 * @param {http.IncomingMessage} req
 * @returns {Promise<Record<string, any>>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Payload too large'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(new Error('Invalid JSON body'));
      }
    });

    req.on('error', reject);
  });
}

class HttpServer {
  /**
   * @param {{
   *   appManager: import('./app-manager').AppManager,
   *   getConfig: () => { enabled: boolean, port: number, token: string, defaultLang?: string },
   *   logger?: { log: Function, error: Function }
   * }} options
   */
  constructor(options) {
    this.appManager = options.appManager;
    this.getConfig = options.getConfig;
    this.logger = options.logger || console;
    this.server = null;
    this.listeningPort = null;
    this.sseClients = new Set();
    this.webuiHtml = fs.readFileSync(path.join(__dirname, 'webui.html'), 'utf8');

    this._onLog = (entry) => this.broadcastSse('log', entry);
    this._onLogsCleared = () => this.broadcastSse('clear', {});
    this._onStateChanged = (snap) => this.broadcastSse('state', {
      busy: snap.busy,
      installingAppId: snap.installingAppId,
      stats: snap.stats,
      backend: snap.backend,
    });
  }

  /**
   * Start (or restart if port changed) the built-in HTTP server.
   */
  async start() {
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      await this.stop();
      return;
    }

    const port = cfg.port !== undefined && cfg.port !== null ? Number(cfg.port) : 8088;
    if (this.server && this.listeningPort === port) {
      return;
    }

    await this.stop();

    this.appManager.on('log', this._onLog);
    this.appManager.on('logs_cleared', this._onLogsCleared);
    this.appManager.on('state_changed', this._onStateChanged);

    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        this.logger.error('[HttpServer] Unhandled error:', err);
        if (!res.headersSent) {
          this.sendJson(res, 500, { error: err.message || 'Internal Server Error' });
        }
      });
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '0.0.0.0', () => {
        this.server.removeListener('error', reject);
        this.listeningPort = this.server.address().port;
        resolve();
      });
    });

    this.logger.log(`[HttpServer] Web UI listening on port ${this.listeningPort}`);
  }

  async stop() {
    this.appManager.removeListener('log', this._onLog);
    this.appManager.removeListener('logs_cleared', this._onLogsCleared);
    this.appManager.removeListener('state_changed', this._onStateChanged);

    for (const client of this.sseClients) {
      try {
        client.end();
      } catch (_) {
        // ignore
      }
    }
    this.sseClients.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.listeningPort = null;
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  }

  /**
   * Broadcast an SSE event to all connected clients.
   */
  broadcastSse(eventName, payload) {
    if (this.sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(frame);
      } catch (_) {
        this.sseClients.delete(res);
      }
    }
  }

  sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  /**
   * Check bearer token / password when `http_token` is configured.
   */
  isAuthorized(req, parsedUrl) {
    const cfg = this.getConfig();
    const expected = (cfg.token || '').trim();
    if (!expected) return true;

    const authHeader = req.headers.authorization || '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      const candidate = authHeader.slice(7).trim();
      if (safeEqual(candidate, expected)) return true;
    }

    const headerToken = req.headers['x-auth-token'];
    if (typeof headerToken === 'string' && safeEqual(headerToken.trim(), expected)) {
      return true;
    }

    const queryToken = parsedUrl.searchParams.get('token');
    if (queryToken && safeEqual(queryToken.trim(), expected)) {
      return true;
    }

    return false;
  }

  async handleRequest(req, res) {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // Serve single-file Web UI at root (public shell; API calls remain token-protected)
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(this.webuiHtml);
      return;
    }

    // Serve i18n translations (always accessible so login screen is localized too!)
    const i18nMatch = pathname.match(/^\/api\/i18n\/([A-Za-z0-9_-]+)$/);
    if (method === 'GET' && i18nMatch) {
      const requestedLang = i18nMatch[1];
      const normalized = i18n.normalizeLang(requestedLang);
      const cfg = this.getConfig();
      this.sendJson(res, 200, {
        lang: normalized,
        defaultLang: i18n.normalizeLang(cfg.defaultLang || 'en'),
        availableLanguages: i18n.listLanguages(),
        authRequired: Boolean((cfg.token || '').trim()),
        translations: i18n.getTranslations(normalized),
      });
      return;
    }

    // All remaining /api/* endpoints require auth if token is set
    if (pathname.startsWith('/api/')) {
      if (!this.isAuthorized(req, parsedUrl)) {
        const lang = parsedUrl.searchParams.get('lang') || this.getConfig().defaultLang || 'en';
        this.sendJson(res, 401, {
          error: i18n.t('errors.unauthorized', {}, lang),
          authRequired: true,
        });
        return;
      }
    }

    // GET /api/apps
    if (method === 'GET' && pathname === '/api/apps') {
      this.sendJson(res, 200, this.appManager.getAppsSnapshot());
      return;
    }

    // POST /api/apps/custom (supports both adding and removing a custom repo)
    if (method === 'POST' && pathname === '/api/apps/custom') {
      const body = await readJsonBody(req);
      if (body.action === 'remove' || body.action === 'delete') {
        const removed = await this.appManager.removeCustomRepo(body.id || body.repo);
        this.sendJson(res, 200, { ok: true, removed, snapshot: this.appManager.getAppsSnapshot() });
        return;
      }
      const added = await this.appManager.addCustomRepo(body);
      this.sendJson(res, 201, { ok: true, added, snapshot: this.appManager.getAppsSnapshot() });
      return;
    }

    // DELETE /api/apps/custom/:id (REST convenience alias)
    const delCustomMatch = pathname.match(/^\/api\/apps\/custom\/(.+)$/);
    if (method === 'DELETE' && delCustomMatch) {
      const id = decodeURIComponent(delCustomMatch[1]);
      const removed = await this.appManager.removeCustomRepo(id);
      this.sendJson(res, 200, { ok: true, removed, snapshot: this.appManager.getAppsSnapshot() });
      return;
    }

    // POST /api/install (install/update one specific app or all updates)
    if (method === 'POST' && pathname === '/api/install') {
      const body = await readJsonBody(req);
      if (body.all === true) {
        const result = await this.appManager.installAllUpdates();
        this.sendJson(res, 200, { ok: true, result, snapshot: this.appManager.getAppsSnapshot() });
        return;
      }
      const target = body.appId || body.id || body.repo;
      if (!target) {
        this.sendJson(res, 400, { error: 'Missing appId or all:true' });
        return;
      }
      const installed = await this.appManager.installApp(target);
      this.sendJson(res, 200, { ok: true, installed, snapshot: this.appManager.getAppsSnapshot() });
      return;
    }

    // POST /api/check (force update check and/or refresh default_apps.json)
    if (method === 'POST' && pathname === '/api/check') {
      const body = await readJsonBody(req);
      if (body.onlyRefreshDefaultList === true) {
        await this.appManager.refreshDefaultList();
        this.sendJson(res, 200, { ok: true, snapshot: this.appManager.getAppsSnapshot() });
        return;
      }
      const snapshot = await this.appManager.checkForUpdates({
        refreshDefaultList: Boolean(body.refreshDefaultList),
      });
      this.sendJson(res, 200, { ok: true, snapshot });
      return;
    }

    // GET /api/logs (SSE stream or JSON polling)
    if (method === 'GET' && pathname === '/api/logs') {
      const wantsStream = parsedUrl.searchParams.get('stream') === '1'
        || (req.headers.accept || '').includes('text/event-stream');

      if (wantsStream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: init\ndata: ${JSON.stringify({ logs: this.appManager.getLogs() })}\n\n`);
        this.sseClients.add(res);

        const keepAlive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch (_) {
            clearInterval(keepAlive);
            this.sseClients.delete(res);
          }
        }, 25000);

        req.on('close', () => {
          clearInterval(keepAlive);
          this.sseClients.delete(res);
        });
        return;
      }

      const since = Number(parsedUrl.searchParams.get('since') || 0);
      this.sendJson(res, 200, { logs: this.appManager.getLogs(since) });
      return;
    }

    // POST /api/logs/clear
    if (method === 'POST' && pathname === '/api/logs/clear') {
      this.appManager.clearLogs();
      this.sendJson(res, 200, { ok: true });
      return;
    }

    // GET /api/backup (export customApps + installedApps as JSON file or JSON response)
    if (method === 'GET' && pathname === '/api/backup') {
      const backup = this.appManager.exportBackup();
      const body = `${JSON.stringify(backup, null, 2)}\n`;
      const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      };
      if (parsedUrl.searchParams.get('download') === '1') {
        const dateTag = new Date().toISOString().slice(0, 10);
        headers['Content-Disposition'] = `attachment; filename="obtainium-homey-backup-${dateTag}.json"`;
      }
      res.writeHead(200, headers);
      res.end(body);
      return;
    }

    // GET /api/backup/remote (inspect mirrored backup.json stored in SSH sandbox)
    if (method === 'GET' && pathname === '/api/backup/remote') {
      const info = await this.appManager.getRemoteBackupInfo();
      this.sendJson(res, 200, info);
      return;
    }

    // POST /api/backup/restore (restore from JSON payload or SSH sandbox + verify against Homey)
    if (method === 'POST' && pathname === '/api/backup/restore') {
      const body = await readJsonBody(req);
      const report = await this.appManager.restoreBackup(body.backup || null, {
        fromSandbox: Boolean(body.fromSandbox),
        skipUpdateCheck: Boolean(body.skipUpdateCheck),
      });
      this.sendJson(res, 200, { ok: true, report, snapshot: report.snapshot });
      return;
    }

    this.sendJson(res, 404, { error: 'Not Found' });
  }
}

module.exports = {
  HttpServer,
  safeEqual,
};
