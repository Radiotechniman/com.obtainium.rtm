'use strict';

const http = require('http');
const https = require('https');

const DEFAULT_TIMEOUT_MS = 20000;

/**
 * Perform a JSON HTTP(S) request to the external Docker companion server.
 *
 * @param {string} baseUrl
 * @param {string} endpoint
 * @param {{ method?: string, token?: string, body?: any, timeoutMs?: number }} [options]
 * @returns {Promise<{ status: number, data: any }>}
 */
function dockerRequest(baseUrl, endpoint, options = {}) {
  return new Promise((resolve, reject) => {
    if (!baseUrl || typeof baseUrl !== 'string') {
      return reject(new Error('MISSING_DOCKER_URL'));
    }

    let url;
    try {
      const normalizedBase = baseUrl.trim().replace(/\/+$/, '');
      url = new URL(`${normalizedBase}${endpoint}`);
    } catch (err) {
      return reject(new Error(`Invalid Docker URL: ${baseUrl}`));
    }

    const client = url.protocol === 'https:' ? https : http;
    const method = options.method || 'GET';
    const payload = options.body !== undefined ? JSON.stringify(options.body) : null;

    const headers = {
      Accept: 'application/json',
      'User-Agent': 'Obtainium-for-Homey/1.0',
    };
    if (options.token && options.token.trim()) {
      headers.Authorization = `Bearer ${options.token.trim()}`;
    }
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = client.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        timeout: options.timeoutMs || DEFAULT_TIMEOUT_MS,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch (_) {
              data = { raw: text };
            }
          }
          resolve({ status: res.statusCode || 0, data });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Docker server timed out after ${options.timeoutMs || DEFAULT_TIMEOUT_MS}ms`));
    });
    req.on('error', reject);

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

class DockerClient {
  /**
   * @param {{ url?: string, token?: string, requestImpl?: typeof dockerRequest }} [config]
   */
  constructor(config = {}) {
    this.requestImpl = config.requestImpl || dockerRequest;
    this.updateConfig(config);
  }

  updateConfig(config = {}) {
    this.url = (config.url || '').trim().replace(/\/+$/, '');
    this.token = (config.token || '').trim();
  }

  async request(endpoint, options = {}) {
    const res = await this.requestImpl(this.url, endpoint, {
      ...options,
      token: this.token,
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error('UNAUTHORIZED');
    }
    if (res.status < 200 || res.status >= 300) {
      const msg = (res.data && res.data.error) || `Docker API returned HTTP ${res.status}`;
      throw new Error(msg);
    }
    return res.data;
  }

  /**
   * Verify connectivity and environment versions on the external Docker server.
   */
  async verifyEnvironment() {
    const data = await this.request('/api/health', { timeoutMs: 10000 });
    return {
      online: true,
      nodeVersion: data.nodeVersion || 'unknown',
      homeyVersion: data.homeyVersion || 'unknown',
      loggedIn: data.loggedIn !== false,
    };
  }

  /**
   * Poll container status & installed apps.
   */
  async getStatus() {
    return this.request('/api/status', { timeoutMs: 15000 });
  }

  /**
   * Sync custom apps list to Docker container.
   *
   * @param {Array<Record<string, any>>} customApps
   */
  async syncCustomApps(customApps) {
    return this.request('/api/apps/custom/sync', {
      method: 'POST',
      body: { apps: customApps },
      timeoutMs: 15000,
    });
  }

  /**
   * Ask the external Docker container to install or update an app.
   *
   * @param {{ id: string, name: string, repo: string, ref?: string, subpath?: string, runNpmInstall?: boolean }} entry
   * @param {{ targetRef?: string, onLog?: (line: string, level?: string) => void }} [options]
   */
  async installApp(entry, options = {}) {
    const result = await this.request('/api/install', {
      method: 'POST',
      body: {
        ...entry,
        targetRef: options.targetRef || entry.ref || '',
      },
      timeoutMs: 10 * 60 * 1000,
    });

    if (Array.isArray(result.logs) && typeof options.onLog === 'function') {
      for (const line of result.logs) {
        options.onLog(String(line), 'info');
      }
    }

    return {
      appId: result.appId || entry.id,
      version: result.version || options.targetRef || 'latest',
      commitSha: result.commitSha || '',
    };
  }
}

module.exports = {
  DockerClient,
  dockerRequest,
};
