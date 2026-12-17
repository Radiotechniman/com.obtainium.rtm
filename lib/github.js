'use strict';

const https = require('https');
const http = require('http');

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 5;

/**
 * Parse a GitHub repository input such as:
 * - "owner/repo"
 * - "https://github.com/owner/repo"
 * - "https://github.com/owner/repo.git"
 * - "https://github.com/owner/repo/tree/main"
 * - "git@github.com:owner/repo.git"
 *
 * @param {string} rawInput
 * @returns {{ owner: string, repo: string, fullName: string, inferredRef?: string }}
 */
function parseRepoInput(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    throw new Error('INVALID_REPO');
  }
  const trimmed = rawInput.trim();
  let owner = '';
  let repo = '';
  let inferredRef = '';

  const sshMatch = trimmed.match(/^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  if (sshMatch) {
    owner = sshMatch[1];
    repo = sshMatch[2];
  } else if (/^https?:\/\//i.test(trimmed)) {
    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed);
    } catch (_) {
      throw new Error('INVALID_REPO');
    }
    if (!/^(www\.)?github\.com$/i.test(parsedUrl.hostname)) {
      throw new Error('INVALID_REPO');
    }
    const parts = parsedUrl.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length < 2) {
      throw new Error('INVALID_REPO');
    }
    owner = parts[0];
    repo = parts[1].replace(/\.git$/i, '');
    if (parts[2] === 'tree' && parts[3]) {
      inferredRef = parts.slice(3).join('/');
    } else if (parts[2] === 'releases' && parts[3] === 'tag' && parts[4]) {
      inferredRef = parts.slice(4).join('/');
    }
  } else {
    const shortMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
    if (!shortMatch) {
      throw new Error('INVALID_REPO');
    }
    owner = shortMatch[1];
    repo = shortMatch[2];
  }

  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error('INVALID_REPO');
  }

  return {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
    ...(inferredRef ? { inferredRef } : {}),
  };
}

/**
 * Perform an HTTP(S) GET request with redirect handling and timeout.
 *
 * @param {string} urlStr
 * @param {{ headers?: Record<string, string>, timeoutMs?: number }} [options]
 * @param {number} [redirectCount]
 * @returns {Promise<{ status: number, headers: Record<string, any>, body: string }>}
 */
function httpGet(urlStr, options = {}, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(new Error(`Invalid URL: ${urlStr}`));
    }

    const client = parsed.protocol === 'http:' ? http : https;
    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          'User-Agent': 'Obtainium-for-Homey/1.0',
          Accept: 'application/vnd.github+json',
          ...(options.headers || {}),
        },
        timeout: options.timeoutMs || DEFAULT_TIMEOUT_MS,
      },
      (res) => {
        if (
          res.statusCode >= 300
          && res.statusCode < 400
          && res.headers.location
          && redirectCount < MAX_REDIRECTS
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          return httpGet(nextUrl, options, redirectCount + 1).then(resolve, reject);
        }

        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${options.timeoutMs || DEFAULT_TIMEOUT_MS}ms`));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Build standard GitHub API headers.
 *
 * @param {string} [token]
 * @returns {Record<string, string>}
 */
function githubHeaders(token) {
  const headers = {
    'User-Agent': 'Obtainium-for-Homey/1.0',
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token && token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

/**
 * Normalize a single repository entry from default_apps.json or custom_apps.json.
 *
 * @param {Record<string, any>} raw
 * @param {'default'|'custom'} source
 * @returns {{
 *   id: string,
 *   name: string,
 *   repo: string,
 *   ref: string,
 *   subpath: string,
 *   runNpmInstall: boolean,
 *   description: string,
 *   source: 'default'|'custom'
 * }}
 */
function normalizeRepoEntry(raw, source = 'default') {
  if (!raw || typeof raw !== 'object') {
    throw new Error('INVALID_REPO');
  }
  const parsed = parseRepoInput(raw.repo);
  const subpath = typeof raw.subpath === 'string'
    ? raw.subpath.trim().replace(/^\/+|\/+$/g, '')
    : '';
  const ref = typeof raw.ref === 'string' && raw.ref.trim()
    ? raw.ref.trim()
    : (parsed.inferredRef || '');

  // Safe fallback ID if not provided yet
  const fallbackId = subpath
    ? `${parsed.fullName}/${subpath}`.toLowerCase()
    : parsed.fullName.toLowerCase();

  const id = typeof raw.id === 'string' && raw.id.trim()
    ? raw.id.trim()
    : fallbackId;

  const name = typeof raw.name === 'string' && raw.name.trim()
    ? raw.name.trim()
    : parsed.repo;

  return {
    id,
    name,
    repo: parsed.fullName,
    ref,
    subpath,
    runNpmInstall: raw.runNpmInstall !== undefined ? Boolean(raw.runNpmInstall) : true,
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    source,
  };
}

/**
 * Parse semantic version string like "v1.2.3-beta.1" into comparable parts.
 *
 * @param {string} v
 * @returns {{ major: number, minor: number, patch: number, prerelease: string } | null}
 */
function parseSemver(v) {
  if (!v || typeof v !== 'string') return null;
  const cleaned = v.trim().replace(/^v/i, '');
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

/**
 * Compare two versions (semver when both are valid semver, else string/SHA check).
 * Returns >0 if latest > current, 0 if equal, <0 if latest < current.
 *
 * @param {string} currentVersion
 * @param {string} latestVersion
 * @returns {number}
 */
function compareVersions(currentVersion, latestVersion) {
  if (!latestVersion) return 0;
  if (!currentVersion) return 1;

  const a = parseSemver(currentVersion);
  const b = parseSemver(latestVersion);
  if (a && b) {
    if (a.major !== b.major) return b.major - a.major;
    if (a.minor !== b.minor) return b.minor - a.minor;
    if (a.patch !== b.patch) return b.patch - a.patch;
    if (a.prerelease === b.prerelease) return 0;
    if (!a.prerelease && b.prerelease) return -1;
    if (a.prerelease && !b.prerelease) return 1;
    return b.prerelease.localeCompare(a.prerelease);
  }

  return currentVersion.trim() === latestVersion.trim() ? 0 : 1;
}

/**
 * Determine whether an installed app has an update available given remote metadata.
 *
 * @param {{ version?: string, commitSha?: string, ref?: string } | null | undefined} installed
 * @param {{ latestVersion?: string, commitSha?: string } | null | undefined} remote
 * @returns {boolean}
 */
function hasUpdateAvailable(installed, remote) {
  if (!installed || !remote) return false;
  const cmp = compareVersions(installed.version || '', remote.latestVersion || '');
  if (cmp > 0) return true;
  if (cmp < 0) return false;

  // If versions are equal (e.g. branch commit without version bump), compare commit SHAs when both exist
  if (
    installed.commitSha
    && remote.commitSha
    && installed.commitSha.slice(0, 7) !== remote.commitSha.slice(0, 7)
  ) {
    return true;
  }
  return false;
}

class GitHubClient {
  /**
   * @param {{ token?: string, httpGetImpl?: typeof httpGet }} [options]
   */
  constructor(options = {}) {
    this.token = options.token || '';
    this.httpGet = options.httpGetImpl || httpGet;
  }

  setToken(token) {
    this.token = token || '';
  }

  /**
   * Fetch and parse default_apps.json from a GitHub raw URL (or any HTTPS JSON URL).
   *
   * @param {string} url
   * @returns {Promise<Array<ReturnType<typeof normalizeRepoEntry>>>}
   */
  async fetchDefaultAppsList(url) {
    if (!url || typeof url !== 'string') {
      return [];
    }
    const headers = {};
    if (this.token && url.includes('github')) {
      headers.Authorization = `Bearer ${this.token.trim()}`;
    }
    const res = await this.httpGet(url, { headers });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status} while fetching default_apps.json`);
    }
    const parsed = JSON.parse(res.body);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.apps) ? parsed.apps : null);
    if (!list) {
      throw new Error('default_apps.json must be an array or an object with an "apps" array');
    }

    const normalized = [];
    for (const item of list) {
      try {
        normalized.push(normalizeRepoEntry(item, 'default'));
      } catch (_) {
        // Skip invalid entries instead of breaking the whole list
      }
    }
    return normalized;
  }

  /**
   * Perform a GitHub REST API JSON GET request.
   *
   * @param {string} apiPath
   * @returns {Promise<{ status: number, data: any }>}
   */
  async apiGet(apiPath) {
    const url = apiPath.startsWith('http') ? apiPath : `https://api.github.com${apiPath}`;
    const res = await this.httpGet(url, { headers: githubHeaders(this.token) });
    let data = null;
    if (res.body) {
      try {
        data = JSON.parse(res.body);
      } catch (_) {
        data = null;
      }
    }
    return { status: res.status, data };
  }

  /**
   * Attempt to read Homey app.json (or .homeycompose/app.json) from a repo at a ref.
   *
   * @param {string} repoFullName
   * @param {string} ref
   * @param {string} [subpath]
   * @returns {Promise<{ id?: string, name?: string, version?: string } | null>}
   */
  async fetchHomeyAppManifest(repoFullName, ref, subpath = '') {
    const prefix = subpath ? `${subpath.replace(/^\/+|\/+$/g, '')}/` : '';
    const candidates = [`${prefix}app.json`, `${prefix}.homeycompose/app.json`];

    for (const filePath of candidates) {
      const encodedRef = encodeURIComponent(ref || 'HEAD');
      const res = await this.apiGet(`/repos/${repoFullName}/contents/${filePath}?ref=${encodedRef}`);
      if (res.status === 200 && res.data && res.data.content) {
        try {
          const decoded = Buffer.from(res.data.content, 'base64').toString('utf8');
          const manifest = JSON.parse(decoded);
          const name = typeof manifest.name === 'object'
            ? (manifest.name.en || manifest.name.nl || Object.values(manifest.name)[0])
            : manifest.name;
          return {
            id: manifest.id || undefined,
            name: name || undefined,
            version: manifest.version || undefined,
          };
        } catch (_) {
          // Try next candidate
        }
      }
    }
    return null;
  }

  /**
   * Check GitHub for the latest version / release / tag / commit of a repository entry.
   *
   * @param {ReturnType<typeof normalizeRepoEntry>} entry
   * @returns {Promise<{
   *   latestVersion: string,
   *   latestRef: string,
   *   commitSha: string,
   *   releaseUrl: string,
   *   sourceType: 'release'|'tag'|'commit',
   *   manifestId?: string,
   *   manifestName?: string,
   *   checkedAt: string
   * }>}
   */
  async checkRepoLatest(entry) {
    const repo = entry.repo;
    const requestedRef = (entry.ref || '').trim();
    const checkedAt = new Date().toISOString();

    let latestVersion = '';
    let latestRef = requestedRef;
    let commitSha = '';
    let releaseUrl = `https://github.com/${repo}`;
    let sourceType = 'commit';

    if (!requestedRef || requestedRef.toLowerCase() === 'release' || requestedRef.toLowerCase() === 'latest') {
      // 1. Try latest GitHub release
      const rel = await this.apiGet(`/repos/${repo}/releases/latest`);
      if (rel.status === 200 && rel.data && rel.data.tag_name) {
        latestRef = rel.data.tag_name;
        latestVersion = rel.data.tag_name.replace(/^v/i, '');
        releaseUrl = rel.data.html_url || releaseUrl;
        sourceType = 'release';
      } else {
        // 2. Fallback to latest tag
        const tags = await this.apiGet(`/repos/${repo}/tags?per_page=1`);
        if (tags.status === 200 && Array.isArray(tags.data) && tags.data.length > 0) {
          latestRef = tags.data[0].name;
          latestVersion = tags.data[0].name.replace(/^v/i, '');
          commitSha = (tags.data[0].commit && tags.data[0].commit.sha) || '';
          releaseUrl = `https://github.com/${repo}/releases/tag/${encodeURIComponent(latestRef)}`;
          sourceType = 'tag';
        } else {
          // 3. Fallback to default branch latest commit
          const repoInfo = await this.apiGet(`/repos/${repo}`);
          if (repoInfo.status >= 400) {
            const msg = (repoInfo.data && repoInfo.data.message) || `GitHub API HTTP ${repoInfo.status}`;
            throw new Error(msg);
          }
          latestRef = (repoInfo.data && repoInfo.data.default_branch) || 'main';
        }
      }
    }

    // Resolve commit SHA for the target ref if we don't have it yet
    if (!commitSha && latestRef) {
      const commitRes = await this.apiGet(`/repos/${repo}/commits/${encodeURIComponent(latestRef)}`);
      if (commitRes.status === 200 && commitRes.data && commitRes.data.sha) {
        commitSha = commitRes.data.sha;
        if (sourceType === 'commit') {
          releaseUrl = commitRes.data.html_url || releaseUrl;
        }
      } else if (commitRes.status >= 400 && sourceType === 'commit') {
        const msg = (commitRes.data && commitRes.data.message) || `GitHub API HTTP ${commitRes.status}`;
        throw new Error(msg);
      }
    }

    // Read Homey app.json at latestRef to enrich semantic version, app id, and display name
    const manifest = await this.fetchHomeyAppManifest(repo, latestRef, entry.subpath);
    if (!latestVersion) {
      if (manifest && manifest.version) {
        latestVersion = manifest.version;
      } else if (commitSha) {
        latestVersion = commitSha.slice(0, 7);
      } else {
        latestVersion = latestRef || 'unknown';
      }
    }

    return {
      latestVersion,
      latestRef: latestRef || 'main',
      commitSha,
      releaseUrl,
      sourceType,
      manifestId: manifest ? manifest.id : undefined,
      manifestName: manifest ? manifest.name : undefined,
      checkedAt,
    };
  }
}

module.exports = {
  GitHubClient,
  parseRepoInput,
  normalizeRepoEntry,
  parseSemver,
  compareVersions,
  hasUpdateAvailable,
  httpGet,
};
