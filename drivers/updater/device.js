'use strict';

const Homey = require('homey');
const { AppManager, computeNextWindowRun, formatLastCheck } = require('../../lib/app-manager');
const { HttpServer } = require('../../lib/http-server');
const { extractLanHost, isLoopbackHost } = require('../../lib/ssh-client');
const { i18n } = require('../../lib/i18n');

class UpdaterDevice extends Homey.Device {
  async onInit() {
    this.log('UpdaterDevice initializing...');
    this.checkInterval = null;
    this.dailyCheckTimeout = null;
    this.defaultListInterval = null;

    this.appManager = new AppManager({
      storage: {
        get: (key) => Promise.resolve(this.getStoreValue(key)),
        set: (key, value) => this.setStoreValue(key, value),
      },
      getSettings: () => this.getSettings(),
      getLanguage: () => this.getLanguage(),
      getLocalAddress: () => this.homey.cloud.getLocalAddress(),
      onCapabilities: (caps) => this.applyCapabilities(caps),
      onTrigger: (triggerId, tokens) => this.fireTrigger(triggerId, tokens),
      logger: {
        log: (...args) => this.log(...args),
        error: (...args) => this.error(...args),
      },
    });

    this.httpServer = new HttpServer({
      appManager: this.appManager,
      getConfig: () => {
        const s = this.getSettings();
        return {
          enabled: s.http_enabled !== false,
          port: Number(s.http_port) || 8088,
          token: s.http_token || '',
          defaultLang: this.getLanguage(),
        };
      },
      logger: {
        log: (...args) => this.log(...args),
        error: (...args) => this.error(...args),
      },
    });

    await this.appManager.init();
    await this.startHttpServerSafe();
    await this.updateWebUiUrlSetting();
    this.setupTimers();

    // Run an initial background sync shortly after boot
    this.bootTimeout = this.homey.setTimeout(async () => {
      try {
        await this.appManager.checkForUpdates({
          refreshDefaultList: this.appManager.defaultApps.length === 0,
        });
      } catch (err) {
        this.error('Initial update check failed:', err.message);
      }
    }, 5000);

    this.log('UpdaterDevice ready');
  }

  getLanguage() {
    try {
      return i18n.normalizeLang(this.homey.i18n.getLanguage());
    } catch (_) {
      return 'en';
    }
  }

  async applyCapabilities(caps) {
    for (const [capId, value] of Object.entries(caps)) {
      if (this.hasCapability(capId)) {
        const current = this.getCapabilityValue(capId);
        if (current !== value) {
          await this.setCapabilityValue(capId, value).catch((err) => {
            this.error(`Failed setting capability ${capId}:`, err.message);
          });
        }
      }
    }
  }

  async fireTrigger(triggerId, tokens) {
    try {
      const card = this.homey.flow.getDeviceTriggerCard(triggerId);
      await card.trigger(this, tokens, {});
    } catch (err) {
      this.error(`Failed to trigger flow card ${triggerId}:`, err.message);
    }
  }

  async startHttpServerSafe() {
    try {
      await this.httpServer.start();
    } catch (err) {
      this.error('Failed to start built-in HTTP server:', err.message);
      this.appManager.addLog(`HTTP server error: ${err.message}`, 'error');
    }
  }

  async updateWebUiUrlSetting() {
    try {
      const s = this.getSettings();
      const port = Number(s.http_port) || 8088;
      let host = extractLanHost(s.ssh_host || '');
      if (!host) {
        const localAddr = await this.homey.cloud.getLocalAddress();
        host = extractLanHost(localAddr) || '<homey-lan-ip>';
      }
      const nextUrl = `http://${host}:${port}`;
      if (s.webui_url_info !== nextUrl) {
        await this.setSettings({ webui_url_info: nextUrl });
      }
    } catch (_) {
      // Non-fatal
    }
  }

  clearTimers() {
    if (this.bootTimeout) {
      this.homey.clearTimeout(this.bootTimeout);
      this.bootTimeout = null;
    }
    if (this.dailyCheckTimeout) {
      this.homey.clearTimeout(this.dailyCheckTimeout);
      this.dailyCheckTimeout = null;
    }
    if (this.checkInterval) {
      this.homey.clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
    if (this.defaultListInterval) {
      this.homey.clearInterval(this.defaultListInterval);
      this.defaultListInterval = null;
    }
  }

  scheduleNextDailyCheck() {
    if (this.dailyCheckTimeout) {
      this.homey.clearTimeout(this.dailyCheckTimeout);
      this.dailyCheckTimeout = null;
    }
    const s = this.getSettings();
    if ((s.check_schedule_mode || 'daily_window') !== 'daily_window') {
      return;
    }
    const startHour = s.check_window_start_hour !== undefined ? Number(s.check_window_start_hour) : 2;
    const endHour = s.check_window_end_hour !== undefined ? Number(s.check_window_end_hour) : 6;
    const { nextRun, delayMs } = computeNextWindowRun(new Date(), startHour, endHour);

    this.appManager.addLog(
      i18n.t('logs.nextCheckScheduled', { time: formatLastCheck(nextRun) }, this.getLanguage()),
      'info',
    );

    this.dailyCheckTimeout = this.homey.setTimeout(async () => {
      this.dailyCheckTimeout = null;
      try {
        await this.appManager.checkForUpdates({ refreshDefaultList: false });
      } catch (err) {
        this.error('Scheduled daily update check failed:', err.message);
      } finally {
        this.scheduleNextDailyCheck();
      }
    }, delayMs);
  }

  setupTimers() {
    this.clearTimers();
    const s = this.getSettings();
    const scheduleMode = s.check_schedule_mode || 'daily_window';
    const listHours = Math.max(1, Number(s.default_list_refresh_hours) || 24);

    if (scheduleMode === 'daily_window') {
      this.scheduleNextDailyCheck();
    } else if (scheduleMode === 'interval') {
      const checkMinutes = Math.max(5, Number(s.check_interval_minutes) || 1440);
      this.checkInterval = this.homey.setInterval(async () => {
        try {
          await this.appManager.checkForUpdates({ refreshDefaultList: false });
        } catch (err) {
          this.error('Scheduled update check failed:', err.message);
        }
      }, checkMinutes * 60 * 1000);
    }

    this.defaultListInterval = this.homey.setInterval(async () => {
      try {
        await this.appManager.refreshDefaultList();
      } catch (err) {
        this.error('Scheduled default_apps.json refresh failed:', err.message);
      }
    }, listHours * 60 * 60 * 1000);
  }

  async onSettings({ newSettings, changedKeys }) {
    const lang = this.getLanguage();
    if (changedKeys.includes('ssh_host') && newSettings.ssh_host) {
      const host = extractLanHost(newSettings.ssh_host);
      if (isLoopbackHost(host)) {
        throw new Error(i18n.t('errors.loopbackNotAllowed', {}, lang));
      }
    }

    // Apply settings asynchronously right after Homey commits them
    this.homey.setTimeout(async () => {
      await this.appManager.syncClientConfig();

      if (
        changedKeys.includes('http_enabled')
        || changedKeys.includes('http_port')
        || changedKeys.includes('http_token')
      ) {
        await this.startHttpServerSafe();
        await this.updateWebUiUrlSetting();
      }

      if (
        changedKeys.includes('check_schedule_mode')
        || changedKeys.includes('check_window_start_hour')
        || changedKeys.includes('check_window_end_hour')
        || changedKeys.includes('check_interval_minutes')
        || changedKeys.includes('default_list_refresh_hours')
      ) {
        this.setupTimers();
      }

      if (
        changedKeys.includes('backend_mode')
        || changedKeys.includes('ssh_host')
        || changedKeys.includes('ssh_port')
        || changedKeys.includes('ssh_username')
        || changedKeys.includes('docker_url')
        || changedKeys.includes('docker_token')
      ) {
        await this.appManager.checkBackendHealth();
      }

      if (changedKeys.includes('default_apps_url')) {
        await this.appManager.refreshDefaultList().catch((err) => {
          this.error('Default list refresh after settings change failed:', err.message);
        });
      }
    }, 300);
  }

  async onUninit() {
    this.clearTimers();
    if (this.httpServer) {
      await this.httpServer.stop();
    }
  }

  async onDeleted() {
    this.clearTimers();
    if (this.httpServer) {
      await this.httpServer.stop();
    }
  }

  // --- Methods invoked by Homey Flow cards ---

  hasUpdates() {
    return Boolean(this.getCapabilityValue('has_updates'));
  }

  isAppInstalled(appId) {
    return this.appManager.isAppInstalled(appId);
  }

  doesAppHaveUpdate(appId) {
    return this.appManager.doesAppHaveUpdate(appId);
  }

  isBackendOnline() {
    return Boolean(this.getCapabilityValue('backend_online'));
  }

  isWebUiRunning() {
    return Boolean(this.httpServer && this.httpServer.server && this.httpServer.server.listening);
  }

  async setWebUiEnabled(enabled) {
    const next = Boolean(enabled);
    const current = this.getSettings().http_enabled !== false;
    if (current !== next) {
      await this.setSettings({ http_enabled: next });
    }
    if (next) {
      await this.startHttpServerSafe();
      await this.updateWebUiUrlSetting();
      this.appManager.addLog(
        i18n.t('logs.webUiStarted', { port: this.httpServer.listeningPort || this.getSettings().http_port || 8088 }, this.getLanguage()),
        'info',
      );
    } else {
      await this.httpServer.stop();
      this.appManager.addLog(
        i18n.t('logs.webUiStopped', {}, this.getLanguage()),
        'info',
      );
    }
    return this.isWebUiRunning();
  }

  getAutocompleteApps(query) {
    return this.appManager.getAutocompleteApps(query);
  }

  async checkUpdatesNow() {
    return this.appManager.checkForUpdates({ refreshDefaultList: false, scope: 'both' });
  }

  async checkListUpdates(list = 'both') {
    const scope = list === 'default' || list === 'custom' ? list : 'both';
    return this.appManager.checkForUpdates({
      refreshDefaultList: scope !== 'custom',
      scope,
    });
  }

  async createBackup() {
    return this.appManager.createBackup();
  }

  async refreshDefaultList() {
    return this.appManager.refreshDefaultList();
  }

  async installAllUpdates() {
    return this.appManager.installAllUpdates();
  }

  async installOrUpdateApp(appId) {
    return this.appManager.installApp(appId);
  }

  async addGithubRepo(repo, ref) {
    return this.appManager.addCustomRepo({ repo, ref });
  }
}

module.exports = UpdaterDevice;
