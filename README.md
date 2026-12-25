# Ánodo

Panel web de administración y monitoreo para servidores Linux, diseñado como aplicación web progresiva (PWA) adaptable a escritorio y móvil, con backend en **FastAPI + SQLite3** (y entorno alternativo en Node.js 22), control de acceso por roles y soporte bilingüe (español e inglés) configurable por usuario.

---

## Características principales

- **Telemetría en tiempo real (`/ws`)**: supervisión continua de CPU, memoria RAM, uso de disco, carga del sistema, red y procesos mediante WebSocket.
- **Detección condicional de batería y UPS**: las tarjetas de energía y las estadísticas de descarga solo se muestran en el resumen cuando el equipo dispone de una batería (`/sys/class/power_supply`) o un UPS (NUT) detectado.
- **Gestión de energía y apagado controlado**: cambio de perfiles de energía (`ahorro`, `equilibrado`, `rendimiento`), configuración del umbral crítico de batería para apagado automático y envío de notificación previa por Telegram.
- **Control de servicios y FastAPI**: monitoreo y control de unidades `systemd`, comprobación TCP y gestión completa de aplicaciones FastAPI con creación/mantenimiento de entornos virtuales (`venv`).
- **Visor de archivos integrado**:
  - Navegación en lista o cuadrícula, búsqueda, breadcrumbs, creación de carpetas, renombrado y eliminación.
  - Editor de texto y código con detección automática de lenguaje de programación, resaltado de sintaxis, numeración de líneas y atajo `Ctrl+S` / `Cmd+S`.
  - Visualizador de imágenes con ajuste a pantalla / tamaño real y reproductor de video con streaming autenticado mediante tickets temporales.
  - Menú contextual con botón derecho del ratón (abrir, editar código, descargar, copiar ruta, renombrar y eliminar).
  - Barra de acceso rápido para abrir y cerrar los baúles cifrados del usuario activo.
- **Baúles cifrados privados (EncFS)**: cada usuario registra y gestiona sus propios baúles cifrados; ningún otro usuario puede verlos, abrirlos ni explorarlos desde Ánodo. La contraseña se envía únicamente por `stdin` y no se almacena.
- **OpenVPN**: administración de usuarios VPN, generación/descarga de perfiles `.ovpn`, revocación de certificados y monitoreo de sesiones activas en tiempo real.
- **Alertas y bot interactivo de Telegram**: avisos ante eventos críticos (incluyendo apagado del equipo) y control remoto del servidor mediante comandos autorizados.
- **Autenticación y control de acceso (RBAC)**: integración nativa con Linux PAM (`/etc/pam.d/anodo`), contraseñas locales cifradas con `scrypt`, permisos granulares por usuario y auditoría de eventos.
- **Internacionalización (ES / EN)**: interfaz completa en español e inglés configurable desde **Parámetros de usuario** o por un administrador en el módulo **Accesos**, guardada en SQLite3 por cuenta.
- **PWA lista para móvil**: manifest web, service worker con caché del shell de la interfaz y botón de instalación directa desde navegadores compatibles (requiere HTTPS en producción).

---

## Arquitectura

| Capa | Tecnología | Ubicación |
| --- | --- | --- |
| Interfaz web (PWA) | React, Vite, Tailwind CSS, TypeScript | `src/`, `public/` |
| Backend principal | FastAPI, Uvicorn, Python 3 | `backend/` |
| Backend alternativo | Node.js 22, Express, `tsx`, `node:sqlite` | `server.ts`, `server/` |
| Persistencia | SQLite3 en modo WAL | `.anodo/anodo.db` |
| Instalación y actualización | Bash + `systemd` | `install.sh` |

Ambos backends comparten la misma estructura de base de datos SQLite3 (`.anodo/anodo.db`), incluyendo métricas históricas, registro de eventos, usuarios, preferencias de idioma, aplicaciones FastAPI, reglas de energía, baúles cifrados y configuración de Telegram.

---

## Requisitos del sistema

- Servidor Linux basado en **Ubuntu / Debian** o **RHEL / CentOS / Rocky / Fedora** (compatible con `amd64`, `arm64` y servidores de 32 bits `i386`/`i686` usando backend FastAPI).
- Permisos de superusuario (`root` / `sudo`) en el servidor destino para instalación de paquetes, servicio `systemd`, PAM y gestión de energía/OpenVPN.
- **Python 3.10+** con `venv` y `pip`.
- **Node.js 20+** únicamente para compilar el frontend (en un servidor `amd64`/`arm64` o en un equipo cliente mediante `--ssh`) o para ejecutar el runtime alternativo en Node.js.
- Utilidades del sistema: `git`, `curl`, `ca-certificates`, `pamtester`, `libpam0g`, `encfs`, `fuse3`.
- Para despliegue remoto desde cliente: `ssh` y `tar`.
- Opcional según módulos usados: `openvpn` + `easy-rsa` (VPN), `nut` (UPS), `power-profiles-daemon` o `cpufreq` (perfiles de energía).

---

## Instalación rápida con `install.sh`

El script `install.sh` prepara las dependencias del sistema, crea los directorios protegidos, configura PAM (`/etc/pam.d/anodo`), genera el archivo `.env`, compila el frontend e instala el servicio de inicio según el sistema init activo (`systemd`, `SysVinit` `/etc/init.d/anodo`, `OpenRC` o lanzador `run_anodo.sh`).

```bash
chmod +x install.sh
sudo ./install.sh
```

### Opciones disponibles

| Opción | Descripción | Valor por defecto |
| --- | --- | --- |
| `--dir <ruta>` | Directorio de instalación | `/opt/anodo` |
| `--port <puerto>` | Puerto HTTP de escucha | `3000` |
| `--admin <usuario>` | Usuario administrador inicial | — |
| `--runtime fastapi\|node` | Motor de ejecución del backend | `fastapi` |
| `--dist <ruta>` | Carpeta `dist/` o archivo `.tar.gz` precompilado (para equipos de 32 bits como `i386`/`i686`) | — |
| `--ssh <usuario@host>` | Compila el frontend en el equipo cliente (x64/arm64) e instala o actualiza en el servidor remoto vía SSH | — |
| `--ssh-port <puerto>` | Puerto SSH para `--ssh` | `22` |
| `--ssh-key <ruta>` | Clave privada SSH opcional para `--ssh` | — |
| `--repo <url>` | URL del repositorio Git para actualizaciones | — |
| `--branch <rama>` | Rama Git a seguir | rama actual |
| `--check-update` | Verifica si hay commits nuevos en Git (`exit 10` si hay cambios, `exit 0` si está al día) | — |
| `--update` | Descarga cambios (`git pull --ff-only`), reinstala dependencias si cambiaron, recompila, reinicia y verifica `/api/auth/status` | — |
| `--auto-update` | Instala y activa `anodo-update.timer` (revisión automática cada 15 min) | — |
| `--uninstall` | Detiene y elimina los servicios `systemd` creados por Ánodo | — |

### Ejemplos de uso

```bash
# Instalación con FastAPI en ruta y puerto personalizados
sudo ./install.sh --dir /opt/anodo --port 3000 --runtime fastapi --admin admin

# Compilar en tu PC cliente (x64) e instalar directamente en el servidor remoto vía SSH
./install.sh --ssh usuario@servidor --dir /opt/anodo --port 3000 --admin usuario

# Actualizar un servidor remoto vía SSH usando la compilación del equipo cliente
./install.sh --ssh usuario@servidor --update --dir /opt/anodo

# Instalación en servidor de 32 bits (i386/i686) usando una compilación previa del frontend
sudo ./install.sh --dist ./dist.tar.gz --runtime fastapi

# Instalación con repositorio Git y actualización automática cada 15 minutos
sudo ./install.sh --repo https://github.com/tu-usuario/anodo.git --branch main --auto-update

# Comprobar manualmente si hay actualizaciones disponibles
sudo ./install.sh --check-update

# Aplicar actualizaciones, recompilar y reiniciar el servicio
sudo ./install.sh --update

# Desinstalar los servicios systemd
sudo ./install.sh --uninstall
```

### Compatibilidad con 32 bits (`i386` / `i686`)

- NodeSource solo ofrece paquetes para `amd64` y `arm64`, y las herramientas modernas de compilación frontend (Vite 8 / Tailwind v4) no publican binarios para Linux de 32 bits.
- En equipos `i386`/`i686`, `install.sh` omite NodeSource automáticamente, genera `SESSION_SECRET` con Python 3 (con respaldo en `openssl`, `node` o `/dev/urandom`), instala el backend **FastAPI + SQLite3** (con respaldo automático a dependencias base `fastapi`, `pydantic`, `uvicorn` y `websockets` si falla algún extra compilado de `uvicorn[standard]`) y utiliza la carpeta `dist/` precompilada.
- Si `dist/index.html` todavía no está presente, FastAPI termina de instalarse sin abortar y responde con `HTTP 503` indicando cómo copiar `dist/` o usar `--dist`; una vez copiada la carpeta, la interfaz se sirve dinámicamente de inmediato.
- Si prefieres hacerlo manualmente, compila `dist/` en un equipo de 64 bits (`npm install && npm run build`) y pásalo con `--dist` o cópialo a `/opt/anodo/dist`.

### Despliegue remoto por SSH (compilar en cliente y desplegar en servidor)

Desde un equipo cliente de 64 bits (sin necesidad de `sudo` local) puedes compilar el frontend PWA e instalar o actualizar Ánodo directamente en un servidor remoto (incluidos servidores `i386`/`i686`):

1. Compila `dist/` en el equipo cliente (o reutiliza una compilación previa si pasas `--dist`).
2. Empaqueta el proyecto excluyendo secretos y datos locales (`.env*` salvo `.env.example`, `.anodo/`, `.git/`, `node_modules/`, `.venv/`, `baules_cifrados/`, `fastapi_apps/`, `dev-dist/`, `coverage/`, `*.log`).
3. Sube los paquetes reutilizando una única sesión SSH (`ControlMaster`) a un directorio temporal en `/tmp/anodo-deploy-*`.
4. Ejecuta `install.sh` en el servidor remoto (con `sudo` interactivo si el usuario no es `root`), preserva `.env`, `.anodo/anodo.db`, `baules_cifrados/` y `fastapi_apps/`, reinicia el servicio `anodo` y limpia siempre el directorio temporal al terminar.

```bash
# Instalación inicial o redespliegue completo desde el cliente
./install.sh --ssh usuario@servidor --dir /opt/anodo --port 3000 --admin usuario

# Con puerto SSH personalizado (también admite usuario@servidor:2222) y clave privada
./install.sh --ssh usuario@servidor --ssh-port 2222 --ssh-key ~/.ssh/id_ed25519 --dir /opt/anodo
./install.sh --ssh usuario@servidor:2222 --dir /opt/anodo

# Actualizar un servidor con despliegue Git y subir dist/ recién compilado desde el cliente
./install.sh --ssh usuario@servidor --update --dir /opt/anodo

# Comprobar actualizaciones Git en el servidor remoto sin compilar localmente
./install.sh --ssh usuario@servidor --check-update --dir /opt/anodo

# Desinstalar los servicios del servidor remoto
./install.sh --ssh usuario@servidor --uninstall --dir /opt/anodo
```

---

## Instalación manual

### 1. Compilar el frontend

```bash
npm install
npm run build
```

### 2. Iniciar con el backend principal (FastAPI)

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r backend/requirements.txt
chmod +x start_fastapi.sh
./start_fastapi.sh
```

`start_fastapi.sh` crea `.venv` automáticamente, instala dependencias de `backend/requirements.txt` (con respaldo a dependencias base compatibles en arquitecturas de 32 bits) y solo intenta compilar el frontend en `x86_64`/`aarch64` si falta `dist/index.html`.

También puede ejecutarse directamente con Uvicorn:

```bash
.venv/bin/uvicorn backend.main:app --host 0.0.0.0 --port 3000
```

### 3. Iniciar con el runtime alternativo (Node.js 22)

```bash
node --import tsx server.ts
```

---

## Variables de entorno (`.env`)

`install.sh` crea `${INSTALL_DIR}/.env` con permisos `600`. Variables principales:

```env
NODE_ENV=production
PORT=3000
SESSION_SECRET=cadena_aleatoria_segura
ANODO_DB_PATH=/opt/anodo/.anodo/anodo.db
AUTH_MODE=pam
PAM_SERVICE=anodo
INITIAL_SUPERADMIN=admin
FASTAPI_BASE_DIR=/opt/anodo/fastapi_apps
FILE_BROWSER_ROOT=/opt/anodo
VAULT_BASE_DIR=/opt/anodo/baules_cifrados
NUT_UPS_NAME=
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
```

> Puedes configurar o actualizar el token y el chat autorizado de Telegram directamente desde la interfaz web una vez iniciada la sesión.

---

## Proxy inverso con Nginx (HTTPS + WebSocket)

Para instalar la PWA en teléfonos y proteger las credenciales PAM, publica Ánodo detrás de HTTPS con soporte para WebSocket en `/ws`:

```nginx
server {
    listen 443 ssl http2;
    server_name panel.tu-dominio.com;

    ssl_certificate     /etc/letsencrypt/live/panel.tu-dominio.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/panel.tu-dominio.com/privkey.pem;

    client_max_body_size 100M;

    location /ws {
        proxy_pass http://127.0.0.1:3000/ws;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

---

## Comandos del bot de Telegram

Solo responde a mensajes enviados desde el `TELEGRAM_CHAT_ID` autorizado.

| Comando | Descripción |
| --- | --- |
| `/estado` | Muestra uso de CPU, RAM, disco y estado de batería/AC |
| `/energia` | Indica el perfil de energía actual y el umbral de apagado |
| `/perfil <ahorro\|equilibrado\|rendimiento>` | Cambia el perfil de energía del servidor |
| `/servicios` | Lista el estado de los servicios supervisados |
| `/reiniciar <id_o_unidad>` | Reinicia un servicio específico |
| `/fastapi` | Lista las aplicaciones FastAPI registradas y su estado |
| `/openvpn` | Muestra el estado de OpenVPN y los clientes conectados |
| `/apagar confirmar` | Envía una orden de apagado controlado al servidor |
| `/ayuda` | Muestra la lista de comandos disponibles |

*Nota*: en el runtime alternativo de Node.js también están disponibles `/restartapi <id>` y `/baules`.

---

## Idioma por usuario (i18n)

- El selector rápido **ES / EN** está disponible en la pantalla de acceso (guardado en el navegador hasta iniciar sesión).
- Una vez autenticado, cada usuario puede cambiar su idioma desde **Parámetros de usuario**; la preferencia se persiste en la columna `language` de la tabla `admins` en SQLite3 mediante `PUT /api/auth/preferences`.
- Los administradores también pueden definir o cambiar el idioma de cualquier cuenta desde el módulo **Accesos** (`PUT /api/users/:username`).

---

## Seguridad

- **Autenticación PAM**: usa la configuración dedicada `/etc/pam.d/anodo` (`chmod 644`). Las cuentas locales usan hash `scrypt`.
- **Autorización por roles (RBAC)**: cada módulo y acción sensible valida los permisos de la sesión en el backend.
- **Protección de archivos y baúles**: validación estricta de rutas dentro de `FILE_BROWSER_ROOT`, acceso a baúles aislado por propietario y contraseña enviada exclusivamente por `stdin` a `encfs`.
- **Ejecución segura de comandos**: los subprocesos del sistema se ejecutan con argumentos parametrizados sin invocación de shell (`shell=False` / `execFile`).
- **Archivos sensibles restringidos**: `.env` y la base de datos SQLite3 en `.anodo/anodo.db` se mantienen con permisos `600` y el directorio `.anodo` con `700`.
- **Streaming multimedia con tickets**: los videos se reproducen mediante tickets temporales firmados y de corto alcance en lugar de exponer el token principal en la URL.
- **Consultas SQL parametrizadas**: todas las lecturas y escrituras en SQLite3 usan parámetros enlazados.
- **Seguridad en el instalador y despliegue SSH**: validación estricta de `--ssh`, `--ssh-port`, `--admin`, `--branch` y `--repo`; escape seguro de argumentos remotos; exclusión explícita de secretos y datos locales en el empaquetado SSH; generación criptográfica de `SESSION_SECRET` mediante Python 3 (`secrets`) y limpieza garantizada del directorio temporal remoto.

---

## Solución de problemas

- **El servicio no inicia**: revisa el registro con `sudo journalctl -u anodo -n 100 --no-pager` y comprueba que el puerto configurado en `.env` no esté ocupado.
- **Error `Unsupported architecture: i386` en versiones anteriores**: usa la versión actual de `install.sh`, que omite NodeSource automáticamente en 32 bits y acepta `--dist` o despliegue desde un cliente de 64 bits con `--ssh usuario@servidor`.
- **Respuesta `HTTP 503` indicando que falta `dist/index.html`**: compila el frontend en un equipo de 64 bits (`npm install && npm run build`) y despliega con `./install.sh --ssh usuario@servidor` o `sudo ./install.sh --dist ./dist.tar.gz`.
- **Fallo al usar `--ssh`**: verifica que `ssh` y `tar` estén instalados en el equipo cliente, que el usuario remoto tenga permisos `sudo` y que el puerto indicado en `--ssh-port` sea accesible.
- **Error de autenticación PAM**: verifica que `/etc/pam.d/anodo` exista y que `pamtester` esté instalado en el sistema.
- **No aparecen tarjetas de energía**: Ánodo oculta las tarjetas de batería/UPS cuando `/sys/class/power_supply` no reporta batería ni hay un dispositivo NUT configurado en `NUT_UPS_NAME`.
- **No se pueden abrir baúles EncFS**: confirma que `encfs` y `fuse3` estén instalados y que el usuario del servicio tenga acceso a `/dev/fuse`.
- **La actualización automática no se ejecuta**: comprueba el estado del temporizador con `systemctl status anodo-update.timer` y sus registros con `journalctl -u anodo-update.service -n 50`.
- **El botón de instalar PWA no aparece en móvil**: accede al panel mediante un certificado HTTPS válido; los navegadores móviles restringen la instalación de PWAs a contextos seguros.

---

## Cambios recientes

- **Despliegue remoto por SSH en `install.sh`**: añadidos `--ssh`, `--ssh-port` y `--ssh-key` para compilar la PWA en un equipo cliente (x64/arm64) e instalar o actualizar directamente en servidores remotos reutilizando la sesión SSH (`ControlMaster`), excluyendo secretos locales, preservando `.env` y SQLite3, limpiando archivos temporales y reiniciando el servicio `anodo` automáticamente.
- **Compatibilidad con Linux de 32 bits (`i386` / `i686`)**: detección de arquitectura en `install.sh` y `start_fastapi.sh` para omitir NodeSource, generar `SESSION_SECRET` con Python 3, respaldar dependencias Python base cuando `uvicorn[standard]` no puede compilar, añadir soporte para `--dist` y servir `dist/` dinámicamente desde FastAPI (con aviso `HTTP 503` si falta).
- **Internacionalización completa (ES / EN)**: traducción integral de todos los módulos y vistas con selector en acceso, guardado por usuario en SQLite3 (`PUT /api/auth/preferences`) desde **Parámetros de usuario** y administración por cuenta en **Accesos**.
- **Actualización automatizada vía Git**: comandos `--check-update`, `--update` y `--auto-update` (`anodo-update.timer` cada 15 minutos) con verificación HTTP en `/api/auth/status`.
- **Migración a FastAPI + SQLite3 y PWA**: backend principal en `backend/` con persistencia WAL en `.anodo/anodo.db`, interfaz adaptable a móvil y lista para instalarse como PWA.

---

## Licencia

Distribuido para administración privada e interna de servidores. Ajusta los términos de licencia según las políticas de tu organización.
