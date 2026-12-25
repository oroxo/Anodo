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

normalize_ssh_target
validate_branch "${GIT_BRANCH}"
validate_repo "${REPO_URL}"
validate_ssh_target "${SSH_TARGET}"
validate_admin_name "${INITIAL_ADMIN}"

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

if [[ "${RUNTIME_MODE}" != "fastapi" && "${RUNTIME_MODE}" != "node" ]]; then
  echo "Error: --runtime debe ser 'fastapi' o 'node'." >&2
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

if [[ "${RUNTIME_MODE}" == "node" && "${NODE_ARCH_SUPPORTED}" != "true" && "$(node_major_version)" -lt 20 ]]; then
  echo "Error: Node.js 20+ (NodeSource) no está disponible para la arquitectura ${HOST_ARCH}. Usa '--runtime fastapi' (por defecto)." >&2
  exit 1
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
  rm -f "/etc/cron.d/${UPDATE_TIMER_NAME}" "/run/${SERVICE_NAME}.pid" "/etc/pam.d/anodo"
  echo "Servicios y regla PAM eliminados. Los datos en ${INSTALL_DIR} se conservaron."
  exit 0
fi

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

  echo "==> Republicando servicio ${SERVICE_NAME} (${INIT_SYSTEM})..."
  restart_anodo_service "${INIT_SYSTEM}" "${target_dir}"
  sleep 2

  local check_port="${APP_PORT}"
  if [[ -f "${target_dir}/.env" ]]; then
    local env_port
    env_port="$(grep -E '^PORT=' "${target_dir}/.env" | tail -n 1 | cut -d= -f2- | tr -d ' "\r' || true)"
    if [[ "${env_port}" =~ ^[0-9]+$ ]]; then
      check_port="${env_port}"
    fi
  fi

  if is_anodo_service_active "${INIT_SYSTEM}"; then
    local http_code="000"
    if command -v curl >/dev/null 2>&1; then
      http_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${check_port}/api/auth/status" || echo '000')"
    fi
    echo "==> Actualización publicada correctamente (${rev_label}) · HTTP /api/auth/status -> ${http_code}"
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

  if [[ "${RUNTIME_MODE}" == "fastapi" ]]; then
    if [[ ! -d "${target_dir}/.venv" || "${req_changed}" == "true" ]]; then
      echo "==> Actualizando dependencias Python (FastAPI)..."
      install_python_deps "${target_dir}"
    fi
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
  apt-get install -y git curl ca-certificates python3 python3-venv python3-pip pamtester libpam0g encfs fuse3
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
  dnf install -y git curl ca-certificates python3 python3-pip pamtester pam fuse3
  dnf install -y encfs 2>/dev/null || echo "Nota: instala encfs desde EPEL/RPM Fusion si deseas usar Baúl cifrado."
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
  yum install -y git curl ca-certificates python3 python3-pip pam
  PAM_COMMON_FILE="system-auth"
  PAM_ACCT_FILE="system-auth"
else
  echo "Advertencia: gestor de paquetes no reconocido. Asegúrate de tener git, python3, python3-venv, pamtester y encfs." >&2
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

if [[ "${RUNTIME_MODE}" == "fastapi" ]]; then
  echo "==> Configurando entorno virtual Python para backend FastAPI..."
  install_python_deps "${INSTALL_DIR}"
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
EOF
  chmod 600 "${ENV_FILE}"
else
  echo "==> Se conservó el archivo existente ${ENV_FILE}."
fi

echo "==> Instalando servicio (${INIT_SYSTEM} · modo ${RUNTIME_MODE})..."
if [[ "${RUNTIME_MODE}" == "fastapi" ]]; then
  EXEC_CMD="${INSTALL_DIR}/.venv/bin/uvicorn backend.main:app --host 0.0.0.0 --port ${APP_PORT}"
  RUNTIME_EXEC_BIN="${INSTALL_DIR}/.venv/bin/uvicorn"
  RUNTIME_EXEC_ARGS="backend.main:app --host 0.0.0.0 --port \${PORT:-${APP_PORT}}"
else
  NODE_BIN="$(command -v node)"
  EXEC_CMD="${NODE_BIN} --import tsx ${INSTALL_DIR}/server.ts"
  RUNTIME_EXEC_BIN="${NODE_BIN}"
  RUNTIME_EXEC_ARGS="--import tsx ${INSTALL_DIR}/server.ts"
fi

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
    OPENRC_ARGS="backend.main:app --host 0.0.0.0 --port ${APP_PORT}"
    if [[ "${RUNTIME_MODE}" != "fastapi" ]]; then
      OPENRC_ARGS="${RUNTIME_EXEC_ARGS}"
    fi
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
echo ""
echo "=================================================================="
echo "  Ánodo se ha instalado y está activo (${RUNTIME_MODE} · ${INIT_SYSTEM})."
echo "=================================================================="
echo "  URL local:          http://localhost:${DISPLAY_PORT}"
echo "  URL red:            http://${IP_ADDR}:${DISPLAY_PORT}"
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
echo "Recomendación: expón el panel detrás de Nginx o Caddy con HTTPS"
echo "(habilitando Upgrade para WebSocket en /ws) para instalar la PWA en tu teléfono."
