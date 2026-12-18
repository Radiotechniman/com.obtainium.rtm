'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { Client, utils: sshUtils } = require('ssh2');

const DEFAULT_SSH_PORT = 22;
const DEFAULT_SSH_USER = 'homey';
const REMOTE_WORK_DIR = '$HOME/homey-obtainium';
const REMOTE_PATH_EXPORT = 'export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"; export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"';

/**
 * Extract JSON payload from Homey CLI `--json` output (ignoring any surrounding notices or ANSI codes).
 *
 * @param {string} stdout
 * @returns {any}
 */
function parseJsonFromCliOutput(stdout) {
  const clean = stripAnsi(stdout || '').trim();
  if (!clean) return null;
  try {
    return JSON.parse(clean);
  } catch (_) {
    // Find first JSON array or object block
    const arrStart = clean.indexOf('[');
    const arrEnd = clean.lastIndexOf(']');
    if (arrStart !== -1 && arrEnd > arrStart) {
      try {
        return JSON.parse(clean.slice(arrStart, arrEnd + 1));
      } catch (_) {}
    }
    const objStart = clean.indexOf('{');
    const objEnd = clean.lastIndexOf('}');
    if (objStart !== -1 && objEnd > objStart) {
      try {
        return JSON.parse(clean.slice(objStart, objEnd + 1));
      } catch (_) {}
    }
    return null;
  }
}

/**
 * Strip ANSI escape sequences from remote CLI output for clean logs.
 *
 * @param {string} text
 * @returns {string}
 */
function stripAnsi(text) {
  return String(text || '').replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
}

/**
 * Build the default Homey Pro SSH mDNS hostname from a Homey ID.
 *
 * @param {string} homeyId
 * @returns {string}
 */
function buildHomeyMdnsHost(homeyId) {
  if (!homeyId || typeof homeyId !== 'string') return '';
  const clean = homeyId.trim().replace(/^homey-/i, '').replace(/\.local$/i, '');
  if (!clean) return '';
  return `homey-${clean}.local`;
}

/**
 * Extract the host/IP from Homey's `homey.cloud.getLocalAddress()` string,
 * stripping any protocol or port suffix (e.g. "192.168.1.50:4859" -> "192.168.1.50").
 *
 * @param {string} localAddress
 * @returns {string}
 */
function extractLanHost(localAddress) {
  if (!localAddress || typeof localAddress !== 'string') return '';
  let trimmed = localAddress.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname.replace(/^\[|\]$/g, '');
    } catch (_) {
      // fall through
    }
  }
  // Bracketed IPv6 with optional port: [::1]:4859
  const ipv6Match = trimmed.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (ipv6Match) {
    return ipv6Match[1];
  }
  // IPv4 or hostname with port: 192.168.1.50:4859
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0 && trimmed.indexOf(':') === colonIdx) {
    const portPart = trimmed.slice(colonIdx + 1);
    if (/^\d+$/.test(portPart)) {
      return trimmed.slice(0, colonIdx);
    }
  }
  return trimmed;
}

/**
 * Check whether a host refers to loopback / localhost, which must not be used
 * from inside the Homey app container due to container isolation.
 *
 * @param {string} host
 * @returns {boolean}
 */
function isLoopbackHost(host) {
  if (!host || typeof host !== 'string') return false;
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost'
    || h === '::1'
    || h === '0.0.0.0'
    || h.startsWith('127.')
    || h === '::ffff:127.0.0.1'
  );
}

/**
 * Safely single-quote a string for POSIX bash commands.
 *
 * @param {string} value
 * @returns {string}
 */
function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Convert an arbitrary app ID or repo name into a safe filesystem directory slug.
 *
 * @param {string} value
 * @returns {string}
 */
function sanitizeDirName(value) {
  return String(value || 'app').replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^\.+/, '_');
}

/**
 * Validate a relative subpath inside a repo (prevent path traversal).
 *
 * @param {string} subpath
 * @returns {string}
 */
function sanitizeSubpath(subpath) {
  if (!subpath || typeof subpath !== 'string') return '';
  const cleaned = subpath.trim().replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';
  const segments = cleaned.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) {
    throw new Error(`Invalid subpath: ${subpath}`);
  }
  return segments.join('/');
}

/**
 * Generate a local Ed25519 SSH key pair in OpenSSH format using ssh2.
 * Returns OpenSSH public key string (for ~/.ssh/authorized_keys) and OpenSSH PEM private key (for ssh2).
 *
 * @param {string} [comment]
 * @returns {{ publicKey: string, privateKey: string }}
 */
function generateSshKeyPair(comment = 'obtainium-for-homey') {
  const { public: pub, private: priv } = sshUtils.generateKeyPairSync('ed25519', { comment });
  return {
    publicKey: pub.trim(),
    privateKey: priv,
  };
}

/**
 * Single TCP probe checking whether SSH port is accepting connections and returning an SSH banner.
 *
 * @param {string} host
 * @param {number} [port]
 * @param {number} [timeoutMs]
 * @returns {Promise<{ open: boolean, banner?: string, error?: string }>}
 */
function checkSshPortOnce(host, port = DEFAULT_SSH_PORT, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    let banner = '';

    const done = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.on('connect', () => {
      // Wait briefly for SSH banner, or succeed after 500ms if port is open
      setTimeout(() => {
        done({ open: true, banner: banner.trim() || 'TCP_OPEN' });
      }, 400);
    });
    socket.on('data', (chunk) => {
      banner += chunk.toString('utf8');
      if (banner.includes('\n') || banner.startsWith('SSH-')) {
        done({ open: true, banner: banner.trim() });
      }
    });
    socket.on('timeout', () => done({ open: false, error: 'Connection timed out' }));
    socket.on('error', (err) => done({ open: false, error: err.message }));

    socket.connect(port, host);
  });
}

/**
 * Retry/polling loop waiting for Homey Pro's SSH sandbox port 22 to come online
 * (since enabling Experiments -> SSH downloads the Debian sandbox image first).
 *
 * @param {string} host
 * @param {number} [port]
 * @param {{ maxAttempts?: number, delayMs?: number, timeoutMs?: number, onProgress?: Function }} [options]
 * @returns {Promise<{ open: boolean, attempt: number, banner?: string, error?: string }>}
 */
async function waitForSshPort(host, port = DEFAULT_SSH_PORT, options = {}) {
  if (!host) throw new Error('MISSING_HOST');
  if (isLoopbackHost(host)) throw new Error('LOOPBACK_NOT_ALLOWED');

  const maxAttempts = options.maxAttempts || 12;
  const delayMs = options.delayMs || 3000;
  const timeoutMs = options.timeoutMs || 2500;
  let lastError = 'Connection refused';

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (typeof options.onProgress === 'function') {
      options.onProgress({ attempt, maxAttempts, host, port });
    }
    const probe = await checkSshPortOnce(host, port, timeoutMs);
    if (probe.open) {
      return { open: true, attempt, banner: probe.banner };
    }
    lastError = probe.error || lastError;
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  return { open: false, attempt: maxAttempts, error: lastError };
}

/**
 * Compute responses for SSH keyboard-interactive prompts (including PAM first-login password creation).
 *
 * @param {Array<{ prompt?: string }>} prompts
 * @param {string} currentPassword
 * @param {string} [newPassword]
 * @returns {string[]}
 */
function buildKeyboardInteractiveResponses(prompts, currentPassword, newPassword) {
  if (!Array.isArray(prompts) || prompts.length === 0) return [];
  const nextPwd = newPassword || currentPassword || '';
  return prompts.map((p) => {
    const text = String((p && p.prompt) || '').toLowerCase();
    if (/(new|retype|re-enter|confirm|again)/i.test(text)) {
      return nextPwd;
    }
    return currentPassword || '';
  });
}

class SshClient {
  /**
   * @param {{ host?: string, port?: number, username?: string, privateKey?: string }} [config]
   */
  constructor(config = {}) {
    this.updateConfig(config);
  }

  updateConfig(config = {}) {
    this.host = extractLanHost(config.host || '');
    this.port = Number(config.port) || DEFAULT_SSH_PORT;
    this.username = (config.username || DEFAULT_SSH_USER).trim() || DEFAULT_SSH_USER;
    this.privateKey = config.privateKey || '';
  }

  /**
   * Open an SSH connection using privateKey, password, or empty/none auth (for initial Homey Pro SSH login).
   *
   * @param {{
   *   password?: string,
   *   newPassword?: string,
   *   allowEmptyPassword?: boolean,
   *   privateKey?: string,
   *   readyTimeout?: number
   * }} [auth]
   * @returns {Promise<Client>}
   */
  connect(auth = {}) {
    return new Promise((resolve, reject) => {
      if (!this.host) {
        return reject(new Error('MISSING_HOST'));
      }
      if (isLoopbackHost(this.host)) {
        return reject(new Error('LOOPBACK_NOT_ALLOWED'));
      }

      const conn = new Client();
      const connectConfig = {
        host: this.host,
        port: this.port,
        username: this.username,
        readyTimeout: auth.readyTimeout || 20000,
        keepaliveInterval: 10000,
      };

      const hasPasswordOption = auth.password !== undefined || auth.allowEmptyPassword === true;
      const currentPassword = auth.password !== undefined ? String(auth.password) : '';
      const newPassword = auth.newPassword !== undefined ? String(auth.newPassword) : '';

      if (hasPasswordOption) {
        // Passing '' explicitly enables empty-password auth in ssh2 alongside 'none' and keyboard-interactive
        connectConfig.password = currentPassword;
        connectConfig.tryKeyboard = true;
      } else if (auth.privateKey || this.privateKey) {
        connectConfig.privateKey = auth.privateKey || this.privateKey;
      } else {
        return reject(new Error('SSH_NOT_CONFIGURED'));
      }

      let settled = false;
      conn.on('change password', (_prompt, done) => {
        done(newPassword || currentPassword || '');
      });

      conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        if (hasPasswordOption && prompts && prompts.length > 0) {
          finish(buildKeyboardInteractiveResponses(prompts, currentPassword, newPassword));
        } else {
          finish([]);
        }
      });

      conn.on('ready', () => {
        settled = true;
        resolve(conn);
      });

      conn.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      conn.connect(connectConfig);
    });
  }

  /**
   * Execute a remote command via SSH and stream stdout/stderr.
   *
   * @param {string} command
   * @param {{
   *   password?: string,
   *   newPassword?: string,
   *   allowEmptyPassword?: boolean,
   *   privateKey?: string,
   *   stdin?: string,
   *   onStdout?: (line: string) => void,
   *   onStderr?: (line: string) => void,
   *   timeoutMs?: number
   * }} [options]
   * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
   */
  async exec(command, options = {}) {
    const conn = await this.connect({
      password: options.password,
      newPassword: options.newPassword,
      allowEmptyPassword: options.allowEmptyPassword,
      privateKey: options.privateKey,
    });

    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let stdoutBuf = '';
      let stderrBuf = '';
      let timer = null;
      let finished = false;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        try {
          conn.end();
        } catch (_) {
          // ignore
        }
      };

      if (options.timeoutMs) {
        timer = setTimeout(() => {
          if (!finished) {
            finished = true;
            cleanup();
            reject(new Error(`SSH command timed out after ${options.timeoutMs}ms`));
          }
        }, options.timeoutMs);
      }

      conn.exec(command, (err, stream) => {
        if (err) {
          finished = true;
          cleanup();
          return reject(err);
        }

        const flushLines = (buf, cb) => {
          const lines = buf.split(/\r?\n/);
          const remainder = lines.pop();
          if (typeof cb === 'function') {
            for (const line of lines) {
              if (line.length > 0) cb(line);
            }
          }
          return remainder;
        };

        stream.on('data', (chunk) => {
          const text = chunk.toString('utf8');
          stdout += text;
          stdoutBuf = flushLines(stdoutBuf + text, options.onStdout);
        });

        stream.stderr.on('data', (chunk) => {
          const text = chunk.toString('utf8');
          stderr += text;
          stderrBuf = flushLines(stderrBuf + text, options.onStderr);
        });

        stream.on('close', (code) => {
          if (stdoutBuf && typeof options.onStdout === 'function') options.onStdout(stdoutBuf);
          if (stderrBuf && typeof options.onStderr === 'function') options.onStderr(stderrBuf);
          if (!finished) {
            finished = true;
            cleanup();
            resolve({
              code: typeof code === 'number' ? code : 0,
              stdout,
              stderr,
            });
          }
        });

        if (options.stdin !== undefined) {
          stream.write(options.stdin);
          stream.end();
        }
      });
    });
  }

  /**
   * Handle Homey Pro's fresh SSH sandbox where PAM forces setting an initial password
   * interactively in a PTY shell on the very first login (empty current password).
   *
   * @param {string} newPassword
   * @param {{ onLog?: (line: string, level?: string) => void }} [options]
   * @returns {Promise<boolean>}
   */
  async setInitialPasswordViaShell(newPassword, options = {}) {
    if (!newPassword) {
      throw new Error('MISSING_PASSWORD');
    }

    const conn = await this.connect({
      password: '',
      newPassword,
      allowEmptyPassword: true,
      readyTimeout: 20000,
    });

    return new Promise((resolve, reject) => {
      let finished = false;
      let buffer = '';
      let sentCurrent = false;
      let sentNew = false;
      let sentRetype = false;

      const finish = (err, ok) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try {
          conn.end();
        } catch (_) {
          // ignore
        }
        if (err) reject(err);
        else resolve(ok);
      };

      const timer = setTimeout(() => {
        finish(new Error('Timed out while setting initial SSH password'));
      }, 30000);

      conn.shell({ term: 'xterm', cols: 120, rows: 30 }, (err, stream) => {
        if (err) return finish(err);

        const handleData = (chunk) => {
          const clean = stripAnsi(chunk.toString('utf8'));
          buffer += clean;
          const tail = buffer.slice(-500);

          if (/password updated successfully|all authentication tokens updated/i.test(tail)) {
            if (options.onLog) options.onLog('Initial SSH password set successfully.', 'success');
            return finish(null, true);
          }

          if (!sentCurrent && /current.*password\s*:/i.test(tail)) {
            sentCurrent = true;
            stream.write('\n');
            return;
          }

          if (!sentNew && /(new password|enter new.*password)\s*:/i.test(tail)) {
            sentNew = true;
            stream.write(`${newPassword}\n`);
            return;
          }

          if (!sentRetype && /(retype|re-enter|confirm).*password\s*:/i.test(tail)) {
            sentRetype = true;
            stream.write(`${newPassword}\n`);
            return;
          }

          if (/(passwd:.*error|authentication token manipulation|passwords do not match|bad password|too short|too simple)/i.test(tail)) {
            const lastLine = tail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
            return finish(new Error(lastLine || 'Password rejected by SSH sandbox'));
          }

          // If we dropped straight into a normal shell without a passwd prompt, no password change was required
          if (!sentNew && /[$#]\s*$/.test(tail) && !/required to change/i.test(tail)) {
            return finish(null, false);
          }
        };

        stream.on('data', handleData);
        stream.stderr.on('data', handleData);
        stream.on('close', () => {
          if (!finished) {
            if (sentNew && sentRetype) {
              finish(null, true);
            } else {
              finish(new Error('SSH shell closed before password update completed'));
            }
          }
        });
      });
    });
  }

  /**
   * One-time initial SSH login (passwordless for fresh Homey Pro SSH containers, or with an existing/chosen password)
   * that installs a freshly generated Ed25519 public key into ~/.ssh/authorized_keys
   * and verifies key-based authentication works immediately afterwards.
   * If a fresh Homey Pro sandbox requires setting an initial password interactively via PTY,
   * and the user supplied a password, this automatically completes the PTY password setup first.
   *
   * @param {string} [password]
   * @param {{ onLog?: (line: string, level?: string) => void }} [options]
   * @returns {Promise<{ publicKey: string, privateKey: string }>}
   */
  async setupKeyAuth(password = '', options = {}) {
    const providedPassword = typeof password === 'string' ? password : '';
    const { publicKey, privateKey } = generateSshKeyPair('obtainium-for-homey');
    const pubB64 = Buffer.from(`${publicKey}\n`, 'utf8').toString('base64');

    const cmd = [
      'set -e',
      'mkdir -p "$HOME/.ssh"',
      'chmod 700 "$HOME/.ssh"',
      'touch "$HOME/.ssh/authorized_keys"',
      'chmod 600 "$HOME/.ssh/authorized_keys"',
      `KEY_LINE="$(printf '%s' ${shellEscape(pubB64)} | base64 -d)"`,
      'grep -qxF "$KEY_LINE" "$HOME/.ssh/authorized_keys" || printf "%s\\n" "$KEY_LINE" >> "$HOME/.ssh/authorized_keys"',
    ].join(' && ');

    const tryInstallKey = async (authOpts) => {
      const r = await this.exec(cmd, { ...authOpts, timeoutMs: 30000 });
      const combined = `${r.stdout}\n${r.stderr}`;
      if (/required to change your password|password has expired|passwd/i.test(combined) && r.code !== 0) {
        const err = new Error('PASSWORD_CHANGE_REQUIRED');
        err.code = 'PASSWORD_CHANGE_REQUIRED';
        throw err;
      }
      if (r.code !== 0) {
        throw new Error(r.stderr.trim() || `Failed to install SSH key (exit ${r.code})`);
      }
      return r;
    };

    if (!providedPassword) {
      // Auto-attempt without a password (never silently invents a secret password the user doesn't know)
      await tryInstallKey({ password: '', newPassword: '', allowEmptyPassword: true });
    } else {
      try {
        // 1. Existing SSH sandbox with user's password
        await tryInstallKey({ password: providedPassword, newPassword: providedPassword, allowEmptyPassword: true });
      } catch (firstErr) {
        // 2. Fresh SSH sandbox requiring initial password setup via PTY shell (empty current password -> user's chosen password)
        if (options.onLog) {
          options.onLog('Attempting initial SSH password setup for fresh sandbox...', 'info');
        }
        try {
          await this.setInitialPasswordViaShell(providedPassword, options);
          await tryInstallKey({ password: providedPassword, newPassword: providedPassword, allowEmptyPassword: true });
        } catch (shellErr) {
          // Surface the clearer error (e.g., bad password rule vs wrong password on existing sandbox)
          if (/too short|too simple|bad password|rejected/i.test(shellErr.message || '')) {
            throw shellErr;
          }
          throw firstErr;
        }
      }
    }

    // Verify key-based authentication works without password
    const verify = await this.exec('echo SSH_KEY_OK', { privateKey, timeoutMs: 15000 });
    if (verify.code !== 0 || !verify.stdout.includes('SSH_KEY_OK')) {
      throw new Error('SSH key installed, but key-based verification failed');
    }

    this.privateKey = privateKey;
    return { publicKey, privateKey };
  }

  /**
   * Upload lib/setup.sh to the Debian sandbox and execute it using key authentication.
   *
   * @param {{ defaultAppsUrl?: string, onLog?: (line: string, level?: string) => void }} [options]
   * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
   */
  async uploadAndRunSetup(options = {}) {
    const setupPath = path.join(__dirname, 'setup.sh');
    const scriptContent = fs.readFileSync(setupPath, 'utf8');
    const scriptB64 = Buffer.from(scriptContent, 'utf8').toString('base64');
    const defaultUrl = options.defaultAppsUrl || '';

    const remoteCmd = [
      'set -eo pipefail',
      REMOTE_PATH_EXPORT,
      `mkdir -p "${REMOTE_WORK_DIR}"`,
      `printf '%s' ${shellEscape(scriptB64)} | base64 -d > "${REMOTE_WORK_DIR}/setup.sh"`,
      `chmod +x "${REMOTE_WORK_DIR}/setup.sh"`,
      `WORK_DIR="${REMOTE_WORK_DIR}" DEFAULT_APPS_URL=${shellEscape(defaultUrl)} bash "${REMOTE_WORK_DIR}/setup.sh"`,
    ].join('\n');

    const res = await this.exec(`bash -lc ${shellEscape(remoteCmd)}`, {
      timeoutMs: 10 * 60 * 1000, // apt + npm install -g homey can take a few minutes
      onStdout: (line) => options.onLog && options.onLog(stripAnsi(line), 'info'),
      onStderr: (line) => options.onLog && options.onLog(stripAnsi(line), 'warn'),
    });

    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `setup.sh exited with code ${res.code}`);
    }
    return res;
  }

  /**
   * Verify that node and homey CLI are installed and exit with code 0,
   * and check whether the user has completed `homey login`.
   *
   * @returns {Promise<{ online: boolean, nodeVersion: string, homeyVersion: string, loggedIn: boolean, user?: string }>}
   */
  async verifyEnvironment() {
    const nodeRes = await this.exec(`bash -lc ${shellEscape(`${REMOTE_PATH_EXPORT} && node --version`)}`, { timeoutMs: 15000 });
    if (nodeRes.code !== 0) {
      throw new Error(`node --version failed (exit ${nodeRes.code}): ${nodeRes.stderr.trim()}`);
    }

    const homeyRes = await this.exec(`bash -lc ${shellEscape(`${REMOTE_PATH_EXPORT} && homey --version`)}`, { timeoutMs: 15000 });
    if (homeyRes.code !== 0) {
      throw new Error(`homey --version failed (exit ${homeyRes.code}): ${homeyRes.stderr.trim()}`);
    }

    let loggedIn = false;
    let user = '';
    let selectedHomey = null;

    // Fast non-blocking check of ~/.athom-cli/settings.json first, because `homey whoami`
    // triggers an interactive login prompt (and hangs) when no token is saved yet.
    let hasSavedToken = false;
    try {
      const tokenCheck = await this.exec(
        `bash -lc ${shellEscape(`${REMOTE_PATH_EXPORT} && node -e 'const fs=require("fs"),p=process.env.HOME+"/.athom-cli/settings.json"; if(!fs.existsSync(p)) process.exit(1); const s=JSON.parse(fs.readFileSync(p,"utf8")); const ok=Boolean((s.homeyApi&&s.homeyApi.token&&s.homeyApi.token.access_token)||(s._athom_api_state&&s._athom_api_state.athomCloudToken)); process.exit(ok?0:1);'`)}`,
        { timeoutMs: 10000 },
      );
      hasSavedToken = tokenCheck.code === 0;
    } catch (_) {
      hasSavedToken = false;
    }

    if (hasSavedToken) {
      try {
        const whoami = await this.exec(`bash -lc ${shellEscape(`${REMOTE_PATH_EXPORT} && homey whoami`)}`, { timeoutMs: 15000 });
        if (whoami.code === 0 && whoami.stdout.trim() && !/not logged in|please visit/i.test(whoami.stdout)) {
          loggedIn = true;
          user = stripAnsi(whoami.stdout).trim().split('\n')[0];
        }
      } catch (_) {
        loggedIn = false;
      }
    }

    if (loggedIn) {
      selectedHomey = await this.getSelectedHomey().catch(() => null);
    }

    return {
      online: true,
      nodeVersion: nodeRes.stdout.trim().split('\n')[0],
      homeyVersion: homeyRes.stdout.trim().split('\n')[0],
      loggedIn,
      user,
      selectedHomey,
    };
  }

  /**
   * Fetch all Homeys associated with the logged-in Athom account (`homey list --json`).
   *
   * @returns {Promise<Array<{ id: string, name: string, platform?: string, softwareVersion?: string, state?: string }>>}
   */
  async listHomeys() {
    const cmd = `bash -lc ${shellEscape(`${REMOTE_PATH_EXPORT} && homey list --json`)}`;
    const res = await this.exec(cmd, { timeoutMs: 25000 });
    if (res.code !== 0) {
      throw new Error(stripAnsi(res.stderr || res.stdout).trim() || `homey list failed (exit ${res.code})`);
    }
    const parsed = parseJsonFromCliOutput(res.stdout);
    return Array.isArray(parsed) ? parsed.filter((h) => h && h.id) : [];
  }

  /**
   * Return the currently selected active Homey in Homey CLI (`homey select current --json`), or null.
   *
   * @returns {Promise<{ id: string, name: string, platform?: string } | null>}
   */
  async getSelectedHomey() {
    const cmd = `bash -lc ${shellEscape(`${REMOTE_PATH_EXPORT} && homey select current --json`)}`;
    const res = await this.exec(cmd, { timeoutMs: 15000 });
    if (res.code !== 0) return null;
    const parsed = parseJsonFromCliOutput(res.stdout);
    return parsed && parsed.id ? parsed : null;
  }

  /**
   * Select the active Homey in Homey CLI non-interactively by Homey ID.
   *
   * @param {string} homeyId
   */
  async selectHomeyById(homeyId) {
    if (!homeyId || typeof homeyId !== 'string') return false;
    const cmd = `bash -lc ${shellEscape(`${REMOTE_PATH_EXPORT} && homey select --id ${shellEscape(homeyId.trim())}`)}`;
    const res = await this.exec(cmd, { timeoutMs: 20000 });
    return res.code === 0;
  }

  /**
   * Ensure an active Homey is selected when possible:
   * - If `preferredHomeyId` is present in the account's Homeys (and none selected yet, or forcePreferred=true), select it.
   * - If there is only 1 Homey on the account, select it automatically.
   * Returns all available Homeys and the active selection so the UI can show a picker when multiple Homeys exist.
   *
   * @param {string} [preferredHomeyId]
   * @param {{ forcePreferred?: boolean, onLog?: (msg: string, level?: string) => void }} [options]
   */
  async resolveHomeySelection(preferredHomeyId = '', options = {}) {
    const homeys = await this.listHomeys().catch(() => []);
    let selectedHomey = await this.getSelectedHomey().catch(() => null);

    const matchPreferred = preferredHomeyId
      ? homeys.find((h) => h.id === preferredHomeyId)
      : null;

    let targetId = '';
    if (matchPreferred && (!selectedHomey || options.forcePreferred)) {
      targetId = matchPreferred.id;
    } else if (!selectedHomey && homeys.length === 1) {
      targetId = homeys[0].id;
    }

    if (targetId) {
      if (options.onLog) {
        const match = homeys.find((h) => h.id === targetId);
        options.onLog(`Selecting Homey: ${(match && match.name) || targetId} (${targetId})...`, 'info');
      }
      const ok = await this.selectHomeyById(targetId).catch(() => false);
      if (ok) {
        selectedHomey = await this.getSelectedHomey().catch(() => {
          const m = homeys.find((h) => h.id === targetId);
          return m ? { id: m.id, name: m.name, platform: m.platform } : null;
        });
      }
    }

    return { homeys, selectedHomey };
  }

  /**
   * Start an interactive `homey login` session inside the SSH sandbox over a PTY so the user
   * can complete Athom OAuth login directly from Homey's Pairing or Repair UI (zero terminal needed).
   *
   * @param {{
   *   homeyId?: string,
   *   onUrl?: (url: string) => void,
   *   onLog?: (line: string, level?: string) => void,
   *   onComplete?: (info: any) => void,
   *   onError?: (err: Error) => void,
   * }} [callbacks]
   * @returns {Promise<{ submitCode: (code: string) => void, cancel: () => void }>}
   */
  async startInteractiveHomeyLogin(callbacks = {}) {
    const conn = await this.connect();

    return new Promise((resolve, reject) => {
      let urlReported = false;
      let settled = false;
      let activeStream = null;
      let outputTail = '';

      const cleanup = () => {
        try {
          if (activeStream) activeStream.end();
        } catch (_) {}
        try {
          conn.end();
        } catch (_) {}
      };

      const cmd = `bash -lc ${shellEscape(`${REMOTE_PATH_EXPORT} && homey login`)}`;
      conn.exec(cmd, { pty: { term: 'xterm', cols: 160, rows: 30 } }, (err, stream) => {
        if (err) {
          cleanup();
          return reject(err);
        }
        activeStream = stream;

        const processChunk = (chunk) => {
          const clean = stripAnsi(chunk.toString('utf8'));
          outputTail = (outputTail + clean).slice(-4000);

          const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          for (const line of lines) {
            if (callbacks.onLog) callbacks.onLog(line, 'info');
          }

          if (!urlReported) {
            const urlMatch = outputTail.match(/https:\/\/(?:cli\.athom\.com|api\.athom\.com)[^\s"'<>]+/i);
            if (urlMatch) {
              urlReported = true;
              if (callbacks.onUrl) callbacks.onUrl(urlMatch[0]);
            }
          }
        };

        stream.on('data', processChunk);
        stream.stderr.on('data', processChunk);

        stream.on('close', async (code) => {
          cleanup();
          if (settled) return;
          settled = true;

          if (code !== 0) {
            const msg = outputTail.split(/\r?\n/).map((l) => l.trim()).filter((l) => /error|invalid|timeout/i.test(l)).pop()
              || `homey login exited with code ${code}`;
            if (callbacks.onError) callbacks.onError(new Error(msg));
            return;
          }

          try {
            const { homeys, selectedHomey } = await this.resolveHomeySelection(callbacks.homeyId, {
              forcePreferred: true,
              onLog: callbacks.onLog,
            });
            const info = await this.verifyEnvironment();
            if (selectedHomey && !info.selectedHomey) {
              info.selectedHomey = selectedHomey;
            }
            if (callbacks.onComplete) callbacks.onComplete({ info, homeys, selectedHomey: info.selectedHomey });
          } catch (verifyErr) {
            if (callbacks.onError) callbacks.onError(verifyErr);
          }
        });

        resolve({
          submitCode: (code) => {
            if (activeStream && code) {
              activeStream.write(`${String(code).trim()}\n`);
            }
          },
          cancel: () => {
            settled = true;
            try {
              if (activeStream) activeStream.write('\x03');
            } catch (_) {}
            cleanup();
          },
        });
      });
    });
  }

  /**
   * Sync custom_apps.json to the sandbox workspace so it is always preserved alongside default_apps.json.
   *
   * @param {Array<Record<string, any>>} customApps
   */
  async syncCustomApps(customApps) {
    const b64 = Buffer.from(`${JSON.stringify(customApps, null, 2)}\n`, 'utf8').toString('base64');
    const cmd = `mkdir -p "${REMOTE_WORK_DIR}" && printf '%s' ${shellEscape(b64)} | base64 -d > "${REMOTE_WORK_DIR}/custom_apps.json"`;
    const res = await this.exec(cmd, { timeoutMs: 15000 });
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `Failed to write custom_apps.json (exit ${res.code})`);
    }
  }

  /**
   * Write a full Obtainium backup JSON snapshot to ~/homey-obtainium/backup.json on the persistent /home partition.
   *
   * @param {Record<string, any>} backupPayload
   */
  async writeRemoteBackup(backupPayload) {
    const b64 = Buffer.from(`${JSON.stringify(backupPayload, null, 2)}\n`, 'utf8').toString('base64');
    const cmd = `mkdir -p "${REMOTE_WORK_DIR}" && printf '%s' ${shellEscape(b64)} | base64 -d > "${REMOTE_WORK_DIR}/backup.json"`;
    const res = await this.exec(cmd, { timeoutMs: 15000 });
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `Failed to write backup.json (exit ${res.code})`);
    }
  }

  /**
   * Read ~/homey-obtainium/backup.json from the SSH sandbox, or return null if not present.
   *
   * @returns {Promise<Record<string, any> | null>}
   */
  async readRemoteBackup() {
    const cmd = `if [ -f "${REMOTE_WORK_DIR}/backup.json" ]; then cat "${REMOTE_WORK_DIR}/backup.json"; fi`;
    const res = await this.exec(cmd, { timeoutMs: 15000 });
    if (res.code !== 0 || !res.stdout.trim()) return null;
    try {
      return JSON.parse(res.stdout);
    } catch (_) {
      return null;
    }
  }

  /**
   * Query the active Homey via Homey CLI (`homey api raw --path /api/manager/apps/app --json`)
   * to obtain the real list of currently installed Homey apps and their versions/origins.
   *
   * @returns {Promise<Record<string, { id: string, name?: string, version?: string, origin?: string, enabled?: boolean }> | null>}
   */
  async listInstalledHomeyApps() {
    const cmd = `bash -lc ${shellEscape(`${REMOTE_PATH_EXPORT} && homey api raw --path /api/manager/apps/app --json`)}`;
    const res = await this.exec(cmd, { timeoutMs: 25000 });
    if (res.code !== 0) return null;
    const parsed = parseJsonFromCliOutput(res.stdout);
    if (!parsed || typeof parsed !== 'object') return null;

    const map = {};
    const items = Array.isArray(parsed) ? parsed : Object.values(parsed);
    for (const app of items) {
      if (!app || typeof app !== 'object' || !app.id) continue;
      const name = typeof app.name === 'object'
        ? (app.name.en || app.name.nl || Object.values(app.name)[0])
        : app.name;
      map[app.id] = {
        id: app.id,
        name: name || app.id,
        version: app.version || '',
        origin: app.origin || '',
        enabled: app.enabled !== false,
      };
    }
    return map;
  }

  /**
   * Clone or update a GitHub repository inside the Debian sandbox, optionally run npm install,
   * and install the app onto Homey Pro via `homey app install`.
   *
   * @param {{ id: string, name: string, repo: string, ref?: string, subpath?: string, runNpmInstall?: boolean }} entry
   * @param {{ targetRef?: string, onLog?: (line: string, level?: string) => void }} [options]
   * @returns {Promise<{ version: string, commitSha: string, appId: string }>}
   */
  async installApp(entry, options = {}) {
    const safeDir = sanitizeDirName(entry.id || entry.repo);
    const subpath = sanitizeSubpath(entry.subpath || '');
    const targetRef = (options.targetRef || entry.ref || '').trim();
    const repoUrl = `https://github.com/${entry.repo}.git`;
    const runNpm = entry.runNpmInstall !== false;

    const lines = [
      'set -eo pipefail',
      options.isSelfUpdate ? "trap '' HUP" : '',
      REMOTE_PATH_EXPORT,
      `mkdir -p "${REMOTE_WORK_DIR}/repos" "${REMOTE_WORK_DIR}/tmp" "${REMOTE_WORK_DIR}/.npm-cache"`,
      `export TMPDIR="${REMOTE_WORK_DIR}/tmp"`,
      `export npm_config_cache="${REMOTE_WORK_DIR}/.npm-cache"`,
      `REPO_ROOT="${REMOTE_WORK_DIR}/repos/${safeDir}"`,
      `mkdir -p "${REMOTE_WORK_DIR}/repos"`,
      'if [ ! -d "$REPO_ROOT/.git" ]; then',
      `  echo "[obtainium] Cloning ${entry.repo}..."`,
      `  git clone --depth 1 ${targetRef ? `--branch ${shellEscape(targetRef)}` : ''} ${shellEscape(repoUrl)} "$REPO_ROOT" || (rm -rf "$REPO_ROOT" && git clone ${shellEscape(repoUrl)} "$REPO_ROOT")`,
      'else',
      `  echo "[obtainium] Fetching latest changes for ${entry.repo}..."`,
      '  git -C "$REPO_ROOT" fetch --all --tags --prune',
      'fi',
    ];

    if (targetRef) {
      lines.push(
        `echo "[obtainium] Checking out ${targetRef}..."`,
        `git -C "$REPO_ROOT" checkout --force ${shellEscape(targetRef)} || git -C "$REPO_ROOT" checkout --force "origin/${targetRef.replace(/'/g, '')}"`,
        `git -C "$REPO_ROOT" reset --hard "origin/${targetRef.replace(/'/g, '')}" 2>/dev/null || true`,
      );
    } else {
      lines.push(
        'DEFAULT_BRANCH="$(git -C "$REPO_ROOT" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed "s@^origin/@@" || echo main)"',
        'git -C "$REPO_ROOT" checkout --force "$DEFAULT_BRANCH"',
        'git -C "$REPO_ROOT" reset --hard "origin/$DEFAULT_BRANCH"',
      );
    }

    lines.push(
      'COMMIT_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"',
      subpath ? `APP_DIR="$REPO_ROOT/${subpath}"` : 'APP_DIR="$REPO_ROOT"',
      'cd "$APP_DIR"',
      'if [ ! -f "app.json" ] && [ ! -f ".homeycompose/app.json" ]; then',
      '  echo "[obtainium] ERROR: Neither app.json nor .homeycompose/app.json found in $APP_DIR" >&2',
      '  exit 2',
      'fi',
    );

    if (runNpm) {
      lines.push(
        'if [ -f "package.json" ]; then',
        '  echo "[obtainium] Running npm install..."',
        '  if [ -f "package-lock.json" ]; then npm ci --omit=dev --omit=optional --no-audit --no-fund || npm install --omit=dev --omit=optional --no-audit --no-fund; else npm install --omit=dev --omit=optional --no-audit --no-fund; fi',
        `  rm -rf "${REMOTE_WORK_DIR}/.npm-cache"/* "$HOME/.npm"/* "${REMOTE_WORK_DIR}/tmp"/* 2>/dev/null || true`,
        'fi',
      );
    }

    lines.push(
      'echo "[obtainium] Running homey app install..."',
      'homey app install',
      'APP_META="$(node -e \'const fs=require("fs"); const p=fs.existsSync("app.json")?"app.json":".homeycompose/app.json"; const m=JSON.parse(fs.readFileSync(p,"utf8")); console.log(JSON.stringify({id:m.id||"",version:m.version||""}));\')"',
      'echo "__OBTAINIUM_META__${APP_META}__SHA__${COMMIT_SHA}"',
    );

    const script = lines.filter(Boolean).join('\n');
    const res = await this.exec(`bash -lc ${shellEscape(script)}`, {
      timeoutMs: 10 * 60 * 1000,
      onStdout: (line) => {
        const clean = stripAnsi(line);
        if (!clean.startsWith('__OBTAINIUM_META__') && options.onLog) {
          options.onLog(clean, 'info');
        }
      },
      onStderr: (line) => options.onLog && options.onLog(stripAnsi(line), 'warn'),
    });

    if (res.code !== 0) {
      const combined = `${res.stdout}\n${res.stderr}`;
      if (/Please log in with `homey login`/i.test(combined)) {
        throw new Error('Homey CLI is not logged in yet. Run: ssh -t homey@<homey-ip> "homey login"');
      }
      const cleanLines = stripAnsi(combined)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const errorLine = cleanLines.find((l) => /✖|error:/i.test(l)) || cleanLines[cleanLines.length - 1];
      throw new Error(errorLine || `Install failed with exit code ${res.code}`);
    }

    let appId = entry.id;
    let version = targetRef || 'latest';
    let commitSha = '';

    const metaMatch = res.stdout.match(/__OBTAINIUM_META__(\{.*?\})__SHA__([0-9a-fA-F]+)/);
    if (metaMatch) {
      try {
        const parsed = JSON.parse(metaMatch[1]);
        if (parsed.id) appId = parsed.id;
        if (parsed.version) version = parsed.version;
      } catch (_) {
        // ignore parse fallback
      }
      commitSha = metaMatch[2];
    }

    return { appId, version, commitSha };
  }
}

module.exports = {
  SshClient,
  buildHomeyMdnsHost,
  buildKeyboardInteractiveResponses,
  parseJsonFromCliOutput,
  extractLanHost,
  isLoopbackHost,
  shellEscape,
  sanitizeDirName,
  sanitizeSubpath,
  generateSshKeyPair,
  checkSshPortOnce,
  waitForSshPort,
  DEFAULT_SSH_PORT,
  DEFAULT_SSH_USER,
};
