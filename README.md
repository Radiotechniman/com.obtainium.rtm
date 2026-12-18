# Obtainium for Homey

A **Homey SDK v3** app for **Homey Pro (2023, 2026 & Pro Mini)** and **Homey Self-Hosted Server**: install and update Homey apps directly from GitHub repositories outside the official Homey App Store.

> [!NOTE]
> **Disclaimer:** This is an independent project and is **not affiliated with, endorsed by, or in any way part of the Obtainium Android app**. It simply offers similar direct-from-GitHub app installation and update management, built exclusively for Homey.

> [!WARNING]
> **App Store Overwrite Warning:** Installing a GitHub app with the **same App ID** as an official Homey App Store app **overwrites the Store version** and **stops automatic App Store updates** for that app. To return to official Store updates later, reinstall the app from the Homey App Store.

---

## Features

- **Two supported installation backends:**
  1. **Local Homey Pro SSH Sandbox (`Experiments → SSH`)** — connects over LAN via `ssh2` to Homey Pro's built-in Debian sandbox (no external server or Docker-in-Docker needed).
  2. **External Docker Companion Server** — ideal for **Homey Self-Hosted Server** or users who prefer running the Homey CLI on a NAS / Raspberry Pi.
- **Two separated repository lists:**
  - `default_apps.json`: periodically fetched from a configurable GitHub raw URL.
  - `custom_apps.json`: stored locally so refreshing the default list never overwrites custom repositories.
- **Automatic GitHub update detection:** checks `releases/latest`, tags, or branch commits + `app.json` version (with optional GitHub Personal Access Token for 5,000 req/hr).
- **Built-in HTTP Server & Single-File Web UI:** fast, zero-framework HTML/CSS/JS dashboard on port `8088` (configurable) with optional Bearer token / password protection and live SSE install logs.
- **Full Homey Capabilities & Flow Cards:** automate notifications, update checks, and one-click or scheduled updates.
- **Multilingual (i18n):** English (`en`) and Dutch (`nl`) built in, shared between Homey and the Web UI, and trivial to extend.

---

## Project Structure

```text
homey-obtainium/
├── app.js                     # Homey SDK v3 App entry & Flow card registration
├── app.json                   # Complete Homey SDK v3 manifest (capabilities, flows, driver, settings)
├── default_apps.json          # Example developer-maintained default repository catalog
├── locales/
│   ├── en.json                # English translations (Homey + pairing + Web UI)
│   └── nl.json                # Dutch translations (Homey + pairing + Web UI)
├── lib/
│   ├── i18n.js                # Shared translator t(key, params) with automatic 'en' fallback
│   ├── github.js              # GitHub API client, version comparison & default_apps.json parser
│   ├── ssh-client.js          # ssh2 client, Ed25519 keygen, port-22 polling & remote install
│   ├── docker-client.js       # HTTP client for the external Docker companion server
│   ├── app-manager.js         # Core state, update diffing, capabilities & flow triggers
│   ├── http-server.js         # Lightweight Node http server + JSON API + SSE log streaming
│   ├── webui.html             # Dependency-free single-file Web UI
│   └── setup.sh               # Debian sandbox bootstrap script (git, curl, node/npm, homey CLI)
├── drivers/updater/
│   ├── driver.js              # Pairing wizard backend (SSH & Docker routes)
│   ├── device.js              # Manager device lifecycle, timers & Flow bridge
│   └── pair/                  # Custom pairing screens (select_mode, ssh_wait, ssh_login, docker_setup)
├── docker/                    # Optional companion Docker runner for Self-Hosted Server / NAS
│   ├── Dockerfile
│   ├── docker-compose.yml
│   └── server.js
└── test/                      # Node built-in test suite
```

---

## Option 1: Homey Pro SSH Sandbox Setup (2023 / 2026 / Pro Mini)

1. Install this app onto Homey Pro once via `homey app install` (or via Community Store / CLI).
2. Add a new device in Homey: **Devices → + → Obtainium for Homey → GitHub App Manager**.
3. **Step 1 — Choose backend:** select **Homey Pro SSH Sandbox**.
4. **Step 2 — Enable SSH (auto-polling every 10 seconds):**
   - The wizard automatically detects your Homey Pro's LAN IP (`homey.cloud.getLocalAddress()`, port stripped) and displays a copyable `homey@<ip>` text field (port `22`, never `127.0.0.1`).
   - Open **Settings → Experiments** on Homey Pro and enable **SSH**.
   - While Homey downloads and starts the SSH container, the wizard automatically checks port `22` every **10 seconds** and advances to Step 3 the moment SSH is reachable.
5. **Step 3 — Zero-Terminal SSH Login, Setup & Homey CLI Login:**
   - As soon as port `22` is detected, Obtainium immediately attempts an automatic initial login.
   - If your fresh SSH sandbox requires choosing an initial password (or if you already set an SSH password earlier), simply enter a password right in the Homey UI — Obtainium handles the interactive PTY initial password change automatically (zero terminal needed!), installs an Ed25519 SSH key in `~/.ssh/authorized_keys`, and discards the password.
   - Obtainium uploads and runs `lib/setup.sh` inside the SSH container following Athom's official SSH Experiment guide (installs `git`, `libatomic1`, Node.js LTS via **NVM**, and the `homey` CLI via `npm install --global homey`), downloads `default_apps.json`, and creates `custom_apps.json` if missing.
   - **One-time Homey CLI Login (in-app, no terminal needed):** click **Sign In with Athom Account**, open the Athom login link, paste the returned authorization code into Homey, and Obtainium completes `homey login` and automatically runs `homey select --id <your-homey-id>`.
   - You can also re-run SSH password/key repair, `setup.sh`, or Homey CLI login at any time via **Device Settings → Maintenance → Repair**.

---

## Option 2: External Docker Server (Homey Self-Hosted Server / NAS)

If you run **Homey Self-Hosted Server** (which does not include Homey Pro's SSH experiment) or want builds to run on a separate machine:

### 1. Create `docker-compose.yml`

A ready-to-use setup is included in [`docker/docker-compose.yml`](./docker/docker-compose.yml):

```yaml
services:
  homey-obtainium-runner:
    build: ./docker
    container_name: homey-obtainium-runner
    restart: unless-stopped
    ports:
      - "8089:8089"
    environment:
      - PORT=8089
      - AUTH_TOKEN=change-me-to-a-strong-token
      - DATA_DIR=/data
    volumes:
      - ./data:/data
      - ./homey-cli:/root/.athom-cli
```

### 2. Start & log in to Homey CLI once

```bash
cd docker
docker compose up -d --build
docker exec -it homey-obtainium-runner homey login
```

### 3. Pair in Homey

Add the **GitHub App Manager** device in Homey, select **External Docker Server**, enter `http://<docker-host-ip>:8089` and your `AUTH_TOKEN`, test the connection, and finish pairing.

---

## `default_apps.json` Schema

Configure your own GitHub raw URL in the device settings (`default_apps_url`). Example:

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-17T00:00:00Z",
  "apps": [
    {
      "id": "com.obtainium.rtm",
      "name": "Obtainium for Homey",
      "repo": "Radiotechniman/com.obtainium.rtm",
      "ref": "main",
      "subpath": "",
      "runNpmInstall": true,
      "description": "Install and update Homey SDK v3 apps directly from GitHub."
    }
  ]
}
```

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Recommended | Homey App ID (e.g. `com.example.app`). Auto-detected from `app.json` on manual add if omitted. |
| `name` | `string` | Recommended | Human-readable display name. |
| `repo` | `string` | Yes | GitHub repository as `owner/repo` (or full GitHub URL when adding manually). |
| `ref` | `string` | No | Branch, tag, or release (`""` checks `releases/latest` → latest tag → default branch). |
| `subpath` | `string` | No | Optional subdirectory inside a monorepo (e.g. `apps/homey`). |
| `runNpmInstall` | `boolean` | No | Run `npm ci --omit=dev` / `npm install --omit=dev` before `homey app install` (default `true`). |

Custom apps added via the Web UI or Flow cards are stored separately in `custom_apps.json` (and the device store) and are **never overwritten** when `default_apps.json` is refreshed.

---

## Built-in Web UI & HTTP API

Once the device is added, open `http://<homey-lan-ip>:8088` in your browser (port and optional Bearer token / password are configurable in the device settings).

| Method & Endpoint | Description |
| --- | --- |
| `GET /` | Single-file HTML/CSS/JS Web UI |
| `GET /api/i18n/:lang` | Returns merged locale dictionary (with automatic fallback to `en`) |
| `GET /api/apps` | Installed apps, default list, custom list, update status & backend stats |
| `POST /api/apps/custom` | Add a custom GitHub repo (`{ repo, id?, name?, ref?, subpath?, runNpmInstall? }`) or remove one (`{ action: "remove", id }`) |
| `POST /api/install` | Install/update one app (`{ appId }`) or all pending updates (`{ all: true }`) |
| `POST /api/check` | Force update check (`{ refreshDefaultList?: true }`) or only refresh default list (`{ onlyRefreshDefaultList: true }`) |
| `GET /api/logs` | Live install logs via SSE (`Accept: text/event-stream` or `?stream=1`) or JSON polling (`?since=<id>`) |

---

## Capabilities & Flow Cards

### Capabilities (`updater` driver)
- `updates_available` (`number`) — number of installed apps with updates available
- `installed_apps_count` (`number`) — total installed apps managed by Obtainium
- `repos_count` (`number`) — total known repositories (default + custom)
- `has_updates` (`boolean`) — `true` whenever `updates_available > 0`
- `last_check` (`string`) — timestamp of last check (e.g. `17-12 11:30`)
- `backend_online` (`boolean`) — whether the SSH sandbox or Docker server is reachable

### Flow Triggers (`WHEN`)
- `repos_count_changed` — tokens: `new_count`, `old_count`, `diff`, `default_count`, `custom_count`, `added_repos`, `removed_repos`
- `update_available` — tokens: `app_name`, `app_id`, `current_version`, `latest_version`
- `updates_available_changed` — token: `updates_available`
- `install_succeeded` — tokens: `app_name`, `version`
- `install_failed` — tokens: `app_name`, `error`
- `backend_offline` — tokens: `mode` (`ssh`/`docker`), `error`

### Flow Conditions (`AND`)
- `has_updates`
- `app_is_installed` (autocomplete)
- `app_has_update` (autocomplete)
- `backend_is_online`
- `webui_is_running`

### Flow Actions (`THEN`)
- `check_updates_now`
- `check_list_updates` (`both`, `default`, or `custom`)
- `refresh_default_list`
- `install_all_updates`
- `install_or_update_app` (autocomplete)
- `add_github_repo` (`repo`, optional `ref`)
- `set_webui_server` (`on` / `off`)
- `create_backup`

---

## Adding a New Language (i18n)

All UI text (Homey pairing screens, backend logs, error messages, and the built-in Web UI) comes from `locales/<lang>.json` with automatic fallback to `locales/en.json` for any missing key.

To add a new language (e.g., German `de` or French `fr`):

1. Copy `locales/en.json` to `locales/de.json` (using the ISO 639-1 language code).
2. Translate the string values in `locales/de.json` (keep placeholders like `__name__`, `__count__`, and `__version__` intact).
3. *(Optional)* Add `"de"` entries to `app.json` for Homey's native driver/capability/flow titles.

No JavaScript or HTML changes are required — the Web UI language selector and `/api/i18n/:lang` automatically discover every `.json` file in `locales/`.

---

## Development & Testing

```bash
npm install
npm run lint
npm test
```
