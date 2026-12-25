#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Instalador y actualizador automatizado de Ánodo (FastAPI + SQLite3 + PWA)
# Compatible con Ubuntu/Debian y RHEL/CentOS/Rocky/Fedora.
#
# Uso:
#   sudo bash install.sh
#   sudo bash install.sh --dir /opt/anodo --port 3000 --admin usuario_sudo
#   sudo bash install.sh --repo https://github.com/usuario/anodo.git --branch main
#   sudo bash install.sh --update [--dir /opt/anodo] [--branch main]
#   sudo bash install.sh --check-update [--dir /opt/anodo] [--branch main]
#   sudo bash install.sh --auto-update   # Activa systemd timer cada 15 min
#   sudo bash install.sh --uninstall
# ==============================================================================

INSTALL_DIR="/opt/anodo"
APP_PORT="3000"
INITIAL_ADMIN=""
SERVICE_NAME="anodo"
UPDATE_TIMER_NAME="anodo-update"
RUNTIME_MODE="fastapi"
REPO_URL=""
GIT_BRANCH=""
ENABLE_AUTO_UPDATE="false"
MODE="install"
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)
      INSTALL_DIR="$2"
      shift 2
      ;;
    --port)
      APP_PORT="$2"
      shift 2
      ;;
    --admin)
      INITIAL_ADMIN="$2"
      shift 2
      ;;
    --runtime)
      RUNTIME_MODE="$2"
      shift 2
      ;;
    --repo)
      REPO_URL="$2"
      shift 2
      ;;
    --branch)
      GIT_BRANCH="$2"
      shift 2
      ;;
    --update)
      MODE="update"
      shift
      ;;
    --check-update)
      MODE="check"
      shift
      ;;
    --auto-update)
      ENABLE_AUTO_UPDATE="true"
      shift
      ;;
    --uninstall)
      MODE="uninstall"
      shift
      ;;
    -h|--help)
      cat <<EOF
Instalador y actualizador de Ánodo (FastAPI + SQLite3 + PWA)

Opciones:
  --dir <ruta>            Directorio de instalación (por defecto: /opt/anodo)
  --port <puerto>         Puerto HTTP/WebSocket del panel (por defecto: 3000)
  --admin <usuario>       Usuario del SO autorizado como primer Superadministrador
  --runtime <modo>        Backend a ejecutar: fastapi (por defecto) o node
  --repo <url>            URL Git del repositorio (opcional para clonar/actualizar)
  --branch <rama>         Rama Git a seguir (por defecto: rama actual o main)
  --check-update          Solo verifica si hay cambios en Git sin aplicar nada
  --update                Verifica Git; si hay cambios, recompila y republica el servicio
  --auto-update           Instala un systemd timer que ejecuta --update cada 15 min
  --uninstall             Elimina el servicio systemd, timer de actualización y regla PAM
EOF
      exit 0
      ;;
    *)
      echo "Opción desconocida: $1" >&2
      exit 1
      ;;
  esac
done

validate_branch() {
  local b="$1"
  if [[ -n "$b" ]]; then
    if ! [[ "$b" =~ ^[a-zA-Z0-9._/-]{1,80}$ ]] || [[ "$b" == *".."* ]]; then
      echo "Error: nombre de rama Git inválido: ${b}" >&2
      exit 1
    fi
  fi
}

validate_repo() {
  local r="$1"
  if [[ -n "$r" ]]; then
    if ! [[ "$r" =~ ^(https?://|ssh://|git@) ]]; then
      echo "Error: URL de repositorio Git no permitida: ${r}" >&2
      exit 1
    fi
  fi
}

validate_branch "${GIT_BRANCH}"
validate_repo "${REPO_URL}"

if [[ "${RUNTIME_MODE}" != "fastapi" && "${RUNTIME_MODE}" != "node" ]]; then
  echo "Error: --runtime debe ser 'fastapi' o 'node'." >&2
  exit 1
fi

if [[ "${MODE}" != "check" && "${EUID}" -ne 0 ]]; then
  echo "Error: ejecuta este comando con privilegios de administrador: sudo bash install.sh" >&2
  exit 1
fi

if [[ "${MODE}" == "uninstall" ]]; then
  echo "Desinstalando ${SERVICE_NAME} y temporizador de actualizaciones..."
  systemctl stop "${UPDATE_TIMER_NAME}.timer" 2>/dev/null || true
  systemctl disable "${UPDATE_TIMER_NAME}.timer" 2>/dev/null || true
  rm -f "/etc/systemd/system/${UPDATE_TIMER_NAME}.service"
  rm -f "/etc/systemd/system/${UPDATE_TIMER_NAME}.timer"
  systemctl stop "${SERVICE_NAME}" 2>/dev/null || true
  systemctl disable "${SERVICE_NAME}" 2>/dev/null || true
  rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
  rm -f "/etc/pam.d/anodo"
  systemctl daemon-reload
  echo "Servicios y regla PAM eliminados. Los datos en ${INSTALL_DIR} se conservaron."
  exit 0
fi

# ------------------------------------------------------------------------------
# Helper: Verificar / aplicar actualizaciones vía Git, recompilar y republicar
# ------------------------------------------------------------------------------
run_git_update() {
  local check_only="$1"
  local target_dir="${INSTALL_DIR}"

  if [[ ! -d "${target_dir}/.git" ]]; then
    echo "Error: ${target_dir} no es un repositorio Git. Instálalo con --repo o clona el proyecto allí." >&2
    exit 1
  fi
  if ! command -v git >/dev/null 2>&1; then
    echo "Error: git no está instalado." >&2
    exit 1
  fi

  cd "${target_dir}"
  local branch="${GIT_BRANCH}"
  if [[ -z "${branch}" ]]; then
    branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo 'main')"
    if [[ "${branch}" == "HEAD" || -z "${branch}" ]]; then
      branch="main"
    fi
  fi
  validate_branch "${branch}"

  if [[ -n "${REPO_URL}" ]]; then
    git remote set-url origin "${REPO_URL}"
  fi

  echo "==> Verificando actualizaciones en origin/${branch} (${target_dir})..."
  git fetch --prune origin "${branch}"

  local local_rev remote_rev
  local_rev="$(git rev-parse HEAD)"
  remote_rev="$(git rev-parse "origin/${branch}")"

  if [[ "${local_rev}" == "${remote_rev}" ]]; then
    echo "==> Ánodo ya está actualizado (${local_rev:0:8}). No se requieren cambios."
    return 0
  fi

  echo "==> Nueva versión disponible: ${local_rev:0:8} -> ${remote_rev:0:8}"
  git log --oneline --max-count=10 "${local_rev}..${remote_rev}" || true

  if [[ "${check_only}" == "true" ]]; then
    echo "==> Ejecuta 'sudo bash ${target_dir}/install.sh --update --dir ${target_dir} --branch ${branch}' para aplicar y republicar."
    return 10
  fi

  # Verificar que no haya cambios locales conflictivos en archivos rastreados
  if ! git diff --quiet || ! git diff --cached --quiet; then
    echo "Error: hay modificaciones locales sin confirmar en ${target_dir}. Resuélvelas antes de actualizar." >&2
    exit 1
  fi

  local changed_files
  changed_files="$(git diff --name-only "${local_rev}..${remote_rev}" || true)"

  echo "==> Descargando cambios (fast-forward)..."
  git pull --ff-only origin "${branch}"

  # Reinstalar dependencias Node solo si cambió package.json / lockfile o falta node_modules
  if [[ ! -d "${target_dir}/node_modules" ]] || echo "${changed_files}" | grep -qE '^(package\.json|package-lock\.json|bun\.lock)$'; then
    echo "==> Actualizando dependencias de Node..."
    npm install --no-audit --no-fund
  fi

  echo "==> Recompilando interfaz PWA (dist/)..."
  npm run build

  # Reinstalar dependencias Python FastAPI si existe .venv y cambió requirements.txt
  if [[ -d "${target_dir}/.venv" ]]; then
    if echo "${changed_files}" | grep -qE '^backend/requirements\.txt$'; then
      echo "==> Actualizando dependencias Python (FastAPI)..."
      "${target_dir}/.venv/bin/pip" install --quiet -r "${target_dir}/backend/requirements.txt"
    fi
  elif [[ -f "${target_dir}/backend/requirements.txt" ]]; then
    echo "==> Creando entorno virtual Python .venv..."
    python3 -m venv "${target_dir}/.venv"
    "${target_dir}/.venv/bin/pip" install --quiet --upgrade pip
    "${target_dir}/.venv/bin/pip" install --quiet -r "${target_dir}/backend/requirements.txt"
  fi

  chmod +x "${target_dir}/scripts/verify_os_auth.py" "${target_dir}/start_fastapi.sh" "${target_dir}/install.sh" 2>/dev/null || true
  if [[ -d "${target_dir}/.anodo" ]]; then
    chmod 700 "${target_dir}/.anodo" || true
    chmod 600 "${target_dir}/.anodo/anodo.db"* 2>/dev/null || true
  fi

  echo "==> Republicando servicio ${SERVICE_NAME}..."
  systemctl daemon-reload
  systemctl restart "${SERVICE_NAME}"
  sleep 2

  local check_port="${APP_PORT}"
  if [[ -f "${target_dir}/.env" ]]; then
    local env_port
    env_port="$(grep -E '^PORT=' "${target_dir}/.env" | tail -n 1 | cut -d= -f2- | tr -d ' "\r' || true)"
    if [[ "${env_port}" =~ ^[0-9]+$ ]]; then
      check_port="${env_port}"
    fi
  fi

  if systemctl is-active --quiet "${SERVICE_NAME}"; then
    local http_code="000"
    if command -v curl >/dev/null 2>&1; then
      http_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${check_port}/api/auth/status" || echo '000')"
    fi
    echo "==> Actualización publicada correctamente (${remote_rev:0:8}) · HTTP /api/auth/status -> ${http_code}"
  else
    echo "Error: el servicio ${SERVICE_NAME} no arrancó tras actualizar. Revisa: sudo journalctl -u ${SERVICE_NAME} -n 50" >&2
    exit 1
  fi
}

if [[ "${MODE}" == "check" ]]; then
  run_git_update "true"
  exit $?
fi

if [[ "${MODE}" == "update" ]]; then
  run_git_update "false"
  exit 0
fi

# ------------------------------------------------------------------------------
# Instalación inicial completa
# ------------------------------------------------------------------------------
if ! [[ "${APP_PORT}" =~ ^[0-9]+$ ]] || (( APP_PORT < 1 || APP_PORT > 65535 )); then
  echo "Error: el puerto debe ser un número entre 1 y 65535." >&2
  exit 1
fi

if [[ -z "${INITIAL_ADMIN}" && -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]]; then
  INITIAL_ADMIN="${SUDO_USER}"
fi

echo "==> Detectando sistema operativo e instalando dependencias..."
if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y git curl ca-certificates python3 python3-venv python3-pip pamtester libpam0g encfs fuse3
  if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 20 ]]; then
    echo "==> Instalando Node.js 22 LTS..."
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y nodejs
  fi
  PAM_COMMON_FILE="common-auth"
  PAM_ACCT_FILE="common-account"
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y git curl ca-certificates python3 python3-pip pamtester pam fuse3
  dnf install -y encfs 2>/dev/null || echo "Nota: instala encfs desde EPEL/RPM Fusion si deseas usar Baúl cifrado."
  if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 20 ]]; then
    echo "==> Instalando Node.js 22 LTS..."
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
    dnf install -y nodejs
  fi
  PAM_COMMON_FILE="system-auth"
  PAM_ACCT_FILE="system-auth"
elif command -v yum >/dev/null 2>&1; then
  yum install -y git curl ca-certificates python3 python3-pip pam
  PAM_COMMON_FILE="system-auth"
  PAM_ACCT_FILE="system-auth"
else
  echo "Advertencia: gestor de paquetes no reconocido. Asegúrate de tener git, Node.js >=20, python3, python3-venv, pamtester y encfs." >&2
  PAM_COMMON_FILE="common-auth"
  PAM_ACCT_FILE="common-account"
fi

echo "==> Preparando directorio de instalación en ${INSTALL_DIR}..."
mkdir -p "${INSTALL_DIR}" "${INSTALL_DIR}/fastapi_apps" "${INSTALL_DIR}/baules_cifrados" "${INSTALL_DIR}/.anodo"
chmod 700 "${INSTALL_DIR}/.anodo" "${INSTALL_DIR}/baules_cifrados"

if [[ -n "${REPO_URL}" && ! -d "${INSTALL_DIR}/.git" ]]; then
  echo "==> Clonando repositorio Git en ${INSTALL_DIR}..."
  clone_args=()
  if [[ -n "${GIT_BRANCH}" ]]; then
    clone_args+=(--branch "${GIT_BRANCH}")
  fi
  tmp_clone="$(mktemp -d)"
  git clone "${clone_args[@]}" "${REPO_URL}" "${tmp_clone}"
  cp -a "${tmp_clone}/." "${INSTALL_DIR}/"
  rm -rf "${tmp_clone}"
elif [[ "${SOURCE_DIR}" != "${INSTALL_DIR}" ]]; then
  cp -a "${SOURCE_DIR}/." "${INSTALL_DIR}/"
  rm -rf "${INSTALL_DIR}/node_modules"
fi

chmod +x "${INSTALL_DIR}/scripts/verify_os_auth.py" "${INSTALL_DIR}/start_fastapi.sh" "${INSTALL_DIR}/install.sh" 2>/dev/null || true

echo "==> Instalando dependencias Node y compilando interfaz PWA..."
cd "${INSTALL_DIR}"
npm install --no-audit --no-fund
npm run build

if [[ "${RUNTIME_MODE}" == "fastapi" ]]; then
  echo "==> Configurando entorno virtual Python para backend FastAPI..."
  if [[ ! -d "${INSTALL_DIR}/.venv" ]]; then
    python3 -m venv "${INSTALL_DIR}/.venv"
  fi
  "${INSTALL_DIR}/.venv/bin/pip" install --quiet --upgrade pip
  "${INSTALL_DIR}/.venv/bin/pip" install --quiet -r "${INSTALL_DIR}/backend/requirements.txt"
fi

echo "==> Configurando regla PAM /etc/pam.d/anodo..."
if [[ "${PAM_COMMON_FILE}" == "system-auth" ]]; then
  cat > /etc/pam.d/anodo <<EOF
# Configuración PAM para el panel Ánodo (RHEL/Fedora)
auth       include      system-auth
account    include      system-auth
EOF
else
  cat > /etc/pam.d/anodo <<EOF
# Configuración PAM para el panel Ánodo
@include ${PAM_COMMON_FILE}
@include ${PAM_ACCT_FILE}
EOF
fi
chmod 644 /etc/pam.d/anodo

ENV_FILE="${INSTALL_DIR}/.env"
if [[ ! -f "${ENV_FILE}" ]]; then
  SESSION_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  echo "==> Generando ${ENV_FILE}..."
  cat > "${ENV_FILE}" <<EOF
NODE_ENV=production
PORT=${APP_PORT}
SESSION_SECRET=${SESSION_SECRET}

# Base de datos SQLite3 compartida
ANODO_DB_PATH=${INSTALL_DIR}/.anodo/anodo.db

# Autenticación nativa usando los mismos usuarios y contraseñas de Linux (PAM)
AUTH_MODE=pam
PAM_SERVICE=anodo

# Usuario(s) del SO permitidos para el primer inicio de sesión como Superadministrador
# (si queda vacío, se permiten cuentas en root/sudo/wheel)
INITIAL_SUPERADMIN=${INITIAL_ADMIN}

# Directorio permitido para proyectos FastAPI y sus entornos virtuales (venv)
FASTAPI_BASE_DIR=${INSTALL_DIR}/fastapi_apps

# Directorio raíz para el Visor de archivos y Baúl cifrado (EncFS)
FILE_BROWSER_ROOT=${INSTALL_DIR}
VAULT_BASE_DIR=${INSTALL_DIR}/baules_cifrados

# Nombre opcional del UPS USB si usas NUT (nut-client)
NUT_UPS_NAME=

# Alertas automáticas y bot de comandos por Telegram (opcional; también configurable desde la UI)
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
EOF
  chmod 600 "${ENV_FILE}"
else
  echo "==> Se conservó el archivo existente ${ENV_FILE}."
fi

echo "==> Instalando servicio systemd (${SERVICE_NAME}.service · modo ${RUNTIME_MODE})..."
if [[ "${RUNTIME_MODE}" == "fastapi" ]]; then
  EXEC_CMD="${INSTALL_DIR}/.venv/bin/uvicorn backend.main:app --host 0.0.0.0 --port ${APP_PORT}"
else
  NODE_BIN="$(command -v node)"
  EXEC_CMD="${NODE_BIN} --import tsx ${INSTALL_DIR}/server.ts"
fi

cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=Ánodo - Dashboard de servidor (FastAPI + SQLite3 + PWA)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=${EXEC_CMD}
Restart=always
RestartSec=3
NoNewPrivileges=false
StandardOutput=journal
StandardError=journal
SyslogIdentifier=${SERVICE_NAME}

# Nota: Se ejecuta como root para validar contraseñas del SO vía PAM (/etc/shadow),
# ajustar perfiles de energía, controlar systemd/OpenVPN y montar EncFS.
# Expón el panel detrás de Nginx/Caddy con HTTPS y firewall (ufw).

[Install]
WantedBy=multi-user.target
EOF

if [[ "${ENABLE_AUTO_UPDATE}" == "true" ]]; then
  echo "==> Configurando temporizador automático de actualizaciones (${UPDATE_TIMER_NAME}.timer)..."
  BRANCH_FLAG=""
  if [[ -n "${GIT_BRANCH}" ]]; then
    BRANCH_FLAG="--branch ${GIT_BRANCH}"
  fi
  cat > "/etc/systemd/system/${UPDATE_TIMER_NAME}.service" <<EOF
[Unit]
Description=Verificador y actualizador Git de Ánodo
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/env bash ${INSTALL_DIR}/install.sh --update --dir ${INSTALL_DIR} ${BRANCH_FLAG}
StandardOutput=journal
StandardError=journal
SyslogIdentifier=${UPDATE_TIMER_NAME}
EOF

  cat > "/etc/systemd/system/${UPDATE_TIMER_NAME}.timer" <<EOF
[Unit]
Description=Verificar actualizaciones de Ánodo vía Git cada 15 minutos

[Timer]
OnBootSec=5min
OnUnitActiveSec=15min
Persistent=true

[Install]
WantedBy=timers.target
EOF
fi

systemctl daemon-reload
systemctl enable --now "${SERVICE_NAME}"

if [[ "${ENABLE_AUTO_UPDATE}" == "true" ]]; then
  systemctl enable --now "${UPDATE_TIMER_NAME}.timer"
fi

IP_ADDR="$(hostname -I 2>/dev/null | awk '{print $1}' || echo '127.0.0.1')"
echo ""
echo "=================================================================="
echo "  Ánodo se ha instalado y está activo (${RUNTIME_MODE})."
echo "=================================================================="
echo "  URL local:          http://localhost:${APP_PORT}"
echo "  URL red:            http://${IP_ADDR}:${APP_PORT}"
echo "  Base SQLite3:       ${INSTALL_DIR}/.anodo/anodo.db"
echo "  Autenticación:      PAM nativo (/etc/pam.d/anodo)"
echo "  Admin inicial:      ${INITIAL_ADMIN:-usuarios en root/sudo/wheel}"
echo "  Estado:             sudo systemctl status ${SERVICE_NAME}"
echo "  Registros:          sudo journalctl -u ${SERVICE_NAME} -f"
echo "  Buscar cambios:     sudo bash ${INSTALL_DIR}/install.sh --check-update --dir ${INSTALL_DIR}"
echo "  Actualizar ahora:   sudo bash ${INSTALL_DIR}/install.sh --update --dir ${INSTALL_DIR}"
if [[ "${ENABLE_AUTO_UPDATE}" == "true" ]]; then
  echo "  Auto-update:        activo cada 15 min (sudo systemctl status ${UPDATE_TIMER_NAME}.timer)"
fi
echo "=================================================================="
echo ""
echo "Recomendación: expón el panel detrás de Nginx o Caddy con HTTPS"
echo "(habilitando Upgrade para WebSocket en /ws) para instalar la PWA en tu teléfono."
