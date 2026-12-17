Install and update Homey SDK v3 apps directly from GitHub repositories on your Homey Pro (2023, 2026 & Pro Mini) or Homey Self-Hosted Server.

Inspired by Obtainium on Android, Obtainium for Homey gives you a single GitHub App Manager device, a fast built-in Web UI, automatic GitHub update checks, backup & restore, and full Homey Flow support — all without needing to open a terminal.

KEY FEATURES
- Install and update Homey apps straight from GitHub (releases, tags, or specific branches such as main or sdk3).
- Zero-terminal setup for Homey Pro via the built-in SSH Experiment (automatically sets up SSH keys, NVM, Node.js, Homey CLI, Athom login, and active Homey selection right inside Pairing and Repair).
- Optional external Docker companion server mode for Homey Self-Hosted Server or NAS setups.
- Separated repository lists: a developer-maintained default catalog (default_apps.json) and your own local custom list (custom_apps.json) that is never overwritten.
- Built-in lightweight Web UI (default port 8088) with optional password/token protection, color-coded branch & tag badges, live installation logs, and Backup & Restore with live Homey verification.
- Smart update schedule: checks once per 24 hours at a randomized time between 02:00 and 06:00 by default (fully configurable to a custom window, fixed interval, or manual/Flow only).
- Full Flow support: triggers for available updates, repo list changes, install success/failure, and backend status, plus conditions and actions to automate checks and updates.

IMPORTANT WARNING
Installing a GitHub app with the same App ID as an official Homey App Store app will overwrite the App Store version and stop automatic App Store updates for that app. To return to official Store updates later, simply reinstall that app from the Homey App Store.

REQUIREMENTS
- Homey Pro (2023, 2026, or Pro Mini) with Settings -> Experiments -> SSH enabled, OR
- Homey Self-Hosted Server / NAS running the companion Docker container (see GitHub repository for docker-compose.yml).

SOURCE & SUPPORT
https://github.com/Radiotechniman/com.obtainium.rtm
