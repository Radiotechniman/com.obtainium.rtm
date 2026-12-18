'use strict';

const Homey = require('homey');

class ObtainiumApp extends Homey.App {
  async onInit() {
    this.log('Obtainium for Homey is initializing...');
    this.registerFlowCards();
    this.log('Obtainium for Homey initialized.');
  }

  registerFlowCards() {
    // --- Conditions (AND) ---
    this.homey.flow.getConditionCard('has_updates')
      .registerRunListener(async (args) => {
        return args.device.hasUpdates();
      });

    const appInstalledCard = this.homey.flow.getConditionCard('app_is_installed');
    appInstalledCard.registerRunListener(async (args) => {
      return args.device.isAppInstalled(args.app.id);
    });
    appInstalledCard.registerArgumentAutocompleteListener('app', async (query, args) => {
      return args.device.getAutocompleteApps(query);
    });

    const appHasUpdateCard = this.homey.flow.getConditionCard('app_has_update');
    appHasUpdateCard.registerRunListener(async (args) => {
      return args.device.doesAppHaveUpdate(args.app.id);
    });
    appHasUpdateCard.registerArgumentAutocompleteListener('app', async (query, args) => {
      return args.device.getAutocompleteApps(query);
    });

    this.homey.flow.getConditionCard('backend_is_online')
      .registerRunListener(async (args) => {
        return args.device.isBackendOnline();
      });

    this.homey.flow.getConditionCard('webui_is_running')
      .registerRunListener(async (args) => {
        return args.device.isWebUiRunning();
      });

    // --- Actions (THEN) ---
    this.homey.flow.getActionCard('check_updates_now')
      .registerRunListener(async (args) => {
        await args.device.checkUpdatesNow();
        return true;
      });

    this.homey.flow.getActionCard('refresh_default_list')
      .registerRunListener(async (args) => {
        await args.device.refreshDefaultList();
        return true;
      });

    this.homey.flow.getActionCard('install_all_updates')
      .registerRunListener(async (args) => {
        await args.device.installAllUpdates();
        return true;
      });

    const installSpecificCard = this.homey.flow.getActionCard('install_or_update_app');
    installSpecificCard.registerRunListener(async (args) => {
      await args.device.installOrUpdateApp(args.app.id);
      return true;
    });
    installSpecificCard.registerArgumentAutocompleteListener('app', async (query, args) => {
      return args.device.getAutocompleteApps(query);
    });

    this.homey.flow.getActionCard('add_github_repo')
      .registerRunListener(async (args) => {
        await args.device.addGithubRepo(args.repo, args.ref || '');
        return true;
      });

    this.homey.flow.getActionCard('set_webui_server')
      .registerRunListener(async (args) => {
        await args.device.setWebUiEnabled(args.state === 'on');
        return true;
      });

    this.homey.flow.getActionCard('check_list_updates')
      .registerRunListener(async (args) => {
        await args.device.checkListUpdates(args.list || 'both');
        return true;
      });

    this.homey.flow.getActionCard('create_backup')
      .registerRunListener(async (args) => {
        await args.device.createBackup();
        return true;
      });
  }
}

module.exports = ObtainiumApp;
