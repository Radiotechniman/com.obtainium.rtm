'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');

const ROOT = path.join(__dirname, '..');

const { I18n, i18n } = require('../lib/i18n');
const {
  GitHubClient,
  parseRepoInput,
  compareVersions,
  hasUpdateAvailable,
} = require('../lib/github');
const {
  buildHomeyMdnsHost,
  buildKeyboardInteractiveResponses,
  parseJsonFromCliOutput,
  extractLanHost,
  isLoopbackHost,
  sanitizeSubpath,
  generateSshKeyPair,
  checkSshPortOnce,
  DEFAULT_SSH_USER,
} = require('../lib/ssh-client');
const { AppManager, formatLastCheck, computeNextWindowRun } = require('../lib/app-manager');
const { HttpServer } = require('../lib/http-server');

function collectLeafKeys(obj, prefix = '') {
  const keys = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

test('app.json manifest, assets, capabilities, and flow cards are complete and valid', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  assert.equal(manifest.sdk, 3);
  assert.deepEqual(manifest.platforms, ['local']);

  const requiredCaps = [
    'updates_available',
    'installed_apps_count',
    'repos_count',
    'has_updates',
    'last_check',
    'backend_online',
  ];
  for (const cap of requiredCaps) {
    assert.ok(manifest.capabilities[cap], `Missing custom capability: ${cap}`);
    assert.ok(manifest.drivers[0].capabilities.includes(cap), `Driver missing capability: ${cap}`);
    const iconRel = manifest.capabilities[cap].icon.replace(/^\//, '');
    assert.ok(fs.existsSync(path.join(ROOT, iconRel)), `Missing capability icon: ${iconRel}`);
  }

  // Verify app and driver image assets exist
  for (const img of Object.values(manifest.images)) {
    assert.ok(fs.existsSync(path.join(ROOT, img.replace(/^\//, ''))), `Missing app image: ${img}`);
  }
  for (const img of Object.values(manifest.drivers[0].images)) {
    assert.ok(fs.existsSync(path.join(ROOT, img.replace(/^\//, ''))), `Missing driver image: ${img}`);
  }

  // Verify flow triggers, conditions, actions
  const triggerIds = manifest.flow.triggers.map((t) => t.id);
  assert.deepEqual(triggerIds, [
    'repos_count_changed',
    'update_available',
    'updates_available_changed',
    'install_succeeded',
    'install_failed',
    'backend_offline',
  ]);

  const reposChanged = manifest.flow.triggers.find((t) => t.id === 'repos_count_changed');
  assert.deepEqual(
    reposChanged.tokens.map((tok) => tok.name),
    ['new_count', 'old_count', 'diff', 'default_count', 'custom_count', 'added_repos', 'removed_repos'],
  );

  const conditionIds = manifest.flow.conditions.map((c) => c.id);
  assert.deepEqual(conditionIds, [
    'has_updates',
    'app_is_installed',
    'app_has_update',
    'backend_is_online',
    'webui_is_running',
  ]);

  const actionIds = manifest.flow.actions.map((a) => a.id);
  assert.deepEqual(actionIds, [
    'check_updates_now',
    'refresh_default_list',
    'install_all_updates',
    'install_or_update_app',
    'add_github_repo',
    'set_webui_server',
    'check_list_updates',
    'create_backup',
  ]);

  // Verify pairing & repair views exist
  for (const view of manifest.drivers[0].pair) {
    if (!view.template) {
      const viewFile = path.join(ROOT, 'drivers', 'updater', 'pair', `${view.id}.html`);
      assert.ok(fs.existsSync(viewFile), `Missing pairing view: ${viewFile}`);
    }
  }
  for (const view of manifest.drivers[0].repair || []) {
    if (!view.template) {
      const viewFile = path.join(ROOT, 'drivers', 'updater', 'repair', `${view.id}.html`);
      assert.ok(fs.existsSync(viewFile), `Missing repair view: ${viewFile}`);
    }
  }
});

test('locales/en.json and locales/nl.json stay in sync and i18n falls back to en', () => {
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', 'en.json'), 'utf8'));
  const nl = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', 'nl.json'), 'utf8'));
  assert.deepEqual(collectLeafKeys(nl), collectLeafKeys(en));

  assert.equal(i18n.t('webui.actions.updateAll', { count: 3 }, 'en'), 'Update All (3)');
  assert.equal(i18n.t('webui.actions.updateAll', { count: 3 }, 'nl'), 'Alles updaten (3)');
  // Unknown language falls back to en
  assert.equal(i18n.t('webui.actions.checkNow', {}, 'de'), 'Check Updates');

  // Partial custom locale falls back per-key to en
  const customI18n = new I18n(path.join(ROOT, 'locales'));
  customI18n.cache.set('fr', { common: { online: 'En ligne' } });
  assert.equal(customI18n.t('common.online', {}, 'fr'), 'En ligne');
  assert.equal(customI18n.t('common.offline', {}, 'fr'), 'Offline');
});

test('GitHub repo parsing, semver comparison, and mocked API update checks', async () => {
  assert.equal(parseRepoInput('owner/my-app').fullName, 'owner/my-app');
  assert.equal(parseRepoInput('https://github.com/owner/my-app.git').fullName, 'owner/my-app');
  assert.deepEqual(parseRepoInput('https://github.com/owner/my-app/tree/develop'), {
    owner: 'owner',
    repo: 'my-app',
    fullName: 'owner/my-app',
    inferredRef: 'develop',
  });
  assert.deepEqual(parseRepoInput('https://github.com/ralfvd/nl.bevlogenheid.countdown/tree/sdk3'), {
    owner: 'ralfvd',
    repo: 'nl.bevlogenheid.countdown',
    fullName: 'ralfvd/nl.bevlogenheid.countdown',
    inferredRef: 'sdk3',
  });
  assert.deepEqual(parseRepoInput('https://github.com/owner/my-app/releases/tag/v1.4.0'), {
    owner: 'owner',
    repo: 'my-app',
    fullName: 'owner/my-app',
    inferredRef: 'v1.4.0',
  });
  assert.equal(parseRepoInput('git@github.com:owner/my-app.git').fullName, 'owner/my-app');
  assert.throws(() => parseRepoInput('https://gitlab.com/owner/app'));
  assert.throws(() => parseRepoInput('not-a-repo'));

  assert.ok(compareVersions('1.0.0', '1.2.0') > 0);
  assert.equal(compareVersions('v1.2.0', '1.2.0'), 0);
  assert.ok(compareVersions('1.2.0', '1.1.9') < 0);
  assert.equal(hasUpdateAvailable({ version: '1.0.0', commitSha: 'aaaaaaa' }, { latestVersion: '1.0.0', commitSha: 'bbbbbbb' }), true);
  assert.equal(hasUpdateAvailable({ version: '1.0.0', commitSha: 'aaaaaaa' }, { latestVersion: '1.0.0', commitSha: 'aaaaaaa' }), false);

  const mockHttp = async (url) => {
    if (url.endsWith('/releases/latest')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ tag_name: 'v2.1.0', html_url: 'https://github.com/acme/demo/releases/tag/v2.1.0' }),
      };
    }
    if (url.includes('/commits/v2.1.0')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ sha: 'abcdef1234567890' }),
      };
    }
    if (url.includes('/contents/app.json')) {
      const content = Buffer.from(JSON.stringify({ id: 'com.acme.demo', name: { en: 'Acme Demo' }, version: '2.1.0' })).toString('base64');
      return { status: 200, headers: {}, body: JSON.stringify({ content }) };
    }
    return { status: 404, headers: {}, body: '{}' };
  };

  const gh = new GitHubClient({ httpGetImpl: mockHttp });
  const latest = await gh.checkRepoLatest({ id: 'com.acme.demo', name: 'Acme', repo: 'acme/demo', ref: '', subpath: '' });
  assert.equal(latest.latestVersion, '2.1.0');
  assert.equal(latest.latestRef, 'v2.1.0');
  assert.equal(latest.commitSha, 'abcdef1234567890');
  assert.equal(latest.sourceType, 'release');
  assert.equal(latest.manifestId, 'com.acme.demo');
});

test('SSH helpers build homey-<id>.local, default to homey user, strip ports, block loopback, and generate ssh2-compatible Ed25519 keys', async () => {
  assert.equal(DEFAULT_SSH_USER, 'homey');
  assert.equal(buildHomeyMdnsHost('64a1b2c3d4e5f67890abcdef'), 'homey-64a1b2c3d4e5f67890abcdef.local');
  assert.equal(buildHomeyMdnsHost('homey-64a1b2c3.local'), 'homey-64a1b2c3.local');
  assert.deepEqual(
    buildKeyboardInteractiveResponses(
      [{ prompt: 'Current password: ' }, { prompt: 'New password: ' }, { prompt: 'Retype new password: ' }],
      '',
      'MyNewPass123!',
    ),
    ['', 'MyNewPass123!', 'MyNewPass123!'],
  );
  assert.deepEqual(
    parseJsonFromCliOutput('Notice: update available\n[{"id":"h1","name":"Homey Living"},{"id":"h2","name":"Homey Office"}]\n'),
    [{ id: 'h1', name: 'Homey Living' }, { id: 'h2', name: 'Homey Office' }],
  );
  assert.deepEqual(
    parseJsonFromCliOutput('{"id":"h1","name":"Homey Living","platform":"local"}'),
    { id: 'h1', name: 'Homey Living', platform: 'local' },
  );
  assert.equal(extractLanHost('192.168.1.50:4859'), '192.168.1.50');
  assert.equal(extractLanHost('[fe80::1]:4859'), 'fe80::1');
  assert.equal(extractLanHost('http://192.168.1.50:4859'), '192.168.1.50');

  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('192.168.1.50'), false);

  assert.equal(sanitizeSubpath('/packages/homey/'), 'packages/homey');
  assert.throws(() => sanitizeSubpath('../etc/passwd'));

  const { publicKey, privateKey } = generateSshKeyPair('test-homey');
  assert.ok(publicKey.startsWith('ssh-ed25519 '));
  assert.ok(publicKey.endsWith(' test-homey'));
  assert.ok(privateKey.includes('BEGIN OPENSSH PRIVATE KEY'));

  // Verify ssh2 natively parses BOTH generated keys
  const { utils } = require('ssh2');
  const parsedPriv = utils.parseKey(privateKey);
  const parsedPub = utils.parseKey(publicKey);
  assert.ok(!(parsedPriv instanceof Error), `ssh2 failed to parse privateKey: ${parsedPriv}`);
  assert.ok(!(parsedPub instanceof Error), `ssh2 failed to parse publicKey: ${parsedPub}`);
  assert.equal(parsedPriv.type, 'ssh-ed25519');
  assert.equal(parsedPub.type, 'ssh-ed25519');

  // Verify checkSshPortOnce detects an SSH banner on a mock socket
  const mockSsh = net.createServer((socket) => {
    socket.write('SSH-2.0-OpenSSH_9.2p1 Debian-2\r\n');
    socket.end();
  });
  await new Promise((r) => mockSsh.listen(0, '127.0.0.1', r));
  const { port } = mockSsh.address();
  try {
    const probe = await checkSshPortOnce('127.0.0.1', port, 2000);
    assert.equal(probe.open, true);
    assert.match(probe.banner, /^SSH-2\.0-OpenSSH/);
  } finally {
    await new Promise((r) => mockSsh.close(r));
  }
});

test('AppManager tracks default vs custom lists, diffs added/removed repos, updates capabilities & triggers flows', async () => {
  const store = new Map();
  const triggers = [];
  let lastCaps = {};

  let defaultListVersion = 1;
  const fakeGithub = {
    setToken() {},
    async fetchDefaultAppsList() {
      if (defaultListVersion === 1) {
        return [
          { id: 'com.a', name: 'App A', repo: 'org/app-a', ref: 'main', subpath: '', runNpmInstall: true, description: '', source: 'default' },
          { id: 'com.b', name: 'App B', repo: 'org/app-b', ref: 'main', subpath: '', runNpmInstall: true, description: '', source: 'default' },
        ];
      }
      return [
        { id: 'com.a', name: 'App A', repo: 'org/app-a', ref: 'main', subpath: '', runNpmInstall: true, description: '', source: 'default' },
        { id: 'com.c', name: 'App C', repo: 'org/app-c', ref: 'main', subpath: '', runNpmInstall: true, description: '', source: 'default' },
      ];
    },
    async checkRepoLatest(entry) {
      return {
        latestVersion: entry.id === 'com.a' ? '2.0.0' : '1.0.0',
        latestRef: 'main',
        commitSha: '11111112222222',
        releaseUrl: `https://github.com/${entry.repo}`,
        sourceType: 'commit',
        checkedAt: new Date().toISOString(),
      };
    },
  };

  const fakeSsh = {
    host: '192.168.1.50',
    privateKey: 'mock-key',
    updateConfig() {},
    async verifyEnvironment() {
      return { online: true, nodeVersion: 'v20.18.0', homeyVersion: '3.6.0', loggedIn: true };
    },
    async syncCustomApps() {},
    async installApp(entry, { onLog }) {
      onLog('Installing ' + entry.id);
      return { appId: entry.id, version: '2.0.0', commitSha: '11111112222222' };
    },
  };

  const manager = new AppManager({
    storage: {
      get: async (k) => store.get(k),
      set: async (k, v) => { store.set(k, v); },
    },
    getSettings: () => ({
      backend_mode: 'ssh',
      ssh_host: '192.168.1.50',
      default_apps_url: 'https://example.com/default_apps.json',
    }),
    getLanguage: () => 'nl',
    onCapabilities: async (caps) => { lastCaps = caps; },
    onTrigger: async (id, tokens) => { triggers.push({ id, tokens }); },
    githubClient: fakeGithub,
    sshClient: fakeSsh,
  });

  await manager.init();

  // 1. Refresh default list (0 -> 2 repos)
  await manager.refreshDefaultList();
  assert.equal(lastCaps.repos_count, 2);
  const firstRepoTrigger = triggers.find((t) => t.id === 'repos_count_changed');
  assert.ok(firstRepoTrigger);
  assert.equal(firstRepoTrigger.tokens.new_count, 2);
  assert.equal(firstRepoTrigger.tokens.old_count, 0);
  assert.equal(firstRepoTrigger.tokens.diff, 2);
  assert.equal(firstRepoTrigger.tokens.added_repos, 'com.a, com.b');

  // 2. Add custom repo (never overwritten by default list refresh!)
  await manager.addCustomRepo({ repo: 'me/custom-app', id: 'com.me.custom', name: 'My Custom' });
  assert.equal(lastCaps.repos_count, 3);
  assert.equal(manager.customApps.length, 1);

  // 2b. Adding same repo on two different branches via /tree/<branch> URL preserves branch ref and allows both
  const sdk3 = await manager.addCustomRepo({ repo: 'https://github.com/ralfvd/nl.bevlogenheid.countdown/tree/sdk3' });
  assert.equal(sdk3.ref, 'sdk3');
  const sdk2 = await manager.addCustomRepo({ repo: 'https://github.com/ralfvd/nl.bevlogenheid.countdown/tree/sdk2' });
  assert.equal(sdk2.ref, 'sdk2');
  assert.notEqual(sdk2.id, sdk3.id);
  await assert.rejects(() => manager.addCustomRepo({ repo: 'https://github.com/ralfvd/nl.bevlogenheid.countdown/tree/sdk2' }));
  // Clean up test branches before remaining assertions
  await manager.removeCustomRepo(sdk3.id);
  await manager.removeCustomRepo(sdk2.id);

  // 3. Refresh default list with changed contents (com.b removed, com.c added; custom preserved!)
  defaultListVersion = 2;
  await manager.refreshDefaultList();
  assert.equal(manager.customApps.length, 1);
  assert.equal(manager.customApps[0].id, 'com.me.custom');
  assert.equal(manager.defaultApps.map((a) => a.id).join(','), 'com.a,com.c');

  // 4. Simulate com.a installed at 1.0.0 -> check updates -> triggers update_available & updates_available_changed
  manager.installedApps['com.a'] = {
    id: 'com.a', name: 'App A', repo: 'org/app-a', version: '1.0.0', commitSha: '0000000',
  };
  await manager.checkForUpdates();
  assert.equal(lastCaps.updates_available, 1);
  assert.equal(lastCaps.has_updates, true);
  assert.equal(lastCaps.backend_online, true);
  assert.ok(triggers.some((t) => t.id === 'update_available' && t.tokens.app_id === 'com.a' && t.tokens.latest_version === '2.0.0'));
  assert.ok(triggers.some((t) => t.id === 'updates_available_changed' && t.tokens.updates_available === 1));

  // 5. Install update -> updates_available returns to 0 and fires install_succeeded
  await manager.installApp('com.a');
  assert.equal(lastCaps.updates_available, 0);
  assert.equal(lastCaps.has_updates, false);
  assert.ok(triggers.some((t) => t.id === 'install_succeeded' && t.tokens.version === '2.0.0'));
  assert.match(formatLastCheck(new Date(2026, 11, 17, 11, 30)), /^17-12 11:30$/);

  // Verify daily random window scheduling (02:00 - 06:00)
  // 1) Daytime at 19:30 -> schedules for tomorrow between 02:00 and 06:00 (rand=0.5 -> 04:00)
  const evening = new Date(2026, 11, 17, 19, 30, 0, 0);
  const nextMorning = computeNextWindowRun(evening, 2, 6, () => 0.5);
  assert.equal(nextMorning.nextRun.getDate(), 18);
  assert.equal(nextMorning.nextRun.getHours(), 4);
  assert.equal(nextMorning.nextRun.getMinutes(), 0);
  assert.ok(nextMorning.delayMs > 0);

  // 2) Early morning at 01:00 -> schedules for today between 02:00 and 06:00 (rand=0.25 -> 03:00)
  const early = new Date(2026, 11, 17, 1, 0, 0, 0);
  const sameDay = computeNextWindowRun(early, 2, 6, () => 0.25);
  assert.equal(sameDay.nextRun.getDate(), 17);
  assert.equal(sameDay.nextRun.getHours(), 3);

  // 3) Cross-midnight window (23:00 - 03:00, rand=0.5 -> 01:00 next day)
  const cross = computeNextWindowRun(new Date(2026, 11, 17, 20, 0, 0, 0), 23, 3, () => 0.5);
  assert.equal(cross.nextRun.getDate(), 18);
  assert.equal(cross.nextRun.getHours(), 1);

  // 4) Scope-filtered update check (custom only vs default only) + explicit createBackup()
  let checkedRepos = [];
  manager.github.checkRepoLatest = async (entry) => {
    checkedRepos.push(entry.id);
    return {
      latestVersion: '1.0.0',
      latestRef: 'main',
      commitSha: '11111112222222',
      releaseUrl: `https://github.com/${entry.repo}`,
      sourceType: 'commit',
      checkedAt: new Date().toISOString(),
    };
  };
  await manager.checkForUpdates({ scope: 'custom' });
  assert.deepEqual(checkedRepos, ['com.me.custom']);

  checkedRepos = [];
  await manager.checkForUpdates({ scope: 'default' });
  assert.deepEqual(checkedRepos.sort(), ['com.a', 'com.c']);

  let writtenBackup = null;
  manager.ssh.writeRemoteBackup = async (b) => { writtenBackup = b; };
  const created = await manager.createBackup();
  assert.equal(created.customApps.length, 1);
  assert.ok(writtenBackup && writtenBackup.schemaVersion === 1);

  // 5) Pending self-update finalization on restart
  store.set('pendingSelfUpdate', {
    id: 'com.obtainium.rtm',
    name: 'Obtainium for Homey',
    repo: 'Radiotechniman/com.obtainium.rtm',
    ref: 'main',
    commitSha: 'deadbeef123456',
  });
  await manager.init();
  assert.equal(store.get('pendingSelfUpdate'), null);
  assert.equal(manager.installedApps['com.obtainium.rtm'].commitSha, 'deadbeef123456');
});

test('HttpServer serves Web UI, i18n, auth-protected JSON APIs, and SSE logs', async () => {
  const store = new Map();
  const manager = new AppManager({
    storage: {
      get: async (k) => store.get(k),
      set: async (k, v) => { store.set(k, v); },
    },
    getSettings: () => ({ backend_mode: 'ssh', ssh_host: '192.168.1.50' }),
    githubClient: {
      setToken() {},
      async checkRepoLatest(entry) {
        return { latestVersion: '1.0.0', latestRef: 'main', commitSha: 'abc1234', releaseUrl: `https://github.com/${entry.repo}`, sourceType: 'commit', checkedAt: new Date().toISOString() };
      },
      async fetchDefaultAppsList() { return []; },
    },
    sshClient: {
      host: '192.168.1.50',
      privateKey: 'k',
      updateConfig() {},
      async verifyEnvironment() { return { online: true, nodeVersion: 'v20', homeyVersion: '3.6.0', loggedIn: true }; },
      async syncCustomApps() {},
      async installApp(entry, { onLog }) {
        onLog('hello from ssh install');
        return { appId: entry.id, version: '1.0.0', commitSha: 'abc1234' };
      },
    },
  });
  await manager.init();

  const server = new HttpServer({
    appManager: manager,
    getConfig: () => ({ enabled: true, port: 0, token: 'secret-token', defaultLang: 'nl' }),
    logger: { log() {}, error() {} },
  });

  await server.start();
  const baseUrl = `http://127.0.0.1:${server.listeningPort}`;

  const reqJson = (method, p, headers = {}, body = null) => new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`${baseUrl}${p}`, {
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

  try {
    // Public HTML & i18n endpoints
    const rootRes = await reqJson('GET', '/');
    assert.equal(rootRes.status, 200);
    assert.ok(rootRes.text.includes('<!DOCTYPE html>'));

    const i18nRes = await reqJson('GET', '/api/i18n/nl');
    assert.equal(i18nRes.status, 200);
    assert.equal(i18nRes.json.lang, 'nl');
    assert.equal(i18nRes.json.authRequired, true);
    assert.ok(i18nRes.json.translations.webui.storeWarningBody.includes('App-ID'));

    // Protected API rejects without token
    const unauth = await reqJson('GET', '/api/apps');
    assert.equal(unauth.status, 401);

    const authHeaders = { Authorization: 'Bearer secret-token' };

    // Add custom repo via POST /api/apps/custom
    const addRes = await reqJson('POST', '/api/apps/custom', authHeaders, {
      repo: 'https://github.com/acme/widget',
      id: 'com.acme.widget',
      name: 'Acme Widget',
    });
    assert.equal(addRes.status, 201);
    assert.equal(addRes.json.added.repo, 'acme/widget');

    // Install app via POST /api/install
    const instRes = await reqJson('POST', '/api/install', authHeaders, { appId: 'com.acme.widget' });
    assert.equal(instRes.status, 200);
    assert.equal(instRes.json.installed.version, '1.0.0');

    // Poll logs via GET /api/logs
    const logsRes = await reqJson('GET', '/api/logs', authHeaders);
    assert.equal(logsRes.status, 200);
    assert.ok(logsRes.json.logs.some((l) => l.message.includes('hello from ssh install')));

    // Remove custom repo via POST /api/apps/custom { action: 'remove' }
    const rmRes = await reqJson('POST', '/api/apps/custom', authHeaders, {
      action: 'remove',
      id: 'com.acme.widget',
    });
    assert.equal(rmRes.status, 200);
    assert.equal(rmRes.json.snapshot.customApps.length, 0);
    assert.equal(rmRes.json.snapshot.installedApps.length, 1);

    // Export backup via GET /api/backup
    const backupRes = await reqJson('GET', '/api/backup', authHeaders);
    assert.equal(backupRes.status, 200);
    assert.equal(backupRes.json.schemaVersion, 1);
    assert.ok(backupRes.json.installedApps['com.acme.widget']);

    // Restore backup with live Homey reconciliation:
    // - com.acme.widget is installed on Homey with newer version 1.2.0 -> versionSynced
    // - com.gone.app is in backup but NOT on Homey -> removedMissing (yet kept in customApps!)
    // - com.found.app is in customApps and installed on Homey (origin: 'sdk') -> discoveredOnHomey
    manager.ssh.listInstalledHomeyApps = async () => ({
      'com.acme.widget': { id: 'com.acme.widget', name: 'Acme Widget', version: '1.2.0', origin: 'sdk' },
      'com.found.app': { id: 'com.found.app', name: 'Found App', version: '0.9.0', origin: 'sdk' },
    });

    const restoreRes = await reqJson('POST', '/api/backup/restore', authHeaders, {
      skipUpdateCheck: true,
      backup: {
        schemaVersion: 1,
        customApps: [
          { id: 'com.gone.app', name: 'Gone App', repo: 'acme/gone-app' },
          { id: 'com.found.app', name: 'Found App', repo: 'acme/found-app' },
        ],
        installedApps: {
          'com.acme.widget': { id: 'com.acme.widget', name: 'Acme Widget', repo: 'acme/widget', version: '1.0.0' },
          'com.gone.app': { id: 'com.gone.app', name: 'Gone App', repo: 'acme/gone-app', version: '1.0.0' },
        },
      },
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json.report.homeyChecked, true);
    assert.deepEqual(restoreRes.json.report.removedMissing, ['com.gone.app']);
    assert.deepEqual(restoreRes.json.report.discoveredOnHomey, ['com.found.app']);
    assert.equal(restoreRes.json.report.versionSynced.length, 1);
    assert.equal(restoreRes.json.report.versionSynced[0].to, '1.2.0');
    assert.equal(manager.installedApps['com.acme.widget'].version, '1.2.0');
    assert.equal(Boolean(manager.installedApps['com.gone.app']), false);
    assert.equal(manager.installedApps['com.found.app'].version, '0.9.0');
    assert.ok(manager.customApps.some((c) => c.id === 'com.acme.widget'));
    assert.ok(manager.customApps.some((c) => c.id === 'com.gone.app'));

    // Verify SSE live log stream delivers initial + newly emitted events
    const sseReceived = await new Promise((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/logs?stream=1&token=secret-token`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('live sse test line')) {
            req.destroy();
            resolve(buf);
          }
        });
        setTimeout(() => manager.addLog('live sse test line', 'info'), 20);
      });
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
    });
    assert.ok(sseReceived.includes('event: init'));
    assert.ok(sseReceived.includes('event: log'));
    assert.ok(sseReceived.includes('live sse test line'));
  } finally {
    await server.stop();
  }
});
