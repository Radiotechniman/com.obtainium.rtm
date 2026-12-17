'use strict';

const Homey = require('homey');
const {
  SshClient,
  extractLanHost,
  isLoopbackHost,
  checkSshPortOnce,
  DEFAULT_SSH_PORT,
  DEFAULT_SSH_USER,
} = require('../../lib/ssh-client');
const { DockerClient } = require('../../lib/docker-client');
const { i18n } = require('../../lib/i18n');

const DEFAULT_APPS_URL = 'https://raw.githubusercontent.com/Radiotechniman/com.obtainium.rtm/refs/heads/main/default_apps.json';

const DOCKER_COMPOSE_TEMPLATE = `services:
  homey-obtainium-runner:
    build: ./docker
    container_name: homey-obtainium-runner
    restart: unless-stopped
    ports:
      - "8089:8089"
    environment:
      - PORT=8089
      - AUTH_TOKEN=change-me-to-a-strong-token
      - DEFAULT_APPS_URL=${DEFAULT_APPS_URL}
    volumes:
      - ./data:/data
      - ./homey-cli:/root/.athom-cli
`;

class UpdaterDriver extends Homey.Driver {
  async onInit() {
    this.log('UpdaterDriver initialized');
  }

  getLanguage() {
    try {
      return i18n.normalizeLang(this.homey.i18n.getLanguage());
    } catch (_) {
      return 'en';
    }
  }

  async detectHomeyLanIp() {
    try {
      const localAddress = await this.homey.cloud.getLocalAddress();
      return extractLanHost(localAddress);
    } catch (err) {
      this.error('Failed to get local Homey address:', err);
      return '';
    }
  }

  async detectHomeyId() {
    try {
      return (await this.homey.cloud.getHomeyId()) || '';
    } catch (_) {
      return '';
    }
  }

  /**
   * Attach shared interactive `homey login` + automatic `homey select --id <homeyId>` handlers
   * to either a pairing session or a repair session (zero terminal required!).
   *
   * @param {any} session
   * @param {{
   *   getSshConfig: () => Promise<{ host: string, port: number, username: string, privateKey: string }>,
   *   homeyId: string,
   *   t: Function,
   *   logEvent: string,
   *   onLoggedIn?: (info: any) => Promise<void>
   * }} opts
   */
  registerInteractiveHomeyLoginHandlers(session, opts) {
    let activeLoginHandle = null;

    const cancelActive = () => {
      if (activeLoginHandle) {
        try {
          activeLoginHandle.cancel();
        } catch (_) {}
        activeLoginHandle = null;
      }
    };

    const emitLog = (message, level = 'info') => {
      session.emit(opts.logEvent, { message, level }).catch(() => {});
    };

    session.setHandler('start_homey_login', async () => {
      cancelActive();
      const cfg = await opts.getSshConfig();
      if (!cfg.host || !cfg.privateKey) {
        throw new Error(opts.t('errors.sshNotConfigured'));
      }

      const ssh = new SshClient(cfg);
      emitLog(opts.t('logs.startingHomeyLogin'), 'info');

      activeLoginHandle = await ssh.startInteractiveHomeyLogin({
        homeyId: opts.homeyId,
        onUrl: (url) => {
          session.emit('homey_login_url', { url }).catch(() => {});
        },
        onLog: (line, level) => emitLog(line, level),
        onComplete: async ({ info, homeys, selectedHomey }) => {
          activeLoginHandle = null;
          if (typeof opts.onLoggedIn === 'function') {
            await opts.onLoggedIn(info).catch(() => {});
          }
          emitLog(opts.t('logs.homeyLoginSucceeded', { user: (info && info.user) || 'OK' }), 'success');
          session.emit('homey_login_result', {
            ok: true,
            info,
            homeys: homeys || [],
            selectedHomey: selectedHomey || (info && info.selectedHomey) || null,
            currentHomeyId: opts.homeyId || '',
          }).catch(() => {});
        },
        onError: (err) => {
          activeLoginHandle = null;
          const msg = (err && err.message) || String(err);
          emitLog(opts.t('logs.homeyLoginFailed', { error: msg }), 'error');
          session.emit('homey_login_result', { ok: false, error: msg }).catch(() => {});
        },
      });

      return { started: true };
    });

    session.setHandler('submit_homey_login_code', async ({ code }) => {
      const clean = String(code || '').trim();
      if (!clean) {
        throw new Error(opts.t('errors.missingLoginCode'));
      }
      if (!activeLoginHandle) {
        throw new Error(opts.t('errors.noActiveLoginSession'));
      }
      activeLoginHandle.submitCode(clean);
      return { ok: true };
    });

    session.setHandler('cancel_homey_login', async () => {
      cancelActive();
      return { ok: true };
    });

    session.setHandler('list_homeys', async () => {
      const cfg = await opts.getSshConfig();
      if (!cfg.host || !cfg.privateKey) {
        throw new Error(opts.t('errors.sshNotConfigured'));
      }
      const ssh = new SshClient(cfg);
      const { homeys, selectedHomey } = await ssh.resolveHomeySelection(opts.homeyId, {
        forcePreferred: false,
        onLog: emitLog,
      });
      return {
        ok: true,
        homeys,
        selectedHomey,
        currentHomeyId: opts.homeyId || '',
      };
    });

    session.setHandler('select_homey', async ({ homeyId }) => {
      const targetId = String(homeyId || '').trim();
      if (!targetId) {
        throw new Error(opts.t('errors.missingHomeySelection'));
      }
      const cfg = await opts.getSshConfig();
      if (!cfg.host || !cfg.privateKey) {
        throw new Error(opts.t('errors.sshNotConfigured'));
      }
      const ssh = new SshClient(cfg);
      emitLog(opts.t('logs.selectingHomey', { id: targetId }), 'info');
      const ok = await ssh.selectHomeyById(targetId);
      if (!ok) {
        throw new Error(opts.t('errors.selectHomeyFailed', { id: targetId }));
      }
      const selectedHomey = await ssh.getSelectedHomey().catch(() => ({ id: targetId, name: targetId }));
      if (typeof opts.onLoggedIn === 'function') {
        await opts.onLoggedIn({ selectedHomey }).catch(() => {});
      }
      emitLog(opts.t('logs.homeySelected', { name: (selectedHomey && selectedHomey.name) || targetId }), 'success');
      return { ok: true, selectedHomey };
    });

    session.setHandler('disconnect', async () => {
      cancelActive();
    });
  }

  async onPair(session) {
    const lang = this.getLanguage();
    const t = i18n.forLanguage(lang);
    const [lanIp, homeyId] = await Promise.all([
      this.detectHomeyLanIp(),
      this.detectHomeyId(),
    ]);
    const defaultHost = lanIp || '';

    const pairState = {
      mode: 'ssh',
      lanIp,
      homeyId,
      sshHost: defaultHost,
      displayHost: defaultHost,
      sshPort: DEFAULT_SSH_PORT,
      sshUsername: DEFAULT_SSH_USER,
      sshPrivateKey: '',
      sshPublicKey: '',
      dockerUrl: '',
      dockerToken: '',
      defaultAppsUrl: DEFAULT_APPS_URL,
      verifiedInfo: null,
    };

    const emitLog = (message, level = 'info') => {
      session.emit('pair_log', { message, level }).catch(() => {});
    };

    this.registerInteractiveHomeyLoginHandlers(session, {
      getSshConfig: async () => ({
        host: pairState.sshHost,
        port: pairState.sshPort,
        username: pairState.sshUsername,
        privateKey: pairState.sshPrivateKey,
      }),
      homeyId,
      t,
      logEvent: 'pair_log',
      onLoggedIn: async (info) => {
        pairState.verifiedInfo = info;
      },
    });

    session.setHandler('get_pair_context', async () => ({
      lang,
      translations: i18n.getTranslations(lang),
      detectedLanIp: lanIp,
      defaultAppsUrl: pairState.defaultAppsUrl,
      dockerComposeTemplate: DOCKER_COMPOSE_TEMPLATE,
      pairState: {
        mode: pairState.mode,
        sshHost: pairState.sshHost,
        displayHost: pairState.displayHost || pairState.sshHost,
        sshPort: pairState.sshPort,
        sshUsername: pairState.sshUsername,
        dockerUrl: pairState.dockerUrl,
        defaultAppsUrl: pairState.defaultAppsUrl,
      },
    }));

    // Step 1: Choose internal Homey Pro SSH or external Docker server
    session.setHandler('select_mode', async ({ mode }) => {
      pairState.mode = mode === 'docker' ? 'docker' : 'ssh';
      await session.showView(pairState.mode === 'docker' ? 'docker_setup' : 'ssh_wait');
      return { ok: true, mode: pairState.mode };
    });

    session.setHandler('go_back_mode', async () => {
      await session.showView('select_mode');
      return { ok: true };
    });

    session.setHandler('go_back_ssh_wait', async () => {
      await session.showView('ssh_wait');
      return { ok: true };
    });

    // Step 2: Single poll check called automatically every 10 seconds from ssh_wait.html
    session.setHandler('ssh_poll_once', async ({ host, port, username }) => {
      const requestedHost = extractLanHost(host || pairState.sshHost || defaultHost);
      const cleanPort = Number(port) || DEFAULT_SSH_PORT;
      const cleanUser = (username || pairState.sshUsername || DEFAULT_SSH_USER).trim() || DEFAULT_SSH_USER;

      if (!requestedHost) {
        return { open: false, error: t('errors.missingHost') };
      }
      if (isLoopbackHost(requestedHost)) {
        return { open: false, error: t('errors.loopbackNotAllowed') };
      }

      pairState.sshPort = cleanPort;
      pairState.sshUsername = cleanUser;

      const probe = await checkSshPortOnce(requestedHost, cleanPort, 3000);
      if (probe.open) {
        pairState.sshHost = requestedHost;
        pairState.displayHost = requestedHost;
        await session.showView('ssh_login');
        return {
          open: true,
          host: requestedHost,
          displayHost: requestedHost,
          port: cleanPort,
          banner: probe.banner,
        };
      }

      return {
        open: false,
        host: requestedHost,
        port: cleanPort,
        error: probe.error || '',
      };
    });

    let bootstrapRunning = false;

    const emitResult = (payload) => {
      session.emit('pair_setup_result', payload).catch(() => {});
    };

    // Step 3: Start login + setup asynchronously so Homey's 30s emit RPC timeout is never exceeded
    session.setHandler('ssh_login_and_bootstrap', async ({ password, autoAttempt, defaultAppsUrl }) => {
      if (bootstrapRunning) {
        return { started: true, alreadyRunning: true };
      }

      const cleanHost = extractLanHost(pairState.sshHost || defaultHost);
      const cleanPort = Number(pairState.sshPort) || DEFAULT_SSH_PORT;
      const cleanUser = (pairState.sshUsername || DEFAULT_SSH_USER).trim() || DEFAULT_SSH_USER;
      const cleanDefaultUrl = (defaultAppsUrl || pairState.defaultAppsUrl || DEFAULT_APPS_URL).trim();
      const rawPassword = typeof password === 'string' ? password : '';

      if (!cleanHost) {
        return { started: false, error: t('errors.missingHost') };
      }
      if (isLoopbackHost(cleanHost)) {
        return { started: false, error: t('errors.loopbackNotAllowed') };
      }

      pairState.defaultAppsUrl = cleanDefaultUrl;
      bootstrapRunning = true;

      (async () => {
        try {
          const ssh = new SshClient({
            host: cleanHost,
            port: cleanPort,
            username: cleanUser,
            privateKey: pairState.sshPrivateKey || '',
          });

          if (!pairState.sshPrivateKey) {
            emitLog(t('logs.installingKey'), 'info');
            let keyPair;
            try {
              keyPair = await ssh.setupKeyAuth(rawPassword, { onLog: emitLog });
            } catch (err) {
              const msg = (err && err.message) || String(err);
              if (msg === 'PASSWORD_CHANGE_REQUIRED') {
                emitResult({
                  ok: false,
                  needsPassword: true,
                  passwordChangeRequired: true,
                  autoAttempt: Boolean(autoAttempt),
                  error: t('pair.sshLogin.chooseInitialPassword'),
                });
                return;
              }
              const isAuthError = /auth|password|permission denied|All configured authentication methods failed|too short|too simple|rejected/i.test(msg);
              if (isAuthError) {
                emitResult({
                  ok: false,
                  needsPassword: true,
                  passwordChangeRequired: false,
                  autoAttempt: Boolean(autoAttempt),
                  error: autoAttempt
                    ? t('pair.sshLogin.autoLoginNeedsPassword')
                    : t('errors.sshWrongPassword', { error: msg }),
                });
                return;
              }
              emitResult({
                ok: false,
                needsPassword: false,
                error: t('errors.sshAuthFailed', { error: msg }),
              });
              return;
            }

            pairState.sshPrivateKey = keyPair.privateKey;
            pairState.sshPublicKey = keyPair.publicKey;
            emitLog(t('logs.keyInstalled'), 'success');
          }

          emitLog(t('logs.runningSetup'), 'info');
          try {
            await ssh.uploadAndRunSetup({
              defaultAppsUrl: cleanDefaultUrl,
              onLog: (line, level) => emitLog(line, level),
            });
          } catch (err) {
            emitResult({
              ok: false,
              needsPassword: false,
              error: t('errors.setupFailed', { error: err.message }),
            });
            return;
          }

          emitLog(t('logs.setupCompleted'), 'success');
          emitLog(t('logs.verifyingCli'), 'info');

          const info = await ssh.verifyEnvironment();
          let homeys = [];
          if (info.loggedIn) {
            const resolved = await ssh.resolveHomeySelection(homeyId, {
              forcePreferred: false,
              onLog: emitLog,
            });
            homeys = resolved.homeys;
            if (resolved.selectedHomey) {
              info.selectedHomey = resolved.selectedHomey;
            }
          }
          pairState.verifiedInfo = info;
          emitLog(t('logs.verifiedCli', {
            node: info.nodeVersion,
            homey: info.homeyVersion,
          }), 'success');

          emitResult({
            ok: true,
            host: cleanHost,
            displayHost: pairState.displayHost || cleanHost,
            username: cleanUser,
            port: cleanPort,
            info,
            homeys,
            selectedHomey: info.selectedHomey || null,
            currentHomeyId: homeyId || '',
          });
        } catch (err) {
          emitResult({
            ok: false,
            needsPassword: false,
            error: (err && err.message) || String(err),
          });
        } finally {
          bootstrapRunning = false;
        }
      })();

      return { started: true };
    });

    session.setHandler('ssh_verify', async () => {
      if (!pairState.sshPrivateKey) {
        throw new Error(t('errors.sshNotConfigured'));
      }
      emitLog(t('logs.verifyingCli'), 'info');
      const ssh = new SshClient({
        host: pairState.sshHost,
        port: pairState.sshPort,
        username: pairState.sshUsername,
        privateKey: pairState.sshPrivateKey,
      });

      const info = await ssh.verifyEnvironment();
      let homeys = [];
      if (info.loggedIn) {
        const resolved = await ssh.resolveHomeySelection(homeyId, {
          forcePreferred: false,
          onLog: emitLog,
        });
        homeys = resolved.homeys;
        if (resolved.selectedHomey) {
          info.selectedHomey = resolved.selectedHomey;
        }
      }
      pairState.verifiedInfo = info;
      emitLog(t('logs.verifiedCli', {
        node: info.nodeVersion,
        homey: info.homeyVersion,
      }), 'success');

      return { ok: true, info, homeys, selectedHomey: info.selectedHomey || null, currentHomeyId: homeyId || '' };
    });

    session.setHandler('docker_test', async ({ url, token, defaultAppsUrl }) => {
      const cleanUrl = (url || '').trim().replace(/\/+$/, '');
      if (!cleanUrl) {
        throw new Error(t('errors.missingDockerUrl'));
      }
      pairState.dockerUrl = cleanUrl;
      pairState.dockerToken = (token || '').trim();
      if (defaultAppsUrl && defaultAppsUrl.trim()) {
        pairState.defaultAppsUrl = defaultAppsUrl.trim();
      }

      const client = new DockerClient({
        url: pairState.dockerUrl,
        token: pairState.dockerToken,
      });

      try {
        const info = await client.verifyEnvironment();
        pairState.verifiedInfo = info;
        return { ok: true, info };
      } catch (err) {
        throw new Error(t('errors.dockerUnreachable', { error: err.message }));
      }
    });

    session.setHandler('proceed_to_list', async () => {
      await session.showView('list_devices');
      return { ok: true };
    });

    session.setHandler('list_devices', async () => {
      const webHost = lanIp || pairState.sshHost || '<homey-lan-ip>';
      const suffix = pairState.mode === 'docker' ? 'Docker' : 'SSH';

      return [
        {
          name: `${t('app.name')} (${suffix})`,
          data: {
            id: `obtainium-manager-${pairState.mode}`,
          },
          settings: {
            backend_mode: pairState.mode,
            ssh_host: pairState.mode === 'ssh' ? pairState.sshHost : '',
            ssh_port: pairState.sshPort || DEFAULT_SSH_PORT,
            ssh_username: pairState.sshUsername || DEFAULT_SSH_USER,
            docker_url: pairState.mode === 'docker' ? pairState.dockerUrl : '',
            docker_token: pairState.mode === 'docker' ? pairState.dockerToken : '',
            default_apps_url: pairState.defaultAppsUrl || DEFAULT_APPS_URL,
            github_token: '',
            check_schedule_mode: 'daily_window',
            check_window_start_hour: 2,
            check_window_end_hour: 6,
            check_interval_minutes: 1440,
            default_list_refresh_hours: 24,
            http_enabled: true,
            http_port: 8088,
            http_token: '',
            webui_url_info: `http://${webHost}:8088`,
          },
          store: {
            sshPrivateKey: pairState.sshPrivateKey || '',
            sshPublicKey: pairState.sshPublicKey || '',
            defaultApps: [],
            customApps: [],
            installedApps: {},
            remoteStatus: {},
            knownRepoIds: [],
            notifiedUpdates: {},
            lastUpdatesCount: 0,
            lastCheck: '',
          },
        },
      ];
    });
  }

  /**
   * Device Repair flow: zero-terminal SSH initial-password/key repair, setup.sh re-run,
   * and interactive in-app `homey login` + automatic `homey select`.
   */
  async onRepair(session, device) {
    const lang = this.getLanguage();
    const t = i18n.forLanguage(lang);
    const [lanIp, homeyId] = await Promise.all([
      this.detectHomeyLanIp(),
      this.detectHomeyId(),
    ]);

    const getDeviceSshConfig = async () => {
      const s = device.getSettings() || {};
      const host = extractLanHost(s.ssh_host || '') || lanIp;
      const port = Number(s.ssh_port) || DEFAULT_SSH_PORT;
      const username = (s.ssh_username || DEFAULT_SSH_USER).trim() || DEFAULT_SSH_USER;
      const privateKey = (await device.getStoreValue('sshPrivateKey')) || '';
      return { host, port, username, privateKey, defaultAppsUrl: s.default_apps_url || DEFAULT_APPS_URL };
    };

    const emitLog = (message, level = 'info') => {
      session.emit('repair_log', { message, level }).catch(() => {});
    };

    this.registerInteractiveHomeyLoginHandlers(session, {
      getSshConfig: getDeviceSshConfig,
      homeyId,
      t,
      logEvent: 'repair_log',
      onLoggedIn: async () => {
        if (device.appManager) {
          await device.appManager.checkBackendHealth();
        }
      },
    });

    // Return static/local context IMMEDIATELY (<50ms) so the Repair UI always renders instantly
    session.setHandler('get_repair_context', async () => {
      const s = device.getSettings() || {};
      const mode = s.backend_mode === 'docker' ? 'docker' : 'ssh';
      const cfg = await getDeviceSshConfig();

      return {
        lang,
        translations: i18n.getTranslations(lang),
        mode,
        sshHost: cfg.host,
        sshPort: cfg.port,
        sshUsername: cfg.username,
        hasSshKey: Boolean(cfg.privateKey),
        currentHomeyId: homeyId || '',
      };
    });

    // Probe SSH/Docker status asynchronously so slow/offline SSH never blocks or times out the UI
    let statusCheckRunning = false;
    session.setHandler('refresh_repair_status', async () => {
      if (statusCheckRunning) {
        return { started: true, alreadyRunning: true };
      }
      statusCheckRunning = true;

      (async () => {
        try {
          const s = device.getSettings() || {};
          const mode = s.backend_mode === 'docker' ? 'docker' : 'ssh';
          const cfg = await getDeviceSshConfig();

          let status = {
            online: false,
            nodeVersion: '',
            homeyVersion: '',
            loggedIn: false,
            user: '',
            selectedHomey: null,
            error: '',
          };
          let homeys = [];

          if (mode === 'ssh' && cfg.host && cfg.privateKey) {
            try {
              const ssh = new SshClient(cfg);
              const info = await ssh.verifyEnvironment();
              status = { ...status, ...info };
              if (info.loggedIn) {
                const resolved = await ssh.resolveHomeySelection(homeyId, { forcePreferred: false });
                homeys = resolved.homeys;
                if (resolved.selectedHomey) {
                  status.selectedHomey = resolved.selectedHomey;
                }
              }
            } catch (err) {
              status.error = (err && err.message) || String(err);
            }
          } else if (mode === 'docker' && s.docker_url) {
            try {
              const docker = new DockerClient({ url: s.docker_url, token: s.docker_token || '' });
              const info = await docker.verifyEnvironment();
              status = { ...status, ...info };
            } catch (err) {
              status.error = (err && err.message) || String(err);
            }
          }

          session.emit('repair_status_update', {
            status,
            homeys,
            currentHomeyId: homeyId || '',
          }).catch(() => {});
        } finally {
          statusCheckRunning = false;
        }
      })();

      return { started: true };
    });

    let repairRunning = false;

    session.setHandler('repair_ssh_setup', async ({ host, port, username, password, runSetup }) => {
      if (repairRunning) {
        return { started: true, alreadyRunning: true };
      }

      const cfg = await getDeviceSshConfig();
      const cleanHost = extractLanHost(host || cfg.host || lanIp);
      const cleanPort = Number(port) || cfg.port || DEFAULT_SSH_PORT;
      const cleanUser = (username || cfg.username || DEFAULT_SSH_USER).trim() || DEFAULT_SSH_USER;
      const rawPassword = typeof password === 'string' ? password : '';

      if (!cleanHost) return { started: false, error: t('errors.missingHost') };
      if (isLoopbackHost(cleanHost)) return { started: false, error: t('errors.loopbackNotAllowed') };

      repairRunning = true;

      (async () => {
        try {
          const ssh = new SshClient({
            host: cleanHost,
            port: cleanPort,
            username: cleanUser,
            privateKey: cfg.privateKey || '',
          });

          // Install/rotate SSH key when password is provided OR no key is stored yet
          if (rawPassword || !cfg.privateKey) {
            emitLog(t('logs.installingKey'), 'info');
            try {
              const keyPair = await ssh.setupKeyAuth(rawPassword, { onLog: emitLog });
              await device.setStoreValue('sshPrivateKey', keyPair.privateKey);
              await device.setStoreValue('sshPublicKey', keyPair.publicKey);
              await device.setSettings({
                ssh_host: cleanHost,
                ssh_port: cleanPort,
                ssh_username: cleanUser,
              });
              emitLog(t('logs.keyInstalled'), 'success');
            } catch (err) {
              const msg = (err && err.message) || String(err);
              const friendly = msg === 'PASSWORD_CHANGE_REQUIRED'
                ? t('pair.sshLogin.chooseInitialPassword')
                : t('errors.sshWrongPassword', { error: msg });
              emitLog(friendly, 'error');
              session.emit('repair_setup_result', { ok: false, needsPassword: true, error: friendly }).catch(() => {});
              return;
            }
          }

          if (runSetup !== false) {
            emitLog(t('logs.runningSetup'), 'info');
            await ssh.uploadAndRunSetup({
              defaultAppsUrl: cfg.defaultAppsUrl,
              onLog: (line, level) => emitLog(line, level),
            });
            emitLog(t('logs.setupCompleted'), 'success');
          }

          emitLog(t('logs.verifyingCli'), 'info');
          const info = await ssh.verifyEnvironment();
          let homeys = [];
          if (info.loggedIn) {
            const resolved = await ssh.resolveHomeySelection(homeyId, {
              forcePreferred: false,
              onLog: emitLog,
            });
            homeys = resolved.homeys;
            if (resolved.selectedHomey) {
              info.selectedHomey = resolved.selectedHomey;
            }
          }
          if (device.appManager) {
            await device.appManager.checkBackendHealth();
          }
          emitLog(t('logs.verifiedCli', { node: info.nodeVersion, homey: info.homeyVersion }), 'success');
          session.emit('repair_setup_result', {
            ok: true,
            info,
            homeys,
            selectedHomey: info.selectedHomey || null,
            currentHomeyId: homeyId || '',
          }).catch(() => {});
        } catch (err) {
          const msg = (err && err.message) || String(err);
          emitLog(msg, 'error');
          session.emit('repair_setup_result', { ok: false, error: msg }).catch(() => {});
        } finally {
          repairRunning = false;
        }
      })();

      return { started: true };
    });
  }
}

module.exports = UpdaterDriver;
