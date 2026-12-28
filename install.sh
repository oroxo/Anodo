#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec bash "$0" "$@"
fi
set -euo pipefail

# ==============================================================================
# Instalador y actualizador automatizado de Ánodo (FastAPI + SQLite3 + PWA)
# Compatible con Ubuntu/Debian y RHEL/CentOS/Rocky/Fedora.
#
# Uso:
#   sudo bash install.sh
#   sudo bash install.sh --dir /opt/anodo --port 3000 --admin usuario_sudo
#   sudo bash install.sh --ssl-domain panel.ejemplo.com --ssl-email admin@ejemplo.com --ssl-auto-renew
#   sudo bash install.sh --repo https://github.com/usuario/anodo.git --branch main
#   sudo bash install.sh --update [--dir /opt/anodo] [--branch main]
#   sudo bash install.sh --check-update [--dir /opt/anodo] [--branch main]
#   sudo bash install.sh --auto-update   # Activa systemd timer cada 15 min
#   bash install.sh --ssh usuario@servidor [--ssh-port 22] [--ssh-key ~/.ssh/id_ed25519]
#   sudo bash install.sh --uninstall
# ==============================================================================

INSTALL_DIR="/opt/anodo"
APP_PORT="3000"
INITIAL_ADMIN=""
SERVICE_NAME="anodo"
UPDATE_TIMER_NAME="anodo-update"
SSL_RENEW_TIMER_NAME="anodo-ssl-renew"
SSL_DOMAIN=""
SSL_EMAIL=""
SSL_WEBROOT=""
SSL_MODE=""
DUCKDNS_TOKEN="${DUCKDNS_TOKEN:-}"
SSL_AUTO_RENEW="false"
SSL_STAGING="false"
SSL_CERT_PATH=""
SSL_KEY_PATH=""
RUNTIME_MODE="fastapi"
REPO_URL=""
GIT_BRANCH=""
PREBUILT_DIST=""
SSH_TARGET=""
SSH_PORT="22"
SSH_KEY=""
NO_GIT="false"
UPDATE_SOURCE_DIR=""
ENABLE_AUTO_UPDATE="false"
MODE="install"
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_SSH_TMP_DIR=""
_SSH_CTRL_SOCK=""
_SSH_CLEANUP_PORT=""
_SSH_CLEANUP_TARGET=""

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
    --dist)
      PREBUILT_DIST="$2"
      if [[ -e "${PREBUILT_DIST}" ]]; then
        if [[ -d "${PREBUILT_DIST}" ]]; then
          PREBUILT_DIST="$(cd "${PREBUILT_DIST}" && pwd)"
        else
          PREBUILT_DIST="$(cd "$(dirname "${PREBUILT_DIST}")" && pwd)/$(basename "${PREBUILT_DIST}")"
        fi
      fi
      shift 2
      ;;
    --ssh)
      SSH_TARGET="$2"
      shift 2
      ;;
    --ssh-port)
      SSH_PORT="$2"
      shift 2
      ;;
    --ssh-key)
      SSH_KEY="$2"
      shift 2
      ;;
    --no-git)
      NO_GIT="true"
      shift
      ;;
    --source-dir)
      UPDATE_SOURCE_DIR="$2"
      if [[ -d "${UPDATE_SOURCE_DIR}" ]]; then
        UPDATE_SOURCE_DIR="$(cd "${UPDATE_SOURCE_DIR}" && pwd)"
      fi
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
    --ssl-domain)
      SSL_DOMAIN="$2"
      shift 2
      ;;
    --ssl-email)
      SSL_EMAIL="$2"
      shift 2
      ;;
    --ssl-webroot)
      SSL_WEBROOT="$2"
      shift 2
      ;;
    --ssl-mode)
      SSL_MODE="$2"
      shift 2
      ;;
    --duckdns-token)
      DUCKDNS_TOKEN="$2"
      shift 2
      ;;
    --ssl-auto-renew)
      SSL_AUTO_RENEW="true"
      shift
      ;;
    --ssl-staging)
      SSL_STAGING="true"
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
  --runtime <modo>        Backend a ejecutar: fastapi (único backend disponible)
  --dist <ruta>           Carpeta dist/ o archivo .tar.gz precompilado (útil en i386/32 bits)
  --ssh <usuario@host>    Compila en este equipo cliente (x64/arm64) e instala/actualiza/desinstala vía SSH
  --ssh-port <puerto>     Puerto SSH para --ssh (por defecto: 22)
  --ssh-key <ruta>        Clave privada SSH opcional para --ssh
  --no-git                Omite las operaciones Git al actualizar (útil con paquete local o remoto)
  --repo <url>            URL Git del repositorio (opcional para clonar/actualizar)
  --branch <rama>         Rama Git a seguir (por defecto: rama actual o main)
  --check-update          Verifica cambios en Git (con --ssh, lo ejecuta en este equipo cliente)
  --update                Actualiza y republica (con --ssh, usa Git en el cliente y sube el paquete)
  --auto-update           Instala un systemd timer/cron que ejecuta --update cada 15 min
  --ssl-domain <dominio>  Solicita certificado Let's Encrypt para el dominio y activa HTTPS en la interfaz
  --ssl-email <correo>    Correo requerido por Let's Encrypt junto con --ssl-domain
  --ssl-mode <modo>       Método ACME: uvicorn (HTTP-01 por defecto), apache, standalone, webroot o duckdns (DNS-01 sin puerto 80)
  --duckdns-token <token> Token de DuckDNS para validación DNS-01 (permite HTTPS sin abrir el puerto 80)
  --ssl-webroot <ruta>    Usa modo webroot de certbot en lugar de uvicorn/standalone (puerto 80 en uso)
  --ssl-auto-renew        Configura renovación automática (systemd timer o cron) con recarga del servicio
  --ssl-staging           Usa el entorno de pruebas (staging) de Let's Encrypt
  --uninstall             Elimina el servicio, tareas de actualización y regla PAM (no requiere Git)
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

normalize_ssh_target() {
  if [[ -z "${SSH_TARGET}" ]]; then
    return 0
  fi
  local raw="${SSH_TARGET}"
  # Permitir ssh://usuario@servidor:puerto
  if [[ "${raw}" == ssh://* ]]; then
    raw="${raw#ssh://}"
    raw="${raw%%/*}"
  fi
  # Permitir usuario@servidor:puerto (sin afectar direcciones IPv6 con múltiples ':')
  if [[ "${raw}" =~ ^([^:]+):([0-9]{1,5})$ ]]; then
    SSH_TARGET="${BASH_REMATCH[1]}"
    if [[ "${SSH_PORT}" == "22" ]]; then
      SSH_PORT="${BASH_REMATCH[2]}"
    fi
  else
    SSH_TARGET="${raw}"
  fi
}

validate_ssh_target() {
  local target="$1"
  if [[ -n "$target" ]]; then
    if [[ "$target" == -* ]] || ! [[ "$target" =~ ^[a-zA-Z0-9._-]+(@[a-zA-Z0-9._:-]+)?$ ]]; then
      echo "Error: destino SSH inválido: ${target} (usa formato usuario@servidor o usuario@servidor:puerto)" >&2
      exit 1
    fi
  fi
}

validate_admin_name() {
  local u="$1"
  if [[ -n "$u" ]]; then
    if ! [[ "$u" =~ ^[a-zA-Z0-9._-]{1,64}$ ]]; then
      echo "Error: nombre de usuario administrador inválido: ${u}" >&2
      exit 1
    fi
  fi
}

validate_domain() {
  local d="$1"
  if [[ -n "$d" ]]; then
    if ! [[ "$d" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$ ]]; then
      echo "Error: dominio inválido para --ssl-domain: ${d} (usa formato panel.ejemplo.com sin http/https ni ruta)" >&2
      exit 1
    fi
  fi
}

validate_email() {
  local e="$1"
  if [[ -n "$e" ]]; then
    if ! [[ "$e" =~ ^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$ ]]; then
      echo "Error: correo inválido para --ssl-email: ${e}" >&2
      exit 1
    fi
  fi
}

normalize_ssh_target
validate_branch "${GIT_BRANCH}"
validate_repo "${REPO_URL}"
validate_ssh_target "${SSH_TARGET}"
validate_admin_name "${INITIAL_ADMIN}"
validate_domain "${SSL_DOMAIN}"
validate_email "${SSL_EMAIL}"

if [[ -n "${SSL_DOMAIN}" && -z "${SSL_EMAIL}" && "${MODE}" != "uninstall" && "${MODE}" != "check" ]]; then
  echo "Error: --ssl-email <correo> es obligatorio cuando se usa --ssl-domain." >&2
  exit 1
fi
if [[ -n "${SSL_WEBROOT}" && -z "${SSL_DOMAIN}" ]]; then
  echo "Error: --ssl-webroot requiere especificar --ssl-domain." >&2
  exit 1
fi
if [[ -n "${SSL_MODE}" && "${SSL_MODE}" != "uvicorn" && "${SSL_MODE}" != "standalone" && "${SSL_MODE}" != "webroot" && "${SSL_MODE}" != "apache" && "${SSL_MODE}" != "duckdns" ]]; then
  echo "Error: --ssl-mode debe ser 'uvicorn', 'apache', 'standalone', 'webroot' o 'duckdns'." >&2
  exit 1
fi
if [[ -n "${DUCKDNS_TOKEN}" ]]; then
  if ! [[ "${DUCKDNS_TOKEN}" =~ ^[a-zA-Z0-9-]{8,128}$ ]]; then
    echo "Error: formato inválido para --duckdns-token." >&2
    exit 1
  fi
  if [[ -z "${SSL_DOMAIN}" ]]; then
    echo "Error: --duckdns-token requiere especificar --ssl-domain." >&2
    exit 1
  fi
fi
if [[ "${SSL_MODE}" == "duckdns" && -n "${SSL_DOMAIN}" ]]; then
  if ! [[ "${SSL_DOMAIN,,}" =~ \.duckdns\.org$ ]]; then
    echo "Error: --ssl-mode duckdns requiere un dominio *.duckdns.org (recibido: ${SSL_DOMAIN})." >&2
    exit 1
  fi
fi

detect_arch() {
  local arch=""
  if command -v dpkg >/dev/null 2>&1; then
    arch="$(dpkg --print-architecture 2>/dev/null || true)"
  fi
  if [[ -z "${arch}" ]]; then
    arch="$(uname -m 2>/dev/null || echo 'unknown')"
  fi
  echo "${arch}"
}

supports_nodesource_arch() {
  local arch="$1"
  case "${arch}" in
    amd64|x86_64|arm64|aarch64)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

node_major_version() {
  if ! command -v node >/dev/null 2>&1; then
    echo "0"
    return
  fi
  local v
  v="$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1 || echo '0')"
  if [[ "${v}" =~ ^[0-9]+$ ]]; then
    echo "${v}"
  else
    echo "0"
  fi
}

install_python_deps() {
  local target_dir="$1"
  if [[ ! -d "${target_dir}/.venv" ]]; then
    echo "==> Creando entorno virtual Python .venv..."
    python3 -m venv "${target_dir}/.venv"
  fi
  local pip_bin="${target_dir}/.venv/bin/pip"
  "${pip_bin}" install --quiet --upgrade pip 2>/dev/null || true
  if ! "${pip_bin}" install --quiet -r "${target_dir}/backend/requirements.txt"; then
    echo "Nota: no se pudieron instalar extras compilados de uvicorn[standard] en ${HOST_ARCH}; instalando dependencias base compatibles..."
    "${pip_bin}" install --quiet \
      "fastapi>=0.115.0,<1.0.0" \
      "pydantic>=2.7.0,<3.0.0" \
      "uvicorn>=0.30.0,<1.0.0" \
      "websockets>=12.0,<15.0"
  fi
}

apply_prebuilt_dist() {
  local source_path="$1"
  local target_dir="$2"
  if [[ -z "${source_path}" ]]; then
    return 1
  fi
  if [[ ! -e "${source_path}" ]]; then
    echo "Error: no existe la ruta indicada en --dist: ${source_path}" >&2
    exit 1
  fi
  if [[ -d "${source_path}" && -d "${target_dir}/dist" ]]; then
    local abs_src abs_dst
    abs_src="$(cd "${source_path}" && pwd)"
    abs_dst="$(cd "${target_dir}/dist" && pwd)"
    if [[ "${abs_src}" == "${abs_dst}" && -f "${abs_dst}/index.html" ]]; then
      echo "==> Frontend PWA ya ubicado en ${abs_dst}."
      return 0
    fi
  fi
  echo "==> Instalando frontend PWA precompilado desde ${source_path}..."
  rm -rf "${target_dir}/dist"
  mkdir -p "${target_dir}/dist"
  if [[ -d "${source_path}" ]]; then
    cp -a "${source_path}/." "${target_dir}/dist/"
  else
    tar -xf "${source_path}" -C "${target_dir}/dist"
    # Si el tar contenía una carpeta raíz dist/, subir su contenido un nivel
    if [[ ! -f "${target_dir}/dist/index.html" && -f "${target_dir}/dist/dist/index.html" ]]; then
      local tmp_dist
      tmp_dist="$(mktemp -d)"
      cp -a "${target_dir}/dist/dist/." "${tmp_dist}/"
      rm -rf "${target_dir}/dist"
      mv "${tmp_dist}" "${target_dir}/dist"
    fi
  fi
  if [[ ! -f "${target_dir}/dist/index.html" ]]; then
    echo "Error: la ruta --dist no contiene un index.html válido." >&2
    exit 1
  fi
  return 0
}

generate_session_secret() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c "import secrets; print(secrets.token_hex(32))"
  elif command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  elif command -v node >/dev/null 2>&1; then
    node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  else
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

detect_init_system() {
  if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
    echo "systemd"
  elif command -v update-rc.d >/dev/null 2>&1 && [[ -d /etc/init.d ]]; then
    echo "sysvinit"
  elif command -v rc-service >/dev/null 2>&1 && command -v rc-update >/dev/null 2>&1; then
    echo "openrc"
  elif [[ -d /etc/init.d ]]; then
    echo "sysvinit"
  else
    echo "standalone"
  fi
}

is_anodo_service_active() {
  local init_sys="$1"
  local pid_file="/run/${SERVICE_NAME}.pid"
  case "${init_sys}" in
    systemd)
      systemctl is-active --quiet "${SERVICE_NAME}"
      ;;
    sysvinit)
      if [[ -x "/etc/init.d/${SERVICE_NAME}" ]]; then
        "/etc/init.d/${SERVICE_NAME}" status >/dev/null 2>&1
      else
        return 1
      fi
      ;;
    openrc)
      rc-service "${SERVICE_NAME}" status >/dev/null 2>&1
      ;;
    standalone)
      if [[ -f "${pid_file}" ]]; then
        local pid
        pid="$(cat "${pid_file}" 2>/dev/null || true)"
        [[ "${pid}" =~ ^[0-9]+$ ]] && kill -0 "${pid}" 2>/dev/null
      else
        return 1
      fi
      ;;
    *)
      return 1
      ;;
  esac
}

restart_anodo_service() {
  local init_sys="$1"
  local target_dir="$2"
  case "${init_sys}" in
    systemd)
      systemctl daemon-reload
      systemctl enable "${SERVICE_NAME}"
      systemctl restart "${SERVICE_NAME}"
      ;;
    sysvinit)
      if command -v update-rc.d >/dev/null 2>&1; then
        update-rc.d "${SERVICE_NAME}" defaults >/dev/null 2>&1 || true
      fi
      "/etc/init.d/${SERVICE_NAME}" restart
      ;;
    openrc)
      rc-update add "${SERVICE_NAME}" default >/dev/null 2>&1 || true
      rc-service "${SERVICE_NAME}" restart
      ;;
    standalone)
      if [[ -x "${target_dir}/run_anodo.sh" ]]; then
        "${target_dir}/run_anodo.sh" restart
      else
        echo "Error: no se encontró ${target_dir}/run_anodo.sh." >&2
        exit 1
      fi
      ;;
  esac
}

HOST_ARCH="$(detect_arch)"
INIT_SYSTEM="$(detect_init_system)"
NODE_ARCH_SUPPORTED="false"
if supports_nodesource_arch "${HOST_ARCH}"; then
  NODE_ARCH_SUPPORTED="true"
fi

if [[ "${RUNTIME_MODE}" != "fastapi" ]]; then
  echo "Error: el backend de Node.js fue eliminado; Ánodo usa únicamente '--runtime fastapi'." >&2
  exit 1
fi

cleanup_ssh() {
  if [[ -n "${_SSH_CTRL_SOCK}" && -n "${_SSH_CLEANUP_TARGET}" && -n "${_SSH_CLEANUP_PORT}" ]]; then
    ssh -p "${_SSH_CLEANUP_PORT}" -O exit -o "ControlPath=${_SSH_CTRL_SOCK}" "${_SSH_CLEANUP_TARGET}" >/dev/null 2>&1 || true
  fi
  if [[ -n "${_SSH_TMP_DIR}" && -d "${_SSH_TMP_DIR}" ]]; then
    rm -rf "${_SSH_TMP_DIR}"
  fi
}

package_source_bundle() {
  local src_dir="$1"
  local out_tar="$2"
  COPYFILE_DISABLE=1 tar -czf "${out_tar}" \
    --exclude='./node_modules' \
    --exclude='./.venv' \
    --exclude='./.git' \
    --exclude='./.anodo' \
    --exclude='./.env' \
    --exclude='./.env.local' \
    --exclude='./.env.development' \
    --exclude='./.env.production' \
    --exclude='./.env.staging' \
    --exclude='./.env.test' \
    --exclude='./fastapi_apps' \
    --exclude='./baules_cifrados' \
    --exclude='./dev-dist' \
    --exclude='./coverage' \
    --exclude='./dist' \
    --exclude='*.log' \
    --exclude='.DS_Store' \
    -C "${src_dir}" .
}

run_local_git_sync() {
  local check_only="$1"
  local repo_dir="${SOURCE_DIR}"

  if [[ ! -d "${repo_dir}/.git" ]]; then
    echo "Error: ${repo_dir} no es un repositorio Git en esta máquina cliente. Clona el repositorio aquí o usa --no-git para subir los archivos actuales." >&2
    exit 1
  fi
  if ! command -v git >/dev/null 2>&1; then
    echo "Error: 'git' no está instalado en esta máquina cliente." >&2
    exit 1
  fi

  local branch="${GIT_BRANCH}"
  if [[ -z "${branch}" ]]; then
    branch="$(git -C "${repo_dir}" rev-parse --abbrev-ref HEAD 2>/dev/null || echo 'main')"
    if [[ "${branch}" == "HEAD" || -z "${branch}" ]]; then
      branch="main"
    fi
  fi
  validate_branch "${branch}"

  local fetch_target="origin"
  local remote_ref="origin/${branch}"
  if [[ -n "${REPO_URL}" ]]; then
    fetch_target="${REPO_URL}"
    remote_ref="FETCH_HEAD"
  fi

  echo "==> Verificando actualizaciones Git en esta máquina cliente (${fetch_target} · rama ${branch})..."
  git -C "${repo_dir}" fetch --prune "${fetch_target}" "${branch}"

  local local_rev remote_rev
  local_rev="$(git -C "${repo_dir}" rev-parse HEAD)"
  remote_rev="$(git -C "${repo_dir}" rev-parse "${remote_ref}")"

  if [[ "${local_rev}" == "${remote_rev}" ]]; then
    echo "==> El repositorio local ya está en la última revisión (${local_rev:0:8})."
    return 0
  fi

  echo "==> Nueva versión disponible en Git: ${local_rev:0:8} -> ${remote_rev:0:8}"
  git -C "${repo_dir}" log --oneline --max-count=10 "${local_rev}..${remote_rev}" || true

  if [[ "${check_only}" == "true" ]]; then
    local ssh_hint="bash install.sh --ssh ${SSH_TARGET}"
    if [[ "${SSH_PORT}" != "22" ]]; then
      ssh_hint+=" --ssh-port ${SSH_PORT}"
    fi
    ssh_hint+=" --dir ${INSTALL_DIR} --port ${APP_PORT} --branch ${branch} --update"
    echo "==> Ejecuta '${ssh_hint}' para actualizar desde esta máquina cliente."
    return 10
  fi

  if ! git -C "${repo_dir}" diff --quiet || ! git -C "${repo_dir}" diff --cached --quiet; then
    echo "Error: hay modificaciones locales sin confirmar en ${repo_dir}. Confírmalas o descártalas antes de actualizar." >&2
    exit 1
  fi

  echo "==> Descargando cambios en esta máquina cliente (fast-forward)..."
  git -C "${repo_dir}" pull --ff-only "${fetch_target}" "${branch}"
  return 0
}

run_remote_ssh() {
  if ! [[ "${SSH_PORT}" =~ ^[0-9]+$ ]] || (( SSH_PORT < 1 || SSH_PORT > 65535 )); then
    echo "Error: --ssh-port debe ser un número entre 1 y 65535." >&2
    exit 1
  fi
  if ! [[ "${APP_PORT}" =~ ^[0-9]+$ ]] || (( APP_PORT < 1 || APP_PORT > 65535 )); then
    echo "Error: --port debe ser un número entre 1 y 65535." >&2
    exit 1
  fi
  if [[ -n "${SSH_KEY}" && ! -f "${SSH_KEY}" ]]; then
    echo "Error: no se encontró la clave SSH: ${SSH_KEY}" >&2
    exit 1
  fi

  # --check-update vía SSH siempre consulta Git en la máquina cliente (sin tocar el servidor)
  if [[ "${MODE}" == "check" ]]; then
    run_local_git_sync "true"
    return $?
  fi

  if ! command -v ssh >/dev/null 2>&1; then
    echo "Error: 'ssh' no está instalado en este equipo cliente." >&2
    exit 1
  fi
  if [[ "${MODE}" != "uninstall" ]] && ! command -v tar >/dev/null 2>&1; then
    echo "Error: 'tar' no está instalado en este equipo cliente." >&2
    exit 1
  fi

  _SSH_TMP_DIR="$(mktemp -d /tmp/anodo-ssh.XXXXXX)"
  _SSH_CTRL_SOCK="${_SSH_TMP_DIR}/ctrl"
  _SSH_CLEANUP_PORT="${SSH_PORT}"
  _SSH_CLEANUP_TARGET="${SSH_TARGET}"
  local -a ssh_opts=(
    -p "${SSH_PORT}"
    -o "ControlMaster=auto"
    -o "ControlPath=${_SSH_CTRL_SOCK}"
    -o "ControlPersist=60"
  )
  if [[ -n "${SSH_KEY}" ]]; then
    ssh_opts+=(-i "${SSH_KEY}")
  fi
  trap cleanup_ssh EXIT

  local remote_stage="/tmp/anodo-deploy-$(date +%s)-$$"
  local remote_stage_q
  remote_stage_q="$(printf '%q' "${remote_stage}")"

  # --uninstall vía SSH: sube install.sh del cliente para no depender de Git ni del script previo en el servidor
  if [[ "${MODE}" == "uninstall" ]]; then
    echo "==> Subiendo script de desinstalación y eliminando servicios de Ánodo en ${SSH_TARGET}..."
    ssh "${ssh_opts[@]}" "${SSH_TARGET}" "mkdir -p ${remote_stage_q} && cat > ${remote_stage_q}/install.sh" < "${SOURCE_DIR}/install.sh"
    local cmd_uninst
    cmd_uninst="rc=0; if [ \"\$(id -u)\" -eq 0 ]; then bash ${remote_stage_q}/install.sh --uninstall --dir $(printf '%q' "${INSTALL_DIR}") || rc=\$?; else sudo bash ${remote_stage_q}/install.sh --uninstall --dir $(printf '%q' "${INSTALL_DIR}") || rc=\$?; fi; rm -rf ${remote_stage_q}; exit \$rc"
    ssh -t "${ssh_opts[@]}" "${SSH_TARGET}" "${cmd_uninst}"
    return $?
  fi

  # En --update vía SSH, sincronizar Git en la máquina cliente (salvo --no-git)
  if [[ "${MODE}" == "update" && "${NO_GIT}" != "true" ]]; then
    run_local_git_sync "false"
  fi

  # Escapar argumentos comunes para ejecución remota segura (sin --repo ni --branch en --update)
  local -a forward_args=(--dir "${INSTALL_DIR}" --port "${APP_PORT}" --runtime "${RUNTIME_MODE}")
  if [[ -n "${INITIAL_ADMIN}" ]]; then
    forward_args+=(--admin "${INITIAL_ADMIN}")
  fi
  if [[ "${MODE}" != "update" ]]; then
    if [[ -n "${REPO_URL}" ]]; then
      forward_args+=(--repo "${REPO_URL}")
    fi
    if [[ -n "${GIT_BRANCH}" ]]; then
      forward_args+=(--branch "${GIT_BRANCH}")
    fi
  fi
  if [[ "${ENABLE_AUTO_UPDATE}" == "true" ]]; then
    forward_args+=(--auto-update)
  fi
  if [[ -n "${SSL_DOMAIN}" ]]; then
    forward_args+=(--ssl-domain "${SSL_DOMAIN}" --ssl-email "${SSL_EMAIL}")
  fi
  if [[ -n "${SSL_WEBROOT}" ]]; then
    forward_args+=(--ssl-webroot "${SSL_WEBROOT}")
  fi
  if [[ -n "${SSL_MODE}" ]]; then
    forward_args+=(--ssl-mode "${SSL_MODE}")
  fi
  if [[ -n "${DUCKDNS_TOKEN}" ]]; then
    forward_args+=(--duckdns-token "${DUCKDNS_TOKEN}")
  fi
  if [[ "${SSL_AUTO_RENEW}" == "true" ]]; then
    forward_args+=(--ssl-auto-renew)
  fi
  if [[ "${SSL_STAGING}" == "true" ]]; then
    forward_args+=(--ssl-staging)
  fi

  local remote_args_str=""
  local arg
  for arg in "${forward_args[@]}"; do
    remote_args_str+=" $(printf '%q' "${arg}")"
  done

  # Compilar frontend PWA en la máquina cliente (o usar --dist ya provisto)
  local local_dist_dir=""
  if [[ -n "${PREBUILT_DIST}" ]]; then
    echo "==> Usando compilación previa indicada en --dist: ${PREBUILT_DIST}"
    if [[ -d "${PREBUILT_DIST}" ]]; then
      local_dist_dir="${PREBUILT_DIST}"
    else
      local_dist_dir="${_SSH_TMP_DIR}/dist_in"
      mkdir -p "${local_dist_dir}"
      tar -xf "${PREBUILT_DIST}" -C "${local_dist_dir}"
      if [[ ! -f "${local_dist_dir}/index.html" && -f "${local_dist_dir}/dist/index.html" ]]; then
        local_dist_dir="${local_dist_dir}/dist"
      fi
    fi
    if [[ ! -f "${local_dist_dir}/index.html" ]]; then
      echo "Error: la ruta --dist no contiene un index.html válido." >&2
      exit 1
    fi
  else
    if ! command -v npm >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
      echo "Error: necesitas Node.js >=20 y npm en esta máquina cliente para compilar el frontend." >&2
      exit 1
    fi
    if [[ "$(node_major_version)" -lt 20 ]]; then
      echo "Error: Node.js en esta máquina cliente debe ser >=20 (detectado: $(node -v))." >&2
      exit 1
    fi
    echo "==> Compilando interfaz PWA en esta máquina cliente (${HOST_ARCH})..."
    (
      cd "${SOURCE_DIR}"
      if [[ ! -d "node_modules" ]]; then
        echo "==> Instalando dependencias Node locales..."
        npm install --no-audit --no-fund
      fi
      npm run build
    )
    if [[ ! -f "${SOURCE_DIR}/dist/index.html" ]]; then
      echo "Error: la compilación no generó ${SOURCE_DIR}/dist/index.html." >&2
      exit 1
    fi
    local_dist_dir="${SOURCE_DIR}/dist"
  fi

  local bundle_tar="${_SSH_TMP_DIR}/anodo-bundle.tar.gz"
  local dist_tar="${_SSH_TMP_DIR}/dist.tar.gz"
  echo "==> Empaquetando aplicación y frontend compilado (sin secretos ni datos locales)..."
  package_source_bundle "${SOURCE_DIR}" "${bundle_tar}"
  COPYFILE_DISABLE=1 tar -czf "${dist_tar}" -C "${local_dist_dir}" .

  echo "==> Subiendo paquete a ${SSH_TARGET} (puerto ${SSH_PORT})..."
  ssh "${ssh_opts[@]}" "${SSH_TARGET}" "mkdir -p ${remote_stage_q}/dist && cat > ${remote_stage_q}/anodo-bundle.tar.gz" < "${bundle_tar}"
  ssh "${ssh_opts[@]}" "${SSH_TARGET}" "cat > ${remote_stage_q}/dist.tar.gz" < "${dist_tar}"

  if [[ "${MODE}" == "update" ]]; then
    echo "==> Aplicando actualización en ${SSH_TARGET} (sin usar Git en el servidor)..."
    local cmd_upd
    cmd_upd="rc=0; (set -e; tar -xzf ${remote_stage_q}/anodo-bundle.tar.gz -C ${remote_stage_q}; tar -xzf ${remote_stage_q}/dist.tar.gz -C ${remote_stage_q}/dist; rm -f ${remote_stage_q}/anodo-bundle.tar.gz ${remote_stage_q}/dist.tar.gz; if [ \"\$(id -u)\" -eq 0 ]; then bash ${remote_stage_q}/install.sh --update --no-git --source-dir ${remote_stage_q} --dist ${remote_stage_q}/dist${remote_args_str}; else sudo bash ${remote_stage_q}/install.sh --update --no-git --source-dir ${remote_stage_q} --dist ${remote_stage_q}/dist${remote_args_str}; fi) || rc=\$?; rm -rf ${remote_stage_q}; exit \$rc"
    ssh -t "${ssh_opts[@]}" "${SSH_TARGET}" "${cmd_upd}"
    return $?
  fi

  echo "==> Extrayendo y ejecutando instalador en ${SSH_TARGET}..."
  local cmd_install
  cmd_install="rc=0; (set -e; tar -xzf ${remote_stage_q}/anodo-bundle.tar.gz -C ${remote_stage_q}; tar -xzf ${remote_stage_q}/dist.tar.gz -C ${remote_stage_q}/dist; rm -f ${remote_stage_q}/anodo-bundle.tar.gz ${remote_stage_q}/dist.tar.gz; if [ \"\$(id -u)\" -eq 0 ]; then bash ${remote_stage_q}/install.sh --dist ${remote_stage_q}/dist${remote_args_str}; else sudo bash ${remote_stage_q}/install.sh --dist ${remote_stage_q}/dist${remote_args_str}; fi) || rc=\$?; rm -rf ${remote_stage_q}; exit \$rc"
  ssh -t "${ssh_opts[@]}" "${SSH_TARGET}" "${cmd_install}"
}

if [[ -n "${SSH_TARGET}" ]]; then
  run_remote_ssh
  exit $?
fi

if [[ "${MODE}" != "check" && "${EUID}" -ne 0 ]]; then
  echo "Error: ejecuta este comando con privilegios de administrador: sudo bash install.sh" >&2
  exit 1
fi

if [[ "${MODE}" == "uninstall" ]]; then
  echo "Desinstalando ${SERVICE_NAME} y tareas de actualización (${INIT_SYSTEM})..."
  if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl stop "${UPDATE_TIMER_NAME}.timer" 2>/dev/null || true
    systemctl disable "${UPDATE_TIMER_NAME}.timer" 2>/dev/null || true
    rm -f "/etc/systemd/system/${UPDATE_TIMER_NAME}.service"
    rm -f "/etc/systemd/system/${UPDATE_TIMER_NAME}.timer"
    systemctl stop "${SSL_RENEW_TIMER_NAME}.timer" 2>/dev/null || true
    systemctl disable "${SSL_RENEW_TIMER_NAME}.timer" 2>/dev/null || true
    rm -f "/etc/systemd/system/${SSL_RENEW_TIMER_NAME}.service"
    rm -f "/etc/systemd/system/${SSL_RENEW_TIMER_NAME}.timer"
    systemctl stop "${SERVICE_NAME}" 2>/dev/null || true
    systemctl disable "${SERVICE_NAME}" 2>/dev/null || true
    rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
    systemctl daemon-reload
  fi
  if [[ -x "/etc/init.d/${SERVICE_NAME}" ]]; then
    "/etc/init.d/${SERVICE_NAME}" stop 2>/dev/null || true
    if command -v update-rc.d >/dev/null 2>&1; then
      update-rc.d -f "${SERVICE_NAME}" remove 2>/dev/null || true
    fi
    if command -v rc-update >/dev/null 2>&1; then
      rc-update del "${SERVICE_NAME}" default 2>/dev/null || true
    fi
    rm -f "/etc/init.d/${SERVICE_NAME}"
  fi
  if [[ -x "${INSTALL_DIR}/run_anodo.sh" ]]; then
    "${INSTALL_DIR}/run_anodo.sh" stop 2>/dev/null || true
    rm -f "${INSTALL_DIR}/run_anodo.sh"
  fi
  rm -f "/etc/cron.d/${UPDATE_TIMER_NAME}" "/etc/cron.d/${SSL_RENEW_TIMER_NAME}" "/etc/letsencrypt/renewal-hooks/deploy/${SERVICE_NAME}-reload.sh" "/etc/letsencrypt/renewal-hooks/pre/${SERVICE_NAME}-uvicorn-acme-start.sh" "/etc/letsencrypt/renewal-hooks/post/${SERVICE_NAME}-uvicorn-acme-stop.sh" "/run/${SERVICE_NAME}-acme-uvicorn.pid" "/run/${SERVICE_NAME}.pid" "/etc/pam.d/anodo"
  echo "Servicios, tareas de actualización/renovación SSL y regla PAM eliminados. Los datos en ${INSTALL_DIR} y certificados en /etc/letsencrypt se conservaron."
  exit 0
fi

# ------------------------------------------------------------------------------
# Helper: Gestión de .env y certificados Let's Encrypt
# ------------------------------------------------------------------------------
upsert_env_var() {
  local env_file="$1"
  local key="$2"
  local val="$3"
  mkdir -p "$(dirname "${env_file}")"
  touch "${env_file}"
  chmod 600 "${env_file}"
  if grep -qE "^${key}=" "${env_file}"; then
    local tmp_env
    tmp_env="$(mktemp)"
    awk -v k="${key}" -v v="${val}" 'BEGIN{done=0} { if ($0 ~ "^" k "=") { print k "=" v; done=1 } else { print $0 } } END{ if (!done) print k "=" v }' "${env_file}" > "${tmp_env}"
    mv "${tmp_env}" "${env_file}"
    chmod 600 "${env_file}"
  else
    printf '\n%s=%s\n' "${key}" "${val}" >> "${env_file}"
  fi
}

read_env_var() {
  local env_file="$1"
  local key="$2"
  if [[ ! -f "${env_file}" ]]; then
    return 0
  fi
  grep -E "^${key}=" "${env_file}" | tail -n 1 | cut -d= -f2- | tr -d ' "\r' || true
}

CERTBOT_BIN=""

find_certbot_bin() {
  local candidate=""
  for candidate in \
    "$(command -v certbot 2>/dev/null || true)" \
    "/usr/bin/certbot" \
    "/usr/local/bin/certbot" \
    "/snap/bin/certbot" \
    "/opt/certbot/bin/certbot"; do
    if [[ -n "${candidate}" && -x "${candidate}" ]]; then
      if "${candidate}" --version >/dev/null 2>&1; then
        echo "${candidate}"
        return 0
      fi
    fi
  done
  return 1
}

install_certbot_via_venv() {
  local venv_dir="/opt/certbot"
  echo "==> Intentando instalar certbot en entorno virtual aislado (${venv_dir})..."
  if ! command -v python3 >/dev/null 2>&1; then
    return 1
  fi
  rm -rf "${venv_dir}"
  if ! python3 -m venv "${venv_dir}" 2>/dev/null; then
    if command -v apt-get >/dev/null 2>&1; then
      DEBIAN_FRONTEND=noninteractive apt-get install -y python3-venv || return 1
      python3 -m venv "${venv_dir}" || return 1
    else
      return 1
    fi
  fi
  if ! "${venv_dir}/bin/pip" install --quiet --upgrade pip 2>/dev/null; then
    true
  fi
  if ! "${venv_dir}/bin/pip" install --quiet certbot; then
    rm -rf "${venv_dir}"
    return 1
  fi
  ln -sf "${venv_dir}/bin/certbot" /usr/local/bin/certbot
  return 0
}

install_certbot() {
  local existing=""
  if existing="$(find_certbot_bin)"; then
    CERTBOT_BIN="${existing}"
    return 0
  fi

  local broken_path=""
  broken_path="$(command -v certbot 2>/dev/null || true)"
  if [[ -n "${broken_path}" ]]; then
    echo "Advertencia: se detectó '${broken_path}' pero no funciona ('certbot --version' falló). Intentando reinstalar..." >&2
  fi

  echo "==> Instalando certbot para Let's Encrypt..."
  local installed="false"

  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    if ! apt-get update -y; then
      echo "Advertencia: 'apt-get update' reportó errores en algún repositorio; intentando instalar certbot igualmente..." >&2
    fi
    if apt-get install -y certbot || apt-get install -y --no-install-recommends certbot; then
      installed="true"
    elif [[ -n "${broken_path}" && "${broken_path}" == /usr/bin/certbot ]]; then
      apt-get install --reinstall -y certbot && installed="true" || true
    fi
  elif command -v dnf >/dev/null 2>&1; then
    if dnf install -y certbot; then
      installed="true"
    else
      echo "==> Habilitando repositorio EPEL e intentando instalar certbot..."
      dnf install -y epel-release || true
      dnf makecache -y || true
      if dnf install -y certbot; then
        installed="true"
      fi
    fi
  elif command -v yum >/dev/null 2>&1; then
    if yum install -y certbot; then
      installed="true"
    else
      echo "==> Habilitando repositorio EPEL e intentando instalar certbot..."
      yum install -y epel-release || true
      yum makecache -y || true
      if yum install -y certbot; then
        installed="true"
      fi
    fi
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache certbot && installed="true" || true
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm certbot && installed="true" || true
  fi

  if [[ "${installed}" != "true" ]] || ! existing="$(find_certbot_bin)"; then
    if command -v snap >/dev/null 2>&1; then
      echo "==> Intentando instalar certbot mediante snap..."
      if snap install --classic certbot; then
        if [[ -x /snap/bin/certbot ]]; then
          ln -sf /snap/bin/certbot /usr/local/bin/certbot
        fi
        installed="true"
      fi
    fi
  fi

  if ! existing="$(find_certbot_bin)"; then
    if install_certbot_via_venv; then
      installed="true"
    fi
  fi

  if ! existing="$(find_certbot_bin)"; then
    echo "Error: no se pudo instalar o ejecutar certbot automáticamente." >&2
    echo "       Instálalo manualmente (apt/dnf+epel/snap/pip) y verifica con: certbot --version" >&2
    exit 1
  fi

  CERTBOT_BIN="${existing}"
  echo "==> Certbot listo: ${CERTBOT_BIN} ($("${CERTBOT_BIN}" --version 2>&1 | head -n 1))"
}

has_apache_server() {
  command -v apache2 >/dev/null 2>&1 \
    || command -v httpd >/dev/null 2>&1 \
    || command -v apache2ctl >/dev/null 2>&1 \
    || command -v apachectl >/dev/null 2>&1
}

detect_apache_webroot() {
  local docroot=""
  local ctl=""
  if command -v apache2ctl >/dev/null 2>&1; then
    ctl="apache2ctl"
  elif command -v apachectl >/dev/null 2>&1; then
    ctl="apachectl"
  fi
  if [[ -n "${ctl}" ]]; then
    docroot="$("${ctl}" -S 2>/dev/null | sed -nE 's/.*Main DocumentRoot: "([^"]+)".*/\1/p' | head -n 1 || true)"
  fi
  if [[ -n "${docroot}" && -d "${docroot}" ]]; then
    echo "${docroot}"
    return 0
  fi
  local candidate=""
  for candidate in "/var/www/html" "/srv/http" "/var/www/localhost/htdocs"; do
    if [[ -d "${candidate}" ]]; then
      echo "${candidate}"
      return 0
    fi
  done
  return 1
}

has_certbot_apache_plugin() {
  local certbot_bin="$1"
  "${certbot_bin}" plugins --text 2>/dev/null | grep -qiE '^\*[[:space:]]*apache[[:space:]]*$'
}

install_certbot_apache_plugin() {
  local certbot_bin="$1"
  if has_certbot_apache_plugin "${certbot_bin}"; then
    return 0
  fi

  echo "==> Instalando plugin de Apache para Certbot..."
  if [[ "${certbot_bin}" == "/opt/certbot/bin/certbot" || "$(readlink -f "${certbot_bin}" 2>/dev/null || true)" == "/opt/certbot/bin/certbot" ]]; then
    /opt/certbot/bin/pip install --quiet certbot-apache || true
  elif command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y || true
    apt-get install -y python3-certbot-apache || apt-get install -y --no-install-recommends python3-certbot-apache || true
  elif command -v dnf >/dev/null 2>&1; then
    if ! dnf install -y python3-certbot-apache; then
      dnf install -y epel-release || true
      dnf makecache -y || true
      dnf install -y python3-certbot-apache || true
    fi
  elif command -v yum >/dev/null 2>&1; then
    if ! yum install -y python3-certbot-apache; then
      yum install -y epel-release || true
      yum makecache -y || true
      yum install -y python3-certbot-apache || true
    fi
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache certbot-apache || true
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm certbot-apache || true
  fi

  if has_certbot_apache_plugin "${certbot_bin}"; then
    return 0
  fi
  return 1
}

setup_ssl_deploy_hook() {
  local target_dir="$1"
  local hook_dir="/etc/letsencrypt/renewal-hooks/deploy"
  local hook_file="${hook_dir}/${SERVICE_NAME}-reload.sh"
  mkdir -p "${hook_dir}"
  cat > "${hook_file}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
# Reinicia Ánodo automáticamente cuando Let's Encrypt renueva un certificado
if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
  systemctl restart "${SERVICE_NAME}" || true
elif [[ -x "/etc/init.d/${SERVICE_NAME}" ]]; then
  "/etc/init.d/${SERVICE_NAME}" restart || true
elif command -v rc-service >/dev/null 2>&1; then
  rc-service "${SERVICE_NAME}" restart || true
elif [[ -x "${target_dir}/run_anodo.sh" ]]; then
  "${target_dir}/run_anodo.sh" restart || true
fi
EOF
  chmod 755 "${hook_file}"
  echo "${hook_file}"
}

setup_ssl_uvicorn_hooks() {
  local target_dir="$1"
  local acme_webroot="$2"
  local pre_dir="/etc/letsencrypt/renewal-hooks/pre"
  local post_dir="/etc/letsencrypt/renewal-hooks/post"
  local pre_hook="${pre_dir}/${SERVICE_NAME}-uvicorn-acme-start.sh"
  local post_hook="${post_dir}/${SERVICE_NAME}-uvicorn-acme-stop.sh"
  local uvicorn_bin="${target_dir}/.venv/bin/uvicorn"

  mkdir -p "${pre_dir}" "${post_dir}" "${acme_webroot}/.well-known/acme-challenge"
  chmod 755 "${acme_webroot}" "${acme_webroot}/.well-known" "${acme_webroot}/.well-known/acme-challenge"

  cat > "${pre_hook}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
PIDFILE="/run/${SERVICE_NAME}-acme-uvicorn.pid"
UVICORN_BIN="${uvicorn_bin}"
APP_DIR="${target_dir}"
export ACME_WEBROOT="${acme_webroot}"
if [[ ! -x "\${UVICORN_BIN}" ]]; then
  exit 0
fi
# Solo iniciar uvicorn temporal si el puerto 80 está libre (si Ánodo u otro servidor ya escucha en 80, usarlo)
if python3 -c "import socket; s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(('0.0.0.0', 80)); s.close()" 2>/dev/null; then
  cd "\${APP_DIR}"
  nohup "\${UVICORN_BIN}" backend.acme_app:app --host 0.0.0.0 --port 80 >> /var/log/${SERVICE_NAME}-acme.log 2>&1 < /dev/null &
  echo \$! > "\${PIDFILE}"
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    if ! kill -0 "\$(cat "\${PIDFILE}" 2>/dev/null || echo 0)" 2>/dev/null; then
      break
    fi
    if command -v curl >/dev/null 2>&1 && curl -sf --max-time 1 http://127.0.0.1:80/healthz >/dev/null 2>&1; then
      break
    elif python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:80/healthz', timeout=1).read()" >/dev/null 2>&1; then
      break
    fi
    sleep 0.3
  done
fi
EOF
  chmod 755 "${pre_hook}"

  cat > "${post_hook}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
PIDFILE="/run/${SERVICE_NAME}-acme-uvicorn.pid"
if [[ -f "\${PIDFILE}" ]]; then
  pid="\$(cat "\${PIDFILE}" 2>/dev/null || true)"
  if [[ "\${pid}" =~ ^[0-9]+$ ]] && kill -0 "\${pid}" 2>/dev/null; then
    kill -TERM "\${pid}" 2>/dev/null || true
    for _ in 1 2 3 4 5; do
      kill -0 "\${pid}" 2>/dev/null || break
      sleep 0.3
    done
    kill -KILL "\${pid}" 2>/dev/null || true
  fi
  rm -f "\${PIDFILE}"
fi
EOF
  chmod 755 "${post_hook}"
  printf '%s|%s\n' "${pre_hook}" "${post_hook}"
}

setup_ssl_duckdns_hooks() {
  local token="$1"
  local cred_file="/etc/letsencrypt/duckdns.env"
  local hook_dir="/etc/letsencrypt/renewal-hooks"
  local auth_hook="${hook_dir}/${SERVICE_NAME}-duckdns-auth.sh"
  local cleanup_hook="${hook_dir}/${SERVICE_NAME}-duckdns-cleanup.sh"

  mkdir -p "${hook_dir}"
  umask 077
  printf 'DUCKDNS_TOKEN=%q\n' "${token}" > "${cred_file}"
  chmod 600 "${cred_file}"

  cat > "${auth_hook}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
source "${cred_file}"
domain="\${CERTBOT_DOMAIN:-}"
domain="\${domain,,}"
sub="\${domain%.duckdns.org}"
sub="\${sub#\*.}"
if [[ -z "\${sub}" || -z "\${DUCKDNS_TOKEN:-}" ]]; then
  echo "Error: falta subdominio o DUCKDNS_TOKEN en ${cred_file}." >&2
  exit 1
fi
url="https://www.duckdns.org/update?domains=\${sub}&token=\${DUCKDNS_TOKEN}&txt=\${CERTBOT_VALIDATION}"
if command -v curl >/dev/null 2>&1; then
  resp="\$(curl -fsS --max-time 20 "\${url}")"
else
  resp="\$(python3 -c 'import sys, urllib.request; print(urllib.request.urlopen(sys.argv[1], timeout=20).read().decode().strip())' "\${url}")"
fi
if [[ "\${resp}" != "OK" ]]; then
  echo "Error: DuckDNS rechazó la actualización TXT (respuesta: \${resp}). Verifica tu token y subdominio '\${sub}'." >&2
  exit 1
fi
sleep 30
EOF
  chmod 700 "${auth_hook}"

  cat > "${cleanup_hook}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
source "${cred_file}"
domain="\${CERTBOT_DOMAIN:-}"
domain="\${domain,,}"
sub="\${domain%.duckdns.org}"
sub="\${sub#\*.}"
if [[ -n "\${sub}" && -n "\${DUCKDNS_TOKEN:-}" ]]; then
  url="https://www.duckdns.org/update?domains=\${sub}&token=\${DUCKDNS_TOKEN}&txt=&clear=true"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 20 "\${url}" >/dev/null 2>&1 || true
  else
    python3 -c 'import sys, urllib.request; urllib.request.urlopen(sys.argv[1], timeout=20).read()' "\${url}" >/dev/null 2>&1 || true
  fi
fi
EOF
  chmod 700 "${cleanup_hook}"
  printf '%s|%s\n' "${auth_hook}" "${cleanup_hook}"
}

resolve_ssl_mode() {
  if [[ -n "${SSL_MODE}" ]]; then
    echo "${SSL_MODE}"
  elif [[ -n "${DUCKDNS_TOKEN}" ]]; then
    echo "duckdns"
  elif [[ -n "${SSL_WEBROOT}" ]]; then
    echo "webroot"
  else
    echo "uvicorn"
  fi
}

setup_ssl_auto_renew() {
  local target_dir="$1"
  install_certbot
  local hook_file
  hook_file="$(setup_ssl_deploy_hook "${target_dir}")"
  local certbot_bin="${CERTBOT_BIN}"
  if [[ -z "${certbot_bin}" ]]; then
    certbot_bin="$(find_certbot_bin)"
  fi
  local renew_mode
  renew_mode="$(resolve_ssl_mode)"
  local hook_args="--deploy-hook ${hook_file}"
  if [[ "${renew_mode}" == "uvicorn" && -x "${target_dir}/.venv/bin/uvicorn" && -f "${target_dir}/backend/acme_app.py" ]]; then
    local acme_webroot="${target_dir}/acme-webroot"
    local hooks_pair pre_hook post_hook
    hooks_pair="$(setup_ssl_uvicorn_hooks "${target_dir}" "${acme_webroot}")"
    pre_hook="${hooks_pair%%|*}"
    post_hook="${hooks_pair##*|}"
    hook_args="--pre-hook ${pre_hook} --post-hook ${post_hook} --deploy-hook ${hook_file}"
  fi

  case "${INIT_SYSTEM}" in
    systemd)
      echo "==> Configurando renovación automática SSL (${SSL_RENEW_TIMER_NAME}.timer)..."
      cat > "/etc/systemd/system/${SSL_RENEW_TIMER_NAME}.service" <<EOF
[Unit]
Description=Renovación automática de certificados Let's Encrypt para Ánodo
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${certbot_bin} renew --quiet ${hook_args}
StandardOutput=journal
StandardError=journal
SyslogIdentifier=${SSL_RENEW_TIMER_NAME}
EOF

      cat > "/etc/systemd/system/${SSL_RENEW_TIMER_NAME}.timer" <<EOF
[Unit]
Description=Comprobar y renovar certificados Let's Encrypt de Ánodo dos veces al día

[Timer]
OnCalendar=*-*-* 03,15:17:00
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOF
      systemctl daemon-reload
      systemctl enable --now "${SSL_RENEW_TIMER_NAME}.timer"
      ;;
    sysvinit|openrc)
      if [[ -d /etc/cron.d ]]; then
        echo "==> Configurando cron de renovación automática SSL (/etc/cron.d/${SSL_RENEW_TIMER_NAME})..."
        cat > "/etc/cron.d/${SSL_RENEW_TIMER_NAME}" <<EOF
17 3,15 * * * root ${certbot_bin} renew --quiet ${hook_args} >> /var/log/${SSL_RENEW_TIMER_NAME}.log 2>&1
EOF
        chmod 644 "/etc/cron.d/${SSL_RENEW_TIMER_NAME}"
      else
        echo "Advertencia: /etc/cron.d no existe; configura cron manualmente para '${certbot_bin} renew ${hook_args}'." >&2
      fi
      ;;
    *)
      echo "Advertencia: sistema standalone; configura cron manualmente para '${certbot_bin} renew ${hook_args}'." >&2
      ;;
  esac
}

setup_letsencrypt() {
  local target_dir="$1"
  local env_file="${target_dir}/.env"

  if [[ -z "${SSL_DOMAIN}" ]]; then
    return 0
  fi

  install_certbot
  local certbot_bin="${CERTBOT_BIN}"
  if [[ -z "${certbot_bin}" ]]; then
    certbot_bin="$(find_certbot_bin)"
  fi
  local mode
  mode="$(resolve_ssl_mode)"
  local certbot_args=(certonly --non-interactive --agree-tos --keep-until-expiring --email "${SSL_EMAIL}" -d "${SSL_DOMAIN}")
  local tmp_uvicorn_pid=""
  local acme_webroot="${target_dir}/acme-webroot"

  if [[ "${mode}" == "duckdns" ]]; then
    if ! [[ "${SSL_DOMAIN,,}" =~ \.duckdns\.org$ ]]; then
      echo "Error: --ssl-mode duckdns requiere un dominio *.duckdns.org (recibido: ${SSL_DOMAIN})." >&2
      exit 1
    fi
    local duck_token="${DUCKDNS_TOKEN}"
    if [[ -z "${duck_token}" && -f "/etc/letsencrypt/duckdns.env" ]]; then
      duck_token="$(read_env_var "/etc/letsencrypt/duckdns.env" "DUCKDNS_TOKEN")"
    fi
    if [[ -z "${duck_token}" ]]; then
      echo "Error: --ssl-mode duckdns requiere --duckdns-token <TOKEN> (tu token de https://www.duckdns.org)." >&2
      exit 1
    fi
    local duck_hooks auth_hook cleanup_hook
    duck_hooks="$(setup_ssl_duckdns_hooks "${duck_token}")"
    auth_hook="${duck_hooks%%|*}"
    cleanup_hook="${duck_hooks##*|}"
    certbot_args+=(--manual --preferred-challenges dns --manual-auth-hook "${auth_hook}" --manual-cleanup-hook "${cleanup_hook}")
  elif [[ "${mode}" == "apache" ]]; then
    if ! has_apache_server; then
      echo "Error: Apache (apache2/httpd) no está instalado en el servidor. Instálalo o usa otro --ssl-mode." >&2
      exit 1
    fi
    if install_certbot_apache_plugin "${certbot_bin}"; then
      echo "==> Usando plugin Apache de Certbot (certonly --apache) sin modificar tus VirtualHosts..."
      certbot_args+=(--apache)
    else
      local apache_docroot=""
      apache_docroot="$(detect_apache_webroot || true)"
      if [[ -n "${apache_docroot}" ]]; then
        echo "Advertencia: no se pudo activar el plugin Apache de Certbot; usando DocumentRoot detectado (${apache_docroot}) en modo webroot..." >&2
        certbot_args+=(--webroot -w "${apache_docroot}")
      else
        echo "Error: no se encontró el plugin python3-certbot-apache ni el DocumentRoot de Apache. Instala python3-certbot-apache o usa --ssl-webroot <ruta>." >&2
        exit 1
      fi
    fi
  elif [[ "${mode}" == "webroot" ]]; then
    if [[ -z "${SSL_WEBROOT}" || ! -d "${SSL_WEBROOT}" ]]; then
      echo "Error: el directorio indicado en --ssl-webroot no existe: ${SSL_WEBROOT}" >&2
      exit 1
    fi
    certbot_args+=(--webroot -w "${SSL_WEBROOT}")
  elif [[ "${mode}" == "uvicorn" ]]; then
    local uvicorn_bin="${target_dir}/.venv/bin/uvicorn"
    if [[ ! -x "${uvicorn_bin}" || ! -f "${target_dir}/backend/acme_app.py" ]]; then
      echo "Error: no se encontró uvicorn o backend/acme_app.py en ${target_dir}. Usa --ssl-mode standalone." >&2
      exit 1
    fi
    mkdir -p "${acme_webroot}/.well-known/acme-challenge"
    chmod 755 "${acme_webroot}" "${acme_webroot}/.well-known" "${acme_webroot}/.well-known/acme-challenge"
    upsert_env_var "${env_file}" "ACME_WEBROOT" "${acme_webroot}"
    local hooks_pair pre_hook post_hook
    hooks_pair="$(setup_ssl_uvicorn_hooks "${target_dir}" "${acme_webroot}")"
    pre_hook="${hooks_pair%%|*}"
    post_hook="${hooks_pair##*|}"
    certbot_args+=(--webroot -w "${acme_webroot}")

    local env_port env_cert
    env_port="$(read_env_var "${env_file}" "PORT")"
    env_cert="$(read_env_var "${env_file}" "SSL_CERT_PATH")"
    if [[ "${env_port}" == "80" && -z "${env_cert}" ]] && is_anodo_service_active "${INIT_SYSTEM}"; then
      echo "==> Usando uvicorn activo de Ánodo en el puerto 80 para validar Let's Encrypt..."
    else
      if ! python3 -c "import socket; s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(('0.0.0.0', 80)); s.close()" 2>/dev/null; then
        if has_apache_server; then
          echo "Error: el puerto 80 ya está ocupado (Apache detectado). Usa --ssl-mode apache o --ssl-webroot <ruta>." >&2
        else
          echo "Error: el puerto 80 ya está ocupado por otro proceso. Usa --ssl-webroot <ruta> o libera el puerto 80." >&2
        fi
        exit 1
      fi
      echo "==> Iniciando uvicorn (backend.acme_app:app) temporalmente en el puerto 80 para validar ${SSL_DOMAIN}..."
      (
        cd "${target_dir}"
        ACME_WEBROOT="${acme_webroot}" exec "${uvicorn_bin}" backend.acme_app:app --host 0.0.0.0 --port 80
      ) >> "/var/log/${SERVICE_NAME}-acme.log" 2>&1 < /dev/null &
      tmp_uvicorn_pid=$!
      local ready="false"
      for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
        if ! kill -0 "${tmp_uvicorn_pid}" 2>/dev/null; then
          break
        fi
        if command -v curl >/dev/null 2>&1 && curl -sf --max-time 1 http://127.0.0.1:80/healthz >/dev/null 2>&1; then
          ready="true"
          break
        elif python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:80/healthz', timeout=1).read()" >/dev/null 2>&1; then
          ready="true"
          break
        fi
        sleep 0.3
      done
      if [[ "${ready}" != "true" ]]; then
        kill -TERM "${tmp_uvicorn_pid}" 2>/dev/null || true
        wait "${tmp_uvicorn_pid}" 2>/dev/null || true
        echo "Error: uvicorn temporal no respondió en el puerto 80. Últimas líneas de /var/log/${SERVICE_NAME}-acme.log:" >&2
        tail -n 20 "/var/log/${SERVICE_NAME}-acme.log" >&2 || true
        exit 1
      fi
    fi
  else
    certbot_args+=(--standalone)
  fi
  if [[ "${SSL_STAGING}" == "true" ]]; then
    certbot_args+=(--staging)
  fi

  echo "==> Solicitando/verificando certificado Let's Encrypt para ${SSL_DOMAIN} (modo ${mode})..."
  local cb_rc=0
  "${certbot_bin}" "${certbot_args[@]}" || cb_rc=$?

  if [[ -n "${tmp_uvicorn_pid}" ]]; then
    kill -TERM "${tmp_uvicorn_pid}" 2>/dev/null || true
    wait "${tmp_uvicorn_pid}" 2>/dev/null || true
  fi
  if [[ "${cb_rc}" -ne 0 ]]; then
    if [[ "${mode}" == "uvicorn" && -f "/var/log/${SERVICE_NAME}-acme.log" ]]; then
      echo "Últimas líneas de /var/log/${SERVICE_NAME}-acme.log:" >&2
      tail -n 20 "/var/log/${SERVICE_NAME}-acme.log" >&2 || true
    fi
    if [[ "${mode}" == "uvicorn" || "${mode}" == "apache" || "${mode}" == "standalone" || "${mode}" == "webroot" ]]; then
      echo "" >&2
      echo "Diagnóstico: si Certbot reportó 'Timeout during connect', el puerto TCP 80 no es accesible desde Internet." >&2
      echo "  1. Verifica el firewall del servidor (ej.: sudo ufw allow 80/tcp)." >&2
      echo "  2. Configura el reenvío de puertos (port forwarding) del puerto 80 TCP en tu router hacia este servidor." >&2
      echo "  3. Confirma que tu ISP no bloquee el puerto 80 entrante." >&2
      if [[ "${SSL_DOMAIN,,}" =~ \.duckdns\.org$ ]]; then
        echo "  Alternativa sin abrir el puerto 80 (DNS-01 con DuckDNS):" >&2
        echo "    vuelve a ejecutar con: --ssl-mode duckdns --duckdns-token <TU_TOKEN_DUCKDNS>" >&2
      fi
    fi
    exit "${cb_rc}"
  fi

  local cert_file="/etc/letsencrypt/live/${SSL_DOMAIN}/fullchain.pem"
  local key_file="/etc/letsencrypt/live/${SSL_DOMAIN}/privkey.pem"
  if [[ ! -f "${cert_file}" || ! -f "${key_file}" ]]; then
    echo "Error: certbot terminó pero no se encontraron ${cert_file} o ${key_file}." >&2
    exit 1
  fi

  SSL_CERT_PATH="${cert_file}"
  SSL_KEY_PATH="${key_file}"
  upsert_env_var "${env_file}" "SSL_DOMAIN" "${SSL_DOMAIN}"
  upsert_env_var "${env_file}" "SSL_CERT_PATH" "${SSL_CERT_PATH}"
  upsert_env_var "${env_file}" "SSL_KEY_PATH" "${SSL_KEY_PATH}"
  setup_ssl_deploy_hook "${target_dir}" >/dev/null
  echo "==> Certificado configurado en ${env_file} (HTTPS activo para ${SSL_DOMAIN})."
}

# ------------------------------------------------------------------------------
# Helper: Verificar / instalar gocryptfs (paquete del sistema o binario estático)
# ------------------------------------------------------------------------------
find_gocryptfs_bin() {
  local candidate=""
  for candidate in \
    "$(command -v gocryptfs 2>/dev/null || true)" \
    "/usr/bin/gocryptfs" \
    "/usr/local/bin/gocryptfs"; do
    if [[ -n "${candidate}" && -x "${candidate}" ]]; then
      if "${candidate}" -version >/dev/null 2>&1; then
        echo "${candidate}"
        return 0
      fi
    fi
  done
  return 1
}

install_gocryptfs_from_release() {
  local raw_arch=""
  raw_arch="$(uname -m 2>/dev/null || echo 'unknown')"
  local release_arch=""
  case "${raw_arch}" in
    x86_64|amd64)
      release_arch="amd64"
      ;;
    aarch64|arm64)
      release_arch="arm64"
      ;;
    armv7l|armv6l|armhf|arm)
      release_arch="arm"
      ;;
    *)
      echo "Nota: arquitectura ${raw_arch} sin binario estático oficial de gocryptfs; verifica si tu repositorio de sistema ofrece el paquete gocryptfs." >&2
      return 1
      ;;
  esac

  if ! command -v curl >/dev/null 2>&1 && ! command -v python3 >/dev/null 2>&1; then
    return 1
  fi
  if ! command -v tar >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then
    return 1
  fi

  echo "==> Descargando binario estático oficial de gocryptfs (${release_arch})..."
  local tmp_gc=""
  tmp_gc="$(mktemp -d /tmp/anodo-gocryptfs.XXXXXX)"
  local api_url="https://api.github.com/repos/rfjakob/gocryptfs/releases/latest"
  local meta_file="${tmp_gc}/release.json"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --max-time 20 -o "${meta_file}" "${api_url}" || true
  else
    python3 -c 'import sys, urllib.request; urllib.request.urlretrieve(sys.argv[1], sys.argv[2])' "${api_url}" "${meta_file}" 2>/dev/null || true
  fi
  if [[ ! -s "${meta_file}" ]]; then
    rm -rf "${tmp_gc}"
    echo "Advertencia: no se pudo consultar la última versión de gocryptfs en GitHub." >&2
    return 1
  fi

  local parsed_urls=""
  parsed_urls="$(python3 - "${meta_file}" "${release_arch}" <<'PY' 2>/dev/null || true
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
arch = sys.argv[2]
asset_url = ""
asset_name = ""
sums_url = ""
target_suffix = f"_linux-static_{arch}.tar.gz"
for a in data.get("assets") or []:
    name = str(a.get("name") or "")
    url = str(a.get("browser_download_url") or "")
    if name.endswith(target_suffix) and url.startswith("https://"):
        asset_url = url
        asset_name = name
    elif name == "SHA256SUMS" and url.startswith("https://"):
        sums_url = url
if asset_url and asset_name:
    print(f"{asset_name}|{asset_url}|{sums_url}")
PY
)"
  if [[ -z "${parsed_urls}" ]]; then
    rm -rf "${tmp_gc}"
    echo "Advertencia: no se encontró el archivo linux-static_${release_arch} en la última release de gocryptfs." >&2
    return 1
  fi

  local asset_name asset_url sums_url
  IFS='|' read -r asset_name asset_url sums_url <<< "${parsed_urls}"

  local tarball="${tmp_gc}/${asset_name}"
  local ok_dl="false"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --max-time 60 -o "${tarball}" "${asset_url}" && ok_dl="true" || true
  else
    python3 -c 'import sys, urllib.request; urllib.request.urlretrieve(sys.argv[1], sys.argv[2])' "${asset_url}" "${tarball}" && ok_dl="true" || true
  fi
  if [[ "${ok_dl}" != "true" || ! -s "${tarball}" ]]; then
    rm -rf "${tmp_gc}"
    echo "Advertencia: falló la descarga de ${asset_name}." >&2
    return 1
  fi

  if [[ -n "${sums_url}" ]] && command -v sha256sum >/dev/null 2>&1; then
    local sums_file="${tmp_gc}/SHA256SUMS"
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL --max-time 20 -o "${sums_file}" "${sums_url}" || true
    else
      python3 -c 'import sys, urllib.request; urllib.request.urlretrieve(sys.argv[1], sys.argv[2])' "${sums_url}" "${sums_file}" 2>/dev/null || true
    fi
    if [[ -s "${sums_file}" ]]; then
      local expected_line=""
      expected_line="$(grep -F " ${asset_name}" "${sums_file}" | head -n 1 || true)"
      if [[ -n "${expected_line}" ]]; then
        if ! (cd "${tmp_gc}" && echo "${expected_line}" | sha256sum -c - >/dev/null 2>&1); then
          rm -rf "${tmp_gc}"
          echo "Error: el checksum SHA-256 de ${asset_name} no coincide. Instalación abortada por seguridad." >&2
          return 1
        fi
      fi
    fi
  fi

  if ! tar -xzf "${tarball}" -C "${tmp_gc}" gocryptfs; then
    rm -rf "${tmp_gc}"
    echo "Advertencia: no se pudo extraer el binario gocryptfs de ${asset_name}." >&2
    return 1
  fi

  install -m 755 "${tmp_gc}/gocryptfs" /usr/local/bin/gocryptfs
  rm -rf "${tmp_gc}"
  if /usr/local/bin/gocryptfs -version >/dev/null 2>&1; then
    echo "==> gocryptfs instalado en /usr/local/bin/gocryptfs ($(/usr/local/bin/gocryptfs -version 2>&1 | head -n 1))."
    return 0
  fi
  rm -f /usr/local/bin/gocryptfs
  echo "Advertencia: el binario descargado de gocryptfs no se pudo ejecutar en este sistema." >&2
  return 1
}

ensure_gocryptfs() {
  local existing=""
  if existing="$(find_gocryptfs_bin)"; then
    echo "==> gocryptfs disponible: ${existing} ($("${existing}" -version 2>&1 | head -n 1))"
    return 0
  fi

  echo "==> Instalando gocryptfs (motor cifrado recomendado para Baúles)..."
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    if ! apt-get install -y gocryptfs; then
      echo "==> Reintentando tras actualizar índices apt..."
      apt-get update -y || true
      apt-get install -y gocryptfs || echo "Nota: apt-get no pudo instalar gocryptfs." >&2
    fi
  elif command -v dnf >/dev/null 2>&1; then
    if ! dnf install -y gocryptfs; then
      echo "==> Habilitando EPEL e intentando instalar gocryptfs..."
      dnf install -y epel-release || true
      dnf makecache -y || true
      dnf install -y gocryptfs || echo "Nota: dnf no pudo instalar gocryptfs." >&2
    fi
  elif command -v yum >/dev/null 2>&1; then
    if ! yum install -y gocryptfs; then
      yum install -y epel-release || true
      yum install -y gocryptfs || echo "Nota: yum no pudo instalar gocryptfs." >&2
    fi
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache gocryptfs || true
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm gocryptfs || true
  fi

  if existing="$(find_gocryptfs_bin)"; then
    echo "==> gocryptfs instalado: ${existing} ($("${existing}" -version 2>&1 | head -n 1))"
    return 0
  fi

  if install_gocryptfs_from_release; then
    return 0
  fi

  echo "Nota: no fue posible instalar gocryptfs automáticamente en ${HOST_ARCH}. Podrás seguir usando EncFS." >&2
  return 0
}

ensure_openssh_client() {
  if command -v ssh >/dev/null 2>&1 && command -v ssh-keygen >/dev/null 2>&1; then
    return 0
  fi
  echo "==> Instalando openssh-client (necesario para monitoreo de equipos LAN por SSH)..."
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get install -y openssh-client || {
      apt-get update -y || true
      apt-get install -y openssh-client || echo "Nota: apt-get no pudo instalar openssh-client." >&2
    }
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y openssh-clients || echo "Nota: dnf no pudo instalar openssh-clients." >&2
  elif command -v yum >/dev/null 2>&1; then
    yum install -y openssh-clients || echo "Nota: yum no pudo instalar openssh-clients." >&2
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache openssh-client || true
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm openssh || true
  fi
  return 0
}

enable_power_service() {
  local svc="$1"
  if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl enable --now "${svc}" >/dev/null 2>&1 || true
  elif command -v rc-service >/dev/null 2>&1 && command -v rc-update >/dev/null 2>&1; then
    rc-update add "${svc}" default >/dev/null 2>&1 || true
    rc-service "${svc}" start >/dev/null 2>&1 || true
  elif command -v service >/dev/null 2>&1; then
    service "${svc}" start >/dev/null 2>&1 || true
  fi
}

ensure_power_profiles() {
  if command -v powerprofilesctl >/dev/null 2>&1; then
    enable_power_service "power-profiles-daemon"
    echo "==> Perfiles de energía disponibles: powerprofilesctl"
    return 0
  fi
  if command -v tuned-adm >/dev/null 2>&1; then
    enable_power_service "tuned"
    echo "==> Perfiles de energía disponibles: tuned-adm"
    return 0
  fi
  if command -v cpupower >/dev/null 2>&1; then
    echo "==> Perfiles de energía disponibles: cpupower"
    return 0
  fi

  echo "==> Instalando controlador de perfiles de energía (tuned / power-profiles-daemon / cpupower)..."
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    if apt-get install -y tuned || { apt-get update -y || true; apt-get install -y tuned; }; then
      enable_power_service "tuned"
    elif apt-get install -y power-profiles-daemon; then
      enable_power_service "power-profiles-daemon"
    elif apt-get install -y linux-cpupower || apt-get install -y cpufrequtils; then
      true
    fi
  elif command -v dnf >/dev/null 2>&1; then
    if dnf install -y tuned; then
      enable_power_service "tuned"
    elif dnf install -y power-profiles-daemon; then
      enable_power_service "power-profiles-daemon"
    else
      dnf install -y kernel-tools || true
    fi
  elif command -v yum >/dev/null 2>&1; then
    if yum install -y tuned; then
      enable_power_service "tuned"
    else
      yum install -y kernel-tools || true
    fi
  elif command -v apk >/dev/null 2>&1; then
    if apk add --no-cache tuned; then
      enable_power_service "tuned"
    elif apk add --no-cache power-profiles-daemon; then
      enable_power_service "power-profiles-daemon"
    else
      apk add --no-cache cpupower || true
    fi
  elif command -v pacman >/dev/null 2>&1; then
    if pacman -Sy --noconfirm tuned; then
      enable_power_service "tuned"
    elif pacman -Sy --noconfirm power-profiles-daemon; then
      enable_power_service "power-profiles-daemon"
    else
      pacman -Sy --noconfirm cpupower || true
    fi
  fi

  if command -v tuned-adm >/dev/null 2>&1; then
    echo "==> Controlador de energía instalado: tuned-adm"
  elif command -v powerprofilesctl >/dev/null 2>&1; then
    echo "==> Controlador de energía instalado: powerprofilesctl"
  elif command -v cpupower >/dev/null 2>&1; then
    echo "==> Controlador de energía instalado: cpupower"
  else
    echo "Nota: no fue posible instalar un controlador de perfiles de energía automáticamente en ${HOST_ARCH}." >&2
  fi
  return 0
}

# ------------------------------------------------------------------------------
# Helper: Verificar / aplicar actualizaciones vía Git, recompilar y republicar
# ------------------------------------------------------------------------------
finalize_update_service() {
  local target_dir="$1"
  local rev_label="$2"

  chmod +x "${target_dir}/scripts/verify_os_auth.py" "${target_dir}/start_fastapi.sh" "${target_dir}/install.sh" 2>/dev/null || true
  if [[ -d "${target_dir}/.anodo" ]]; then
    chmod 700 "${target_dir}/.anodo" || true
    chmod 600 "${target_dir}/.anodo/anodo.db"* 2>/dev/null || true
  fi

  if [[ -n "${SSL_DOMAIN}" ]]; then
    setup_letsencrypt "${target_dir}"
  fi
  if [[ "${SSL_AUTO_RENEW}" == "true" ]]; then
    setup_ssl_auto_renew "${target_dir}"
  fi

  # Asegurar que el servicio FastAPI incluya --ssl-certfile/--ssl-keyfile actualizados si .env tiene certificados
  if [[ -f "${target_dir}/.env" ]]; then
    local sync_cert sync_key
    sync_cert="$(read_env_var "${target_dir}/.env" "SSL_CERT_PATH")"
    sync_key="$(read_env_var "${target_dir}/.env" "SSL_KEY_PATH")"
    if [[ -n "${sync_cert}" && -n "${sync_key}" && -f "${sync_cert}" && -f "${sync_key}" ]]; then
      local ssl_flags="--ssl-certfile ${sync_cert} --ssl-keyfile ${sync_key}"
      case "${INIT_SYSTEM}" in
        systemd)
          if [[ -f "/etc/systemd/system/${SERVICE_NAME}.service" ]]; then
            sed -i -E 's| --ssl-certfile [^ "]+ --ssl-keyfile [^ "]+||g' "/etc/systemd/system/${SERVICE_NAME}.service"
            sed -i -E "s|^(ExecStart=.*uvicorn backend\.main:app.*)|\1 ${ssl_flags}|" "/etc/systemd/system/${SERVICE_NAME}.service"
          fi
          ;;
        sysvinit)
          if [[ -f "/etc/init.d/${SERVICE_NAME}" ]]; then
            sed -i -E 's| --ssl-certfile [^ "]+ --ssl-keyfile [^ "]+||g' "/etc/init.d/${SERVICE_NAME}"
            sed -i -E "s|^(.*uvicorn\"? backend\.main:app.*) >>|\1 ${ssl_flags} >>|" "/etc/init.d/${SERVICE_NAME}"
          fi
          ;;
        openrc)
          if [[ -f "/etc/init.d/${SERVICE_NAME}" ]]; then
            sed -i -E 's| --ssl-certfile [^ "]+ --ssl-keyfile [^ "]+||g' "/etc/init.d/${SERVICE_NAME}"
            sed -i -E "s|^(command_args=\".*backend\.main:app.*)\"$|\1 ${ssl_flags}\"|" "/etc/init.d/${SERVICE_NAME}"
          fi
          ;;
        standalone)
          if [[ -f "${target_dir}/run_anodo.sh" ]]; then
            sed -i -E 's| --ssl-certfile [^ "]+ --ssl-keyfile [^ "]+||g' "${target_dir}/run_anodo.sh"
            sed -i -E "s|^(.*uvicorn\"? backend\.main:app.*) >>|\1 ${ssl_flags} >>|" "${target_dir}/run_anodo.sh"
          fi
          ;;
      esac
    fi
  fi

  # Asegurar disponibilidad de gocryptfs, openssh-client y perfiles de energía incluso en --update
  ensure_gocryptfs
  ensure_openssh_client
  ensure_power_profiles

  echo "==> Republicando servicio ${SERVICE_NAME} (${INIT_SYSTEM})..."
  restart_anodo_service "${INIT_SYSTEM}" "${target_dir}"
  sleep 2

  local check_port="${APP_PORT}"
  local check_scheme="http"
  local curl_extra=""
  if [[ -f "${target_dir}/.env" ]]; then
    local env_port env_cert env_key
    env_port="$(read_env_var "${target_dir}/.env" "PORT")"
    if [[ "${env_port}" =~ ^[0-9]+$ ]]; then
      check_port="${env_port}"
    fi
    env_cert="$(read_env_var "${target_dir}/.env" "SSL_CERT_PATH")"
    env_key="$(read_env_var "${target_dir}/.env" "SSL_KEY_PATH")"
    if [[ -n "${env_cert}" && -n "${env_key}" && -f "${env_cert}" && -f "${env_key}" ]]; then
      check_scheme="https"
      curl_extra="-k"
    fi
  fi

  if is_anodo_service_active "${INIT_SYSTEM}"; then
    local http_code="000"
    if command -v curl >/dev/null 2>&1; then
      http_code="$(curl -s ${curl_extra} -o /dev/null -w '%{http_code}' --max-time 5 "${check_scheme}://127.0.0.1:${check_port}/api/auth/status" || echo '000')"
    fi
    echo "==> Actualización publicada correctamente (${rev_label}) · ${check_scheme^^} /api/auth/status -> ${http_code}"
  else
    if [[ "${INIT_SYSTEM}" == "systemd" ]]; then
      echo "Error: el servicio ${SERVICE_NAME} no arrancó tras actualizar. Revisa: sudo journalctl -u ${SERVICE_NAME} -n 50" >&2
    else
      echo "Error: el servicio ${SERVICE_NAME} no arrancó tras actualizar. Revisa: sudo tail -n 50 /var/log/${SERVICE_NAME}.log" >&2
    fi
    exit 1
  fi
}

apply_local_bundle_update() {
  local target_dir="${INSTALL_DIR}"
  local src_dir="${UPDATE_SOURCE_DIR:-${SOURCE_DIR}}"

  if [[ ! -d "${target_dir}" ]]; then
    echo "Error: el directorio ${target_dir} no existe. Ejecuta primero una instalación completa sin --update." >&2
    exit 1
  fi
  if [[ ! -d "${src_dir}" ]]; then
    echo "Error: no se encontró el directorio origen de actualización: ${src_dir}" >&2
    exit 1
  fi

  local req_changed="false"
  if [[ -f "${src_dir}/backend/requirements.txt" ]]; then
    if [[ ! -f "${target_dir}/backend/requirements.txt" ]] || ! cmp -s "${src_dir}/backend/requirements.txt" "${target_dir}/backend/requirements.txt"; then
      req_changed="true"
    fi
  fi

  if [[ "${src_dir}" != "${target_dir}" ]]; then
    echo "==> Actualizando archivos de aplicación en ${target_dir} (sin Git, conservando .env, .anodo/, .venv/, fastapi_apps/ y baules_cifrados/)..."
    tar -cf - \
      --exclude='./.anodo' \
      --exclude='./.env' \
      --exclude='./.env.local' \
      --exclude='./.env.development' \
      --exclude='./.env.production' \
      --exclude='./.env.staging' \
      --exclude='./.env.test' \
      --exclude='./.venv' \
      --exclude='./.git' \
      --exclude='./fastapi_apps' \
      --exclude='./baules_cifrados' \
      --exclude='./node_modules' \
      --exclude='./dist' \
      --exclude='./anodo-bundle.tar.gz' \
      --exclude='./dist.tar.gz' \
      --exclude='*.log' \
      -C "${src_dir}" . | tar -xf - -C "${target_dir}"
  fi

  if [[ -n "${PREBUILT_DIST}" ]]; then
    apply_prebuilt_dist "${PREBUILT_DIST}" "${target_dir}"
  elif [[ "${NODE_ARCH_SUPPORTED}" == "true" && "$(node_major_version)" -ge 20 && -f "${target_dir}/package.json" ]]; then
    cd "${target_dir}"
    if [[ ! -d "${target_dir}/node_modules" ]]; then
      echo "==> Instalando dependencias de Node..."
      npm install --no-audit --no-fund
    fi
    echo "==> Recompilando interfaz PWA (dist/)..."
    npm run build
  fi

  if [[ ! -d "${target_dir}/.venv" || "${req_changed}" == "true" ]]; then
    echo "==> Actualizando dependencias Python (FastAPI)..."
    install_python_deps "${target_dir}"
  fi

  finalize_update_service "${target_dir}" "paquete cliente"
}

run_git_update() {
  local check_only="$1"
  local target_dir="${INSTALL_DIR}"

  if [[ ! -d "${target_dir}/.git" ]]; then
    echo "Error: ${target_dir} no es un repositorio Git. Usa --ssh desde tu equipo cliente o --no-git para actualizar sin Git." >&2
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

  # Frontend PWA: compilar en arquitecturas de 64 bits con Node >=20; en 32 bits usar --dist o conservar dist/ existente
  if [[ -n "${PREBUILT_DIST}" ]]; then
    apply_prebuilt_dist "${PREBUILT_DIST}" "${target_dir}"
  elif [[ "${NODE_ARCH_SUPPORTED}" == "true" && "$(node_major_version)" -ge 20 ]]; then
    if [[ ! -d "${target_dir}/node_modules" ]] || echo "${changed_files}" | grep -qE '^(package\.json|package-lock\.json|bun\.lock)$'; then
      echo "==> Actualizando dependencias de Node..."
      npm install --no-audit --no-fund
    fi
    echo "==> Recompilando interfaz PWA (dist/)..."
    npm run build
  else
    echo "Nota: arquitectura ${HOST_ARCH} sin soporte de compilación Node/Vite/Tailwind v4."
    if [[ -f "${target_dir}/dist/index.html" ]]; then
      echo "      Se conserva el frontend precompilado existente en ${target_dir}/dist."
      echo "      Para actualizar la interfaz, compila dist/ en un equipo de 64 bits y pasa '--dist ruta_a_dist'."
    else
      echo "      Advertencia: no se encontró ${target_dir}/dist/index.html. Copia dist/ o usa '--dist ruta_a_dist'."
    fi
  fi

  # Reinstalar dependencias Python FastAPI si existe .venv y cambió requirements.txt, o si falta .venv
  if [[ -d "${target_dir}/.venv" ]]; then
    if echo "${changed_files}" | grep -qE '^backend/requirements\.txt$'; then
      echo "==> Actualizando dependencias Python (FastAPI)..."
      install_python_deps "${target_dir}"
    fi
  elif [[ -f "${target_dir}/backend/requirements.txt" ]]; then
    install_python_deps "${target_dir}"
  fi

  finalize_update_service "${target_dir}" "${remote_rev:0:8}"
}

if [[ "${MODE}" == "check" ]]; then
  run_git_update "true"
  exit $?
fi

if [[ "${MODE}" == "update" ]]; then
  if [[ "${NO_GIT}" == "true" ]]; then
    apply_local_bundle_update
  else
    run_git_update "false"
  fi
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

echo "==> Detectando sistema operativo y arquitectura (${HOST_ARCH})..."
if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y git curl ca-certificates python3 python3-venv python3-pip pamtester libpam0g encfs fuse3 openssh-client
  ensure_gocryptfs
  ensure_openssh_client
  ensure_power_profiles
  if [[ "${NODE_ARCH_SUPPORTED}" == "true" ]]; then
    if [[ "$(node_major_version)" -lt 20 ]]; then
      echo "==> Instalando Node.js 22 LTS (${HOST_ARCH})..."
      curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
      apt-get install -y nodejs
    fi
  else
    echo "==> Arquitectura ${HOST_ARCH} detectada: omitiendo NodeSource (solo soporta amd64/arm64)."
    echo "    Ánodo se instalará con backend FastAPI + SQLite3 (no requiere Node.js en ejecución)."
  fi
  PAM_COMMON_FILE="common-auth"
  PAM_ACCT_FILE="common-account"
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y git curl ca-certificates python3 python3-pip pamtester pam fuse3 openssh-clients
  dnf install -y encfs || echo "Nota: instala encfs desde EPEL/RPM Fusion si deseas usar Baúl cifrado."
  ensure_gocryptfs
  ensure_openssh_client
  ensure_power_profiles
  if [[ "${NODE_ARCH_SUPPORTED}" == "true" ]]; then
    if [[ "$(node_major_version)" -lt 20 ]]; then
      echo "==> Instalando Node.js 22 LTS (${HOST_ARCH})..."
      curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
      dnf install -y nodejs
    fi
  else
    echo "==> Arquitectura ${HOST_ARCH} detectada: omitiendo NodeSource (solo soporta amd64/arm64)."
    echo "    Ánodo se instalará con backend FastAPI + SQLite3 (no requiere Node.js en ejecución)."
  fi
  PAM_COMMON_FILE="system-auth"
  PAM_ACCT_FILE="system-auth"
elif command -v yum >/dev/null 2>&1; then
  yum install -y git curl ca-certificates python3 python3-pip pam openssh-clients
  yum install -y fuse3 encfs || echo "Nota: instala fuse3/encfs desde EPEL si deseas usar Baúl cifrado."
  ensure_gocryptfs
  ensure_openssh_client
  ensure_power_profiles
  PAM_COMMON_FILE="system-auth"
  PAM_ACCT_FILE="system-auth"
else
  echo "Advertencia: gestor de paquetes no reconocido. Asegúrate de tener git, python3, python3-venv, pamtester, openssh-client, encfs, gocryptfs y tuned." >&2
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

cd "${INSTALL_DIR}"
if [[ -n "${PREBUILT_DIST}" ]]; then
  apply_prebuilt_dist "${PREBUILT_DIST}" "${INSTALL_DIR}"
elif [[ "${NODE_ARCH_SUPPORTED}" == "true" && "$(node_major_version)" -ge 20 ]]; then
  echo "==> Instalando dependencias Node y compilando interfaz PWA..."
  npm install --no-audit --no-fund
  npm run build
elif [[ -f "${INSTALL_DIR}/dist/index.html" ]]; then
  echo "==> Usando interfaz PWA precompilada encontrada en ${INSTALL_DIR}/dist (arquitectura ${HOST_ARCH})."
else
  echo "=================================================================="
  echo "  AVISO (${HOST_ARCH}): falta la interfaz web compilada (dist/)."
  echo "  NodeSource y las herramientas de compilación frontend (Vite 8 /"
  echo "  Tailwind v4) no publican binarios para 32 bits (${HOST_ARCH})."
  echo ""
  echo "  El backend FastAPI + SQLite3 se instalará normalmente."
  echo "  Para activar la interfaz web, compila dist/ en un equipo de"
  echo "  64 bits ('npm install && npm run build') y cópialo a:"
  echo "    ${INSTALL_DIR}/dist"
  echo "  o vuelve a ejecutar con: --dist /ruta/a/dist.tar.gz"
  echo "=================================================================="
fi

echo "==> Configurando entorno virtual Python para backend FastAPI..."
install_python_deps "${INSTALL_DIR}"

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
  SESSION_SECRET="$(generate_session_secret)"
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

# Certificados HTTPS / Let's Encrypt (opcional; activado con --ssl-domain y --ssl-email)
SSL_DOMAIN=
SSL_CERT_PATH=
SSL_KEY_PATH=
EOF
  chmod 600 "${ENV_FILE}"
else
  echo "==> Se conservó el archivo existente ${ENV_FILE}."
fi

if [[ -n "${SSL_DOMAIN}" ]]; then
  setup_letsencrypt "${INSTALL_DIR}"
fi
if [[ "${SSL_AUTO_RENEW}" == "true" ]]; then
  setup_ssl_auto_renew "${INSTALL_DIR}"
fi

# Detectar certificados configurados (recién emitidos o heredados de .env)
ACTIVE_SSL_DOMAIN="$(read_env_var "${ENV_FILE}" "SSL_DOMAIN")"
ACTIVE_SSL_CERT="$(read_env_var "${ENV_FILE}" "SSL_CERT_PATH")"
ACTIVE_SSL_KEY="$(read_env_var "${ENV_FILE}" "SSL_KEY_PATH")"
UVICORN_SSL_FLAGS=""
if [[ -n "${ACTIVE_SSL_CERT}" && -n "${ACTIVE_SSL_KEY}" && -f "${ACTIVE_SSL_CERT}" && -f "${ACTIVE_SSL_KEY}" ]]; then
  UVICORN_SSL_FLAGS=" --ssl-certfile ${ACTIVE_SSL_CERT} --ssl-keyfile ${ACTIVE_SSL_KEY}"
fi

echo "==> Instalando servicio (${INIT_SYSTEM} · modo fastapi)..."
EXEC_CMD="${INSTALL_DIR}/.venv/bin/uvicorn backend.main:app --host 0.0.0.0 --port ${APP_PORT}${UVICORN_SSL_FLAGS}"
RUNTIME_EXEC_BIN="${INSTALL_DIR}/.venv/bin/uvicorn"
RUNTIME_EXEC_ARGS="backend.main:app --host 0.0.0.0 --port \${PORT:-${APP_PORT}}${UVICORN_SSL_FLAGS}"

BRANCH_FLAG=""
if [[ -n "${GIT_BRANCH}" ]]; then
  BRANCH_FLAG="--branch ${GIT_BRANCH}"
fi

PID_FILE="/run/${SERVICE_NAME}.pid"
LOG_FILE="/var/log/${SERVICE_NAME}.log"
STATUS_CMD="sudo systemctl status ${SERVICE_NAME}"
LOGS_CMD="sudo journalctl -u ${SERVICE_NAME} -f"
AUTO_UPDATE_INFO="activo cada 15 min (sudo systemctl status ${UPDATE_TIMER_NAME}.timer)"

case "${INIT_SYSTEM}" in
  systemd)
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
    systemctl enable "${SERVICE_NAME}"
    systemctl restart "${SERVICE_NAME}"

    if [[ "${ENABLE_AUTO_UPDATE}" == "true" ]]; then
      systemctl enable --now "${UPDATE_TIMER_NAME}.timer"
    fi
    ;;

  sysvinit)
    echo "==> Sistema sin systemd como PID 1; creando script SysVinit /etc/init.d/${SERVICE_NAME}..."
    cat > "/etc/init.d/${SERVICE_NAME}" <<EOF
#!/bin/sh
### BEGIN INIT INFO
# Provides:          ${SERVICE_NAME}
# Required-Start:    \$network \$local_fs \$remote_fs
# Required-Stop:     \$network \$local_fs \$remote_fs
# Default-Start:     2 3 4 5
# Default-Stop:      0 1 6
# Short-Description: Ánodo - Dashboard de servidor (FastAPI + SQLite3 + PWA)
### END INIT INFO

NAME="${SERVICE_NAME}"
APP_DIR="${INSTALL_DIR}"
ENV_FILE="${ENV_FILE}"
PIDFILE="${PID_FILE}"
LOGFILE="${LOG_FILE}"

is_running() {
  [ -f "\$PIDFILE" ] || return 1
  pid="\$(cat "\$PIDFILE" 2>/dev/null || true)"
  [ -n "\$pid" ] && kill -0 "\$pid" 2>/dev/null
}

start() {
  if is_running; then
    echo "\$NAME ya está en ejecución (PID \$(cat "\$PIDFILE"))."
    return 0
  fi
  echo "Iniciando \$NAME..."
  if [ -f "\$ENV_FILE" ]; then
    set -a
    . "\$ENV_FILE"
    set +a
  fi
  cd "\$APP_DIR" || exit 1
  nohup "${RUNTIME_EXEC_BIN}" ${RUNTIME_EXEC_ARGS} >> "\$LOGFILE" 2>&1 < /dev/null &
  echo \$! > "\$PIDFILE"
  sleep 1
  if is_running; then
    echo "\$NAME iniciado (PID \$(cat "\$PIDFILE"))."
  else
    echo "Error: \$NAME no pudo iniciar. Revisa \$LOGFILE" >&2
    rm -f "\$PIDFILE"
    return 1
  fi
}

stop() {
  if ! is_running; then
    echo "\$NAME no está en ejecución."
    rm -f "\$PIDFILE"
    return 0
  fi
  pid="\$(cat "\$PIDFILE")"
  echo "Deteniendo \$NAME (PID \$pid)..."
  kill -TERM "\$pid" 2>/dev/null || true
  i=0
  while [ "\$i" -lt 10 ]; do
    if ! kill -0 "\$pid" 2>/dev/null; then
      rm -f "\$PIDFILE"
      echo "\$NAME detenido."
      return 0
    fi
    sleep 0.5
    i=\$((i + 1))
  done
  kill -KILL "\$pid" 2>/dev/null || true
  rm -f "\$PIDFILE"
  echo "\$NAME detenido (SIGKILL)."
}

status() {
  if is_running; then
    echo "\$NAME está en ejecución (PID \$(cat "\$PIDFILE"))."
    return 0
  fi
  echo "\$NAME está detenido."
  return 3
}

case "\$1" in
  start) start ;;
  stop) stop ;;
  restart|force-reload) stop; sleep 1; start ;;
  status) status ;;
  *) echo "Uso: \$0 {start|stop|restart|status}" >&2; exit 2 ;;
esac
EOF
    chmod 755 "/etc/init.d/${SERVICE_NAME}"
    if command -v update-rc.d >/dev/null 2>&1; then
      update-rc.d "${SERVICE_NAME}" defaults >/dev/null 2>&1 || true
    fi
    "/etc/init.d/${SERVICE_NAME}" restart

    if [[ "${ENABLE_AUTO_UPDATE}" == "true" && -d /etc/cron.d ]]; then
      echo "==> Configurando tarea cron de actualización (/etc/cron.d/${UPDATE_TIMER_NAME})..."
      cat > "/etc/cron.d/${UPDATE_TIMER_NAME}" <<EOF
*/15 * * * * root /usr/bin/env bash ${INSTALL_DIR}/install.sh --update --dir ${INSTALL_DIR} ${BRANCH_FLAG} >> /var/log/${UPDATE_TIMER_NAME}.log 2>&1
EOF
      chmod 644 "/etc/cron.d/${UPDATE_TIMER_NAME}"
    fi
    STATUS_CMD="sudo /etc/init.d/${SERVICE_NAME} status"
    LOGS_CMD="sudo tail -f ${LOG_FILE}"
    AUTO_UPDATE_INFO="activo cada 15 min (/etc/cron.d/${UPDATE_TIMER_NAME})"
    ;;

  openrc)
    echo "==> Sistema OpenRC detectado; creando /etc/init.d/${SERVICE_NAME}..."
    OPENRC_ARGS="backend.main:app --host 0.0.0.0 --port ${APP_PORT}${UVICORN_SSL_FLAGS}"
    cat > "/etc/init.d/${SERVICE_NAME}" <<EOF
#!/sbin/openrc-run

name="${SERVICE_NAME}"
description="Ánodo - Dashboard de servidor (FastAPI + SQLite3 + PWA)"
directory="${INSTALL_DIR}"
pidfile="${PID_FILE}"
command="${RUNTIME_EXEC_BIN}"
command_args="${OPENRC_ARGS}"
command_background=true
output_log="${LOG_FILE}"
error_log="${LOG_FILE}"

start_pre() {
  if [ -f "${ENV_FILE}" ]; then
    set -a
    . "${ENV_FILE}"
    set +a
  fi
}

depend() {
  need net
}
EOF
    chmod 755 "/etc/init.d/${SERVICE_NAME}"
    rc-update add "${SERVICE_NAME}" default >/dev/null 2>&1 || true
    rc-service "${SERVICE_NAME}" restart

    if [[ "${ENABLE_AUTO_UPDATE}" == "true" && -d /etc/cron.d ]]; then
      cat > "/etc/cron.d/${UPDATE_TIMER_NAME}" <<EOF
*/15 * * * * root /usr/bin/env bash ${INSTALL_DIR}/install.sh --update --dir ${INSTALL_DIR} ${BRANCH_FLAG} >> /var/log/${UPDATE_TIMER_NAME}.log 2>&1
EOF
      chmod 644 "/etc/cron.d/${UPDATE_TIMER_NAME}"
    fi
    STATUS_CMD="sudo rc-service ${SERVICE_NAME} status"
    LOGS_CMD="sudo tail -f ${LOG_FILE}"
    AUTO_UPDATE_INFO="activo cada 15 min (/etc/cron.d/${UPDATE_TIMER_NAME})"
    ;;

  standalone)
    echo "==> Sistema sin systemd/SysVinit/OpenRC; creando lanzador ${INSTALL_DIR}/run_anodo.sh..."
    cat > "${INSTALL_DIR}/run_anodo.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
APP_DIR="${INSTALL_DIR}"
ENV_FILE="${ENV_FILE}"
PIDFILE="${PID_FILE}"
LOGFILE="${LOG_FILE}"

is_running() {
  [[ -f "\$PIDFILE" ]] && kill -0 "\$(cat "\$PIDFILE" 2>/dev/null)" 2>/dev/null
}

start() {
  if is_running; then
    echo "${SERVICE_NAME} ya está en ejecución (PID \$(cat "\$PIDFILE"))."
    return 0
  fi
  if [[ -f "\$ENV_FILE" ]]; then
    set -a
    . "\$ENV_FILE"
    set +a
  fi
  cd "\$APP_DIR"
  nohup "${RUNTIME_EXEC_BIN}" ${RUNTIME_EXEC_ARGS} >> "\$LOGFILE" 2>&1 < /dev/null &
  echo \$! > "\$PIDFILE"
  sleep 1
  is_running && echo "${SERVICE_NAME} iniciado (PID \$(cat "\$PIDFILE"))." || { echo "Error iniciando ${SERVICE_NAME}. Revisa \$LOGFILE" >&2; rm -f "\$PIDFILE"; exit 1; }
}

stop() {
  if is_running; then
    kill -TERM "\$(cat "\$PIDFILE")" 2>/dev/null || true
    sleep 1
    rm -f "\$PIDFILE"
  fi
}

case "\${1:-restart}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) is_running && echo "${SERVICE_NAME} activo (PID \$(cat "\$PIDFILE"))" || { echo "${SERVICE_NAME} detenido"; exit 3; } ;;
  *) echo "Uso: \$0 {start|stop|restart|status}" >&2; exit 2 ;;
esac
EOF
    chmod 755 "${INSTALL_DIR}/run_anodo.sh"
    "${INSTALL_DIR}/run_anodo.sh" restart
    STATUS_CMD="sudo ${INSTALL_DIR}/run_anodo.sh status"
    LOGS_CMD="sudo tail -f ${LOG_FILE}"
    AUTO_UPDATE_INFO="configura cron manualmente para --update"
    ;;
esac

sleep 2
DISPLAY_PORT="${APP_PORT}"
if [[ -f "${ENV_FILE}" ]]; then
  ENV_PORT="$(grep -E '^PORT=' "${ENV_FILE}" | tail -n 1 | cut -d= -f2- | tr -d ' "\r' || true)"
  if [[ "${ENV_PORT}" =~ ^[0-9]+$ ]]; then
    DISPLAY_PORT="${ENV_PORT}"
  fi
fi

IP_ADDR="$(hostname -I 2>/dev/null | awk '{print $1}' || echo '127.0.0.1')"
URL_SCHEME="http"
if [[ -n "${ACTIVE_SSL_CERT}" && -n "${ACTIVE_SSL_KEY}" && -f "${ACTIVE_SSL_CERT}" && -f "${ACTIVE_SSL_KEY}" ]]; then
  URL_SCHEME="https"
fi
SSL_RENEW_INFO="activo (2 veces/día)"
if [[ "${INIT_SYSTEM}" == "systemd" ]]; then
  SSL_RENEW_INFO="activo 2 veces/día (sudo systemctl status ${SSL_RENEW_TIMER_NAME}.timer)"
elif [[ -f "/etc/cron.d/${SSL_RENEW_TIMER_NAME}" ]]; then
  SSL_RENEW_INFO="activo 2 veces/día (/etc/cron.d/${SSL_RENEW_TIMER_NAME})"
fi
echo ""
echo "=================================================================="
echo "  Ánodo se ha instalado y está activo (${RUNTIME_MODE} · ${INIT_SYSTEM})."
echo "=================================================================="
if [[ "${URL_SCHEME}" == "https" && -n "${ACTIVE_SSL_DOMAIN}" ]]; then
  if [[ "${DISPLAY_PORT}" == "443" ]]; then
    echo "  URL HTTPS:          https://${ACTIVE_SSL_DOMAIN}"
  else
    echo "  URL HTTPS:          https://${ACTIVE_SSL_DOMAIN}:${DISPLAY_PORT}"
  fi
  echo "  Certificado SSL:    ${ACTIVE_SSL_CERT}"
  if [[ "${SSL_AUTO_RENEW}" == "true" ]]; then
    echo "  Auto-renovación:    ${SSL_RENEW_INFO}"
  fi
else
  echo "  URL local:          http://localhost:${DISPLAY_PORT}"
  echo "  URL red:            http://${IP_ADDR}:${DISPLAY_PORT}"
fi
echo "  Base SQLite3:       ${INSTALL_DIR}/.anodo/anodo.db"
echo "  Autenticación:      PAM nativo (/etc/pam.d/anodo)"
echo "  Admin inicial:      ${INITIAL_ADMIN:-usuarios en root/sudo/wheel}"
echo "  Estado:             ${STATUS_CMD}"
echo "  Registros:          ${LOGS_CMD}"
echo "  Buscar cambios:     sudo bash ${INSTALL_DIR}/install.sh --check-update --dir ${INSTALL_DIR}"
echo "  Actualizar ahora:   sudo bash ${INSTALL_DIR}/install.sh --update --dir ${INSTALL_DIR}"
if [[ "${ENABLE_AUTO_UPDATE}" == "true" ]]; then
  echo "  Auto-update:        ${AUTO_UPDATE_INFO}"
fi
echo "=================================================================="
echo ""
if [[ "${URL_SCHEME}" == "https" ]]; then
  echo "HTTPS (Let's Encrypt) activo directamente en la interfaz y WebSocket (/ws -> wss://)."
else
  echo "Sugerencia: usa --ssl-domain <dominio> --ssl-email <correo> --ssl-auto-renew para activar HTTPS con Let's Encrypt."
fi
