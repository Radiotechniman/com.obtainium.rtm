'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 8089;
const AUTH_TOKEN = (process.env.AUTH_TOKEN || '').trim();
const DATA_DIR = process.env.DATA_DIR || '/data';
const REPOS_DIR = path.join(DATA_DIR, 'repos');
const INSTALLED_FILE = path.join(DATA_DIR, 'installed_apps.json');
const CUSTOM_FILE = path.join(DATA_DIR, 'custom_apps.json');

fs.mkdirSync(REPOS_DIR, { recursive: true });

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJsonFile(file, data) {
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAuthorized(req) {
  if (!AUTH_TOKEN) return true;
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return safeEqual(auth.slice(7).trim(), AUTH_TOKEN);
  }
  return false;
}

function sanitizeDirName(val) {
  return String(val || 'app').replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^\.+/, '_');
}

function sanitizeSubpath(subpath) {
  if (!subpath) return '';
  const clean = String(subpath).trim().replace(/^\/+|\/+$/g, '');
  if (!clean) return '';
  const parts = clean.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`Invalid subpath: ${subpath}`);
  }
  return parts.join('/');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function runCommand(cmd, args, cwd, logs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: process.env });
    let stderr = '';
    const collect = (chunk) => {
      const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
      for (const l of lines) logs.push(l);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      collect(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `${cmd} exited with code ${code}`));
    });
  });
}

function getCliVersion(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: 10000 }).trim().split('\n')[0];
  } catch (_) {
    return '';
  }
}

async function installRepo(body) {
  const repo = String(body.repo || '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error('Invalid owner/repo');
  }

  const safeDir = sanitizeDirName(body.id || repo);
  const repoRoot = path.join(REPOS_DIR, safeDir);
  const subpath = sanitizeSubpath(body.subpath || '');
  const targetRef = String(body.targetRef || body.ref || '').trim();
  const runNpm = body.runNpmInstall !== false;
  const repoUrl = `https://github.com/${repo}.git`;
  const logs = [];

  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    logs.push(`[docker] Cloning ${repo}...`);
    const cloneArgs = targetRef
      ? ['clone', '--depth', '1', '--branch', targetRef, repoUrl, repoRoot]
      : ['clone', '--depth', '1', repoUrl, repoRoot];
    try {
      await runCommand('git', cloneArgs, REPOS_DIR, logs);
    } catch (_) {
      fs.rmSync(repoRoot, { recursive: true, force: true });
      await runCommand('git', ['clone', repoUrl, repoRoot], REPOS_DIR, logs);
    }
  } else {
    logs.push(`[docker] Fetching ${repo}...`);
    await runCommand('git', ['-C', repoRoot, 'fetch', '--all', '--tags', '--prune'], REPOS_DIR, logs);
  }

  if (targetRef) {
    try {
      await runCommand('git', ['-C', repoRoot, 'checkout', '--force', targetRef], REPOS_DIR, logs);
    } catch (_) {
      await runCommand('git', ['-C', repoRoot, 'checkout', '--force', `origin/${targetRef}`], REPOS_DIR, logs);
    }
  } else {
    const branch = getCliVersion('git', ['-C', repoRoot, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
      .replace(/^origin\//, '') || 'main';
    await runCommand('git', ['-C', repoRoot, 'checkout', '--force', branch], REPOS_DIR, logs);
    await runCommand('git', ['-C', repoRoot, 'reset', '--hard', `origin/${branch}`], REPOS_DIR, logs);
  }

  const commitSha = getCliVersion('git', ['-C', repoRoot, 'rev-parse', 'HEAD']);
  const appDir = subpath ? path.join(repoRoot, subpath) : repoRoot;

  if (runNpm && fs.existsSync(path.join(appDir, 'package.json'))) {
    logs.push('[docker] Running npm install...');
    const npmArgs = fs.existsSync(path.join(appDir, 'package-lock.json'))
      ? ['ci', '--omit=dev', '--no-audit', '--no-fund']
      : ['install', '--omit=dev', '--no-audit', '--no-fund'];
    await runCommand('npm', npmArgs, appDir, logs);
  }

  logs.push('[docker] Running homey app install...');
  await runCommand('homey', ['app', 'install'], appDir, logs);

  const manifestPath = fs.existsSync(path.join(appDir, 'app.json'))
    ? path.join(appDir, 'app.json')
    : path.join(appDir, '.homeycompose', 'app.json');
  const manifest = readJsonFile(manifestPath, {});
  const appId = manifest.id || body.id || repo.toLowerCase();
  const version = manifest.version || targetRef || commitSha.slice(0, 7) || 'latest';

  const installedApps = readJsonFile(INSTALLED_FILE, {});
  installedApps[appId] = {
    id: appId,
    name: body.name || appId,
    repo,
    ref: targetRef,
    subpath,
    version,
    commitSha,
    installedAt: new Date().toISOString(),
  };
  writeJsonFile(INSTALLED_FILE, installedApps);

  return { ok: true, appId, version, commitSha, logs };
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

let busy = false;

const server = http.createServer(async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && url.pathname === '/api/health') {
      const nodeVersion = getCliVersion('node', ['--version']);
      const homeyVersion = getCliVersion('homey', ['--version']);
      const whoami = getCliVersion('homey', ['whoami']);
      return sendJson(res, 200, {
        ok: Boolean(nodeVersion && homeyVersion),
        nodeVersion,
        homeyVersion,
        loggedIn: Boolean(whoami && !/not logged in/i.test(whoami)),
      });
    }

    if (method === 'GET' && url.pathname === '/api/status') {
      return sendJson(res, 200, {
        online: true,
        busy,
        installedApps: readJsonFile(INSTALLED_FILE, {}),
        customApps: readJsonFile(CUSTOM_FILE, []),
      });
    }

    if (method === 'POST' && url.pathname === '/api/apps/custom/sync') {
      const body = await readJsonBody(req);
      const apps = Array.isArray(body.apps) ? body.apps : [];
      writeJsonFile(CUSTOM_FILE, apps);
      return sendJson(res, 200, { ok: true, count: apps.length });
    }

    if (method === 'POST' && url.pathname === '/api/install') {
      if (busy) {
        return sendJson(res, 409, { error: 'Another installation is currently in progress' });
      }
      busy = true;
      try {
        const body = await readJsonBody(req);
        const result = await installRepo(body);
        return sendJson(res, 200, result);
      } finally {
        busy = false;
      }
    }

    return sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[homey-obtainium-runner] Listening on port ${PORT}`);
});
