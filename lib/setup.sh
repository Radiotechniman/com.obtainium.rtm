#!/usr/bin/env bash
# Obtainium for Homey - Homey Pro SSH Sandbox Bootstrap Script
# Follows Athom's official SSH Experiment guide: installs Node.js LTS via NVM and Homey CLI via npm.
# Keeps disk usage minimal to fit comfortably inside Homey Pro's SSH sandbox quota.
set -eo pipefail

export LC_ALL=C
export LANG=C

WORK_DIR="${WORK_DIR:-$HOME/homey-obtainium}"
DEFAULT_APPS_URL="${DEFAULT_APPS_URL:-https://raw.githubusercontent.com/Radiotechniman/com.obtainium.rtm/refs/heads/main/default_apps.json}"
NVM_VERSION="${NVM_VERSION:-v0.40.1}"
MIN_NODE_MAJOR=18

mkdir -p "${WORK_DIR}/repos" "${WORK_DIR}/tmp" "${WORK_DIR}/.npm-cache"
export TMPDIR="${WORK_DIR}/tmp"
export npm_config_cache="${WORK_DIR}/.npm-cache"
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"

log() {
  printf '[setup.sh] %s\n' "$*"
}

load_nvm() {
  if [ -s "${NVM_DIR}/nvm.sh" ]; then
    # shellcheck source=/dev/null
    . "${NVM_DIR}/nvm.sh"
    return 0
  fi
  return 1
}

has_root_access() {
  if [ "$(id -u)" -eq 0 ]; then
    return 0
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    return 0
  fi
  return 1
}

run_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  else
    sudo -n "$@" 2> >(grep -v "unable to resolve host" >&2)
  fi
}

cleanup_caches() {
  rm -rf "${NVM_DIR}/.cache" "${WORK_DIR}/.npm-cache"/* "$HOME/.npm"/* "${WORK_DIR}/tmp"/* 2>/dev/null || true
  if has_root_access; then
    run_root apt-get clean 2>/dev/null || true
    run_root rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb 2>/dev/null || true
  fi
}

try_symlink_global() {
  local bin_path="$1"
  local bin_name="$2"
  if [ -z "${bin_path}" ] || [ ! -x "${bin_path}" ]; then
    return 0
  fi
  if has_root_access; then
    run_root ln -sf "${bin_path}" "/usr/local/bin/${bin_name}" 2>/dev/null || true
  fi
}

has_libatomic() {
  if ldconfig -p 2>/dev/null | grep -q 'libatomic\.so\.1'; then
    return 0
  fi
  find /lib /usr/lib -maxdepth 3 -name 'libatomic.so.1*' 2>/dev/null | grep -q .
}

ensure_system_packages() {
  local missing=()
  command -v git >/dev/null 2>&1 || missing+=("git")
  command -v curl >/dev/null 2>&1 || missing+=("curl")
  command -v xz >/dev/null 2>&1 || missing+=("xz-utils")
  dpkg -s ca-certificates >/dev/null 2>&1 || missing+=("ca-certificates")
  has_libatomic || missing+=("libatomic1")

  if [ "${#missing[@]}" -eq 0 ]; then
    log "System packages (git, curl, xz-utils, ca-certificates, libatomic1) are already available."
    return 0
  fi

  if ! has_root_access; then
    log "ERROR: Missing required packages (${missing[*]}) and no sudo access." >&2
    exit 1
  fi

  log "Installing missing packages: ${missing[*]}..."
  run_root rm -f /etc/apt/sources.list.d/nodesource.list /etc/apt/keyrings/nodesource.gpg 2>/dev/null || true
  run_root chmod 1777 /tmp 2>/dev/null || true
  export DEBIAN_FRONTEND=noninteractive
  run_root apt-get -o APT::Sandbox::User=root update -qq
  run_root apt-get -o APT::Sandbox::User=root install -y -qq --no-install-recommends "${missing[@]}"
  run_root apt-get clean 2>/dev/null || true
  run_root rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb 2>/dev/null || true
  log "Installed system packages successfully."
}

node_is_healthy() {
  command -v node >/dev/null 2>&1 || return 1
  command -v npm >/dev/null 2>&1 || return 1
  local major
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "${major}" -ge "${MIN_NODE_MAJOR}" ] 2>/dev/null
}

log "Preparing workspace directory at ${WORK_DIR} (user: $(id -un), arch: $(uname -m))..."

# Reclaim cache space upfront so apt / nvm / npm have maximum headroom
cleanup_caches

# 1. Ensure git, curl, xz-utils, ca-certificates, and libatomic1 are installed in a single lightweight pass
ensure_system_packages

# Load NVM if already installed
load_nvm || true

# 2. Ensure Node.js >= 18 and npm are installed and runnable via NVM
if node_is_healthy; then
  log "Node.js $(node --version) and npm $(npm --version) are already available."
else
  if ! load_nvm; then
    log "Installing NVM (${NVM_VERSION})..."
    curl -fsSL "https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_VERSION}/install.sh" | bash
    load_nvm
  else
    log "NVM is already installed."
  fi

  if has_libatomic; then
    log "Installing latest Node.js LTS via NVM (nvm install --lts)..."
    nvm install --lts
    nvm alias default 'lts/*' >/dev/null 2>&1 || true
    nvm use default >/dev/null 2>&1 || nvm use --lts >/dev/null 2>&1 || true
  fi

  # Fallback to Node.js 20 LTS if latest LTS failed to run (e.g. missing libatomic.so.1)
  if ! node_is_healthy; then
    log "Falling back to Node.js 20 LTS via NVM (nvm install 20)..."
    nvm install 20
    nvm alias default 20 >/dev/null 2>&1 || true
    nvm use 20 >/dev/null 2>&1 || true
  fi

  if ! node_is_healthy; then
    log "ERROR: Node.js was installed but could not execute (node --version failed)." >&2
    exit 1
  fi

  # Clear NVM download tarball cache immediately to save disk space
  nvm cache clear >/dev/null 2>&1 || true
  rm -rf "${NVM_DIR}/.cache" 2>/dev/null || true

  log "Installed Node.js $(node --version) and npm $(npm --version)."
fi

# Symlink node/npm/npx into /usr/local/bin so non-interactive SSH commands also find them
try_symlink_global "$(command -v node || true)" "node"
try_symlink_global "$(command -v npm || true)" "npm"
try_symlink_global "$(command -v npx || true)" "npx"

# 3. Ensure Homey CLI is installed globally via npm
if ! command -v homey >/dev/null 2>&1 || ! homey --version >/dev/null 2>&1; then
  cleanup_caches
  log "Available disk space before installing Homey CLI:"
  df -h "$HOME" / /tmp 2>/dev/null | sed 's/^/[setup.sh]   /' || true
  log "Installing Homey CLI (npm install --global homey)..."
  npm install --global homey --no-audit --no-fund --omit=optional
  # Clean npm cache immediately after install to free disk space
  npm cache clean --force >/dev/null 2>&1 || true
  rm -rf "${WORK_DIR}/.npm-cache"/* "$HOME/.npm"/* "${WORK_DIR}/tmp"/* 2>/dev/null || true
else
  log "Homey CLI is already installed: $(homey --version)"
fi

try_symlink_global "$(command -v homey || true)" "homey"

# 4. Fetch default_apps.json from GitHub if URL is provided
if [ -n "${DEFAULT_APPS_URL}" ]; then
  log "Downloading default_apps.json from ${DEFAULT_APPS_URL}..."
  TMP_DEFAULT="${TMPDIR}/default_apps.json.tmp"
  if curl -fsSL --connect-timeout 15 --max-time 30 "${DEFAULT_APPS_URL}" -o "${TMP_DEFAULT}"; then
    mv "${TMP_DEFAULT}" "${WORK_DIR}/default_apps.json"
    log "Saved ${WORK_DIR}/default_apps.json."
  else
    rm -f "${TMP_DEFAULT}"
    log "Warning: Could not download default_apps.json (will retry from Homey app)."
    if [ ! -f "${WORK_DIR}/default_apps.json" ]; then
      printf '{"schemaVersion":1,"apps":[]}\n' > "${WORK_DIR}/default_apps.json"
    fi
  fi
fi

# 5. Create custom_apps.json if it does not exist yet (never overwrite existing file)
if [ ! -f "${WORK_DIR}/custom_apps.json" ]; then
  log "Creating empty ${WORK_DIR}/custom_apps.json..."
  printf '[]\n' > "${WORK_DIR}/custom_apps.json"
else
  log "Keeping existing ${WORK_DIR}/custom_apps.json."
fi

# 6. Verify Node.js and Homey CLI
NODE_VER="$(node --version)"
HOMEY_VER="$(homey --version)"
log "Verification succeeded -> node: ${NODE_VER}, homey: ${HOMEY_VER}"
exit 0
