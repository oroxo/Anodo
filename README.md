# Ánodo

Panel web de administración y monitoreo para servidores Linux, diseñado como aplicación web progresiva (PWA) adaptable a escritorio y móvil, con backend en **FastAPI + SQLite3**, control de acceso por roles y soporte bilingüe (español e inglés) configurable por usuario.

---

## Características principales

- **Telemetría en tiempo real (`/ws`)**: supervisión continua de CPU, memoria RAM, uso de disco, carga del sistema, red y procesos mediante WebSocket.
- **Detección condicional de temperatura**: si el servidor expone sensores térmicos (`hwmon` o `thermal_zone`), el resumen muestra una tarjeta adicional con la temperatura actual y permite configurar alertas por umbral vía Telegram.
- **Detección condicional de batería y UPS**: las tarjetas de energía y las estadísticas de descarga solo se muestran en el resumen cuando el equipo dispone de una batería (`/sys/class/power_supply`) o un UPS (NUT) detectado.
- **Gestión de energía y apagado controlado**: cambio de perfiles de energía (`ahorro`, `equilibrado`, `rendimiento`), configuración del umbral crítico de batería para apagado automático y envío de notificación previa por Telegram.
- **Control de servicios y FastAPI**: monitoreo y control de unidades `systemd`, comprobación TCP y gestión completa de aplicaciones FastAPI con creación/mantenimiento de entornos virtuales (`venv`).
- **Visor de archivos integrado**:
  - Navegación en lista o cuadrícula, búsqueda, breadcrumbs, creación de carpetas, renombrado y eliminación.
  - Ordenamiento desplegable y opción para mostrar/ocultar archivos ocultos (ocultos por defecto y guardados en el perfil del usuario activo).
  - Carga de archivos desde el dispositivo (botón en barra y opción en menú contextual), selección haciendo clic en toda la fila, resaltado al pasar el cursor y fila activa en vista lista.
  - En vista móvil, el visor se desplaza automáticamente hasta el archivo abierto.
  - Editor de texto y código con detección automática de lenguaje de programación, resaltado de sintaxis, numeración de líneas y atajo `Ctrl+S` / `Cmd+S`.
  - Visualizador de imágenes con ajuste a pantalla / tamaño real y reproductor de video con streaming autenticado mediante tickets temporales.
  - Menú contextual con botón derecho del ratón (abrir, editar código, cargar archivos, descargar, copiar ruta, renombrar y eliminar).
  - Barra de acceso rápido para abrir y cerrar los baúles cifrados del usuario activo.
- **Baúles cifrados privados (`gocryptfs` y `EncFS`)**:
  - Cifrado de envolvente de doble ranura: clave maestra aleatoria de 256 bits protegida por **contraseña mínima de 10 caracteres** y archivo único de recuperación **`.anodokey`**, sin almacenar contraseñas ni llaves en texto plano.
  - Soporte completo para **`gocryptfs`** (recomendado) y **`EncFS`** (heredado y doble ranura), con asistente seguro para convertir baúles EncFS existentes sin perder compatibilidad.
  - **Copias de seguridad semanales inmutables**: retención automática de las últimas **3** copias por baúl (solo restauración, sin opción ni ruta de borrado), en formato **`.tar` sin compresión** por streaming (bajo uso de CPU), cálculo de **SHA-256 al vuelo** y **barra de progreso en vivo** (compatibles con restauración de copias `.tar.gz` anteriores).
  - **Cierre automático opcional y configurable** por baúl (activable/desactivable y de 1 a 1440 minutos sin acceso a sus archivos) y **alerta directa por Telegram** al titular cada vez que se abre un baúl.
  - Desbloqueo por contraseña o archivo `.anodokey` desde la vista de Baúles y la barra rápida en Archivos, además de restablecimiento de contraseña mediante el key file.
- **OpenVPN**: administración de usuarios VPN, generación/descarga de perfiles `.ovpn`, revocación de certificados y monitoreo de sesiones activas en tiempo real.
- **Alertas y bot interactivo de Telegram**: avisos ante eventos críticos (incluyendo temperatura y apagado del equipo) y control remoto mediante comandos autorizados por **nombre de usuario de Telegram** configurado por cuenta. Los usuarios no autorizados reciben una respuesta indicando que no tienen privilegios.
- **Autenticación y control de acceso (RBAC)**: integración nativa con Linux PAM (`/etc/pam.d/anodo`), contraseñas locales cifradas con `scrypt`, permisos granulares por usuario y auditoría de eventos.
- **Internacionalización (ES / EN)**: interfaz completa en español e inglés configurable desde **Parámetros de usuario** o por un administrador en el módulo **Accesos**, guardada en SQLite3 por cuenta.
- **PWA lista para móvil**: manifest web, service worker con caché del shell de la interfaz y botón de instalación directa desde navegadores compatibles (requiere HTTPS en producción).

---

## Arquitectura

| Capa | Tecnología | Ubicación |
| --- | --- | --- |
| Interfaz web (PWA) | React, Vite, Tailwind CSS, TypeScript | `src/`, `public/` |
| Backend | FastAPI, Uvicorn, Python 3 | `backend/` |
| Persistencia | SQLite3 en modo WAL | `.anodo/anodo.db` |
| Instalación y actualización | Bash + `systemd` / `SysVinit` / `OpenRC` | `install.sh` |

El backend FastAPI gestiona la base de datos SQLite3 (`.anodo/anodo.db`), incluyendo métricas históricas, registro de eventos, usuarios, preferencias de idioma, aplicaciones FastAPI, reglas de energía, baúles cifrados y configuración de Telegram.

---

## Requisitos del sistema

- Servidor Linux basado en **Ubuntu / Debian** o **RHEL / CentOS / Rocky / Fedora** (compatible con `amd64`, `arm64` y servidores de 32 bits `i386`/`i686` usando backend FastAPI).
- Permisos de superusuario (`root` / `sudo`) en el servidor destino para instalación de paquetes, servicio `systemd`, PAM y gestión de energía/OpenVPN.
- **Python 3.10+** con `venv` y `pip`.
- **Node.js 20+** únicamente para compilar el frontend (en un servidor `amd64`/`arm64` o en un equipo cliente mediante `--ssh`).
- Utilidades del sistema: `git`, `curl`, `ca-certificates`, `pamtester`, `libpam0g`, `encfs`, `fuse3` y `gocryptfs` (instalado automáticamente por `install.sh` tanto en instalaciones nuevas como en `--update`, con respaldo desde release estática oficial verificada por `SHA256SUMS` en `amd64`, `arm64` y `arm`).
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
| `--runtime fastapi` | Motor de ejecución del backend (FastAPI) | `fastapi` |
| `--dist <ruta>` | Carpeta `dist/` o archivo `.tar.gz` precompilado (para equipos de 32 bits como `i386`/`i686`) | — |
| `--ssh <usuario@host>` | Compila el frontend en el equipo cliente (x64/arm64) e instala o actualiza en el servidor remoto vía SSH | — |
| `--ssh-port <puerto>` | Puerto SSH para `--ssh` | `22` |
| `--ssh-key <ruta>` | Clave privada SSH opcional para `--ssh` | — |
| `--repo <url>` | URL del repositorio Git para actualizaciones | — |
| `--branch <rama>` | Rama Git a seguir | rama actual |
| `--no-git` | Omite operaciones Git al actualizar (útil con paquete local o remoto) | `false` |
| `--check-update` | Verifica si hay commits nuevos en Git (`exit 10` si hay cambios, `exit 0` si está al día) | — |
| `--update` | Actualiza (con `--ssh` usa Git en el cliente y sube el paquete), recompila, reinicia y verifica `/api/auth/status` | — |
| `--auto-update` | Instala y activa `anodo-update.timer` (revisión automática cada 15 min) | — |
| `--ssl-domain <dominio>` | Solicita certificado Let's Encrypt para el dominio y activa HTTPS directo en Uvicorn/FastAPI | — |
| `--ssl-email <correo>` | Correo requerido por Let's Encrypt junto con `--ssl-domain` | — |
| `--ssl-mode <modo>` | Método ACME: `uvicorn` (HTTP-01 por defecto), `apache`, `standalone`, `webroot` o `duckdns` (DNS-01) | `uvicorn` |
| `--ssl-webroot <ruta>` | Directorio webroot personalizado para validación HTTP-01 cuando el puerto 80 ya está en uso | — |
| `--duckdns-token <token>` | Token de DuckDNS para validación DNS-01 (no requiere abrir el puerto 80) | — |
| `--ssl-auto-renew` | Configura renovación automática SSL (`systemd` timer o `cron`) con recarga del servicio | `false` |
| `--ssl-staging` | Usa el entorno de pruebas (`staging`) de Let's Encrypt | `false` |
| `--uninstall` | Detiene y elimina los servicios, tareas y regla PAM creados por Ánodo (no requiere Git) | — |

### Ejemplos de uso

```bash
# Instalación con FastAPI en ruta y puerto personalizados
sudo ./install.sh --dir /opt/anodo --port 3000 --admin admin

# Compilar en tu PC cliente (x64) e instalar directamente en el servidor remoto vía SSH
./install.sh --ssh usuario@servidor --dir /opt/anodo --port 3000 --admin usuario

# Actualizar un servidor remoto vía SSH usando Git en el equipo cliente
./install.sh --ssh usuario@servidor --update --dir /opt/anodo

# Actualización completa remota vía SSH con puerto personalizado, HTTPS por DuckDNS y renovación automática
sh install.sh --ssh usuario@127.0.0.1 --ssh-port 2122 --dir /opt/anodo --port 9000 --admin usuario --ssl-domain tu.dominio.io --ssl-email TU@MAIL.com --ssl-mode duckdns --duckdns-token TU_TOKEN --ssl-auto-renew --update

# Activar HTTPS con Let's Encrypt usando Apache (plugin python3-certbot-apache o DocumentRoot)
sudo ./install.sh --ssl-domain panel.tu-dominio.com --ssl-email admin@tu-dominio.com --ssl-mode apache --ssl-auto-renew

# Activar HTTPS con Let's Encrypt mediante DuckDNS (DNS-01, sin necesidad de abrir el puerto 80)
./install.sh --ssh usuario@servidor --update --dir /opt/anodo --ssl-domain mi-panel.duckdns.org --ssl-email admin@tu-dominio.com --ssl-mode duckdns --duckdns-token TU_TOKEN --ssl-auto-renew

# Activar HTTPS usando el modo uvicorn/webroot integrado (puerto 80 libre)
sudo ./install.sh --ssl-domain panel.tu-dominio.com --ssl-email admin@tu-dominio.com --ssl-auto-renew

# Instalación en servidor de 32 bits (i386/i686) usando una compilación previa del frontend
sudo ./install.sh --dist ./dist.tar.gz

# Instalación con repositorio Git y actualización automática cada 15 minutos
sudo ./install.sh --repo https://github.com/tu-usuario/anodo.git --branch main --auto-update

# Comprobar manualmente si hay actualizaciones disponibles
sudo ./install.sh --check-update

# Aplicar actualizaciones, recompilar y reiniciar el servicio
sudo ./install.sh --update

# Desinstalar los servicios de Ánodo
sudo ./install.sh --uninstall
```

> **Nota sobre `--ssl-mode duckdns`**: sustituye `tu.dominio.io` por tu subdominio `*.duckdns.org` (por ejemplo, `mi-panel.duckdns.org`) y evita dejar espacios entre `\` y la siguiente opción si divides el comando en varias líneas.

### Certificados HTTPS automáticos con Let's Encrypt (`Certbot`)

- **Instalación resiliente de Certbot**: `install.sh` detecta binarios en `PATH`, `/usr/bin/certbot`, `/usr/local/bin/certbot`, `/snap/bin/certbot` y `/opt/certbot/bin/certbot` verificando `--version`. Si falta o no funciona, intenta instalarlo mediante `apt-get` (tolerando avisos de repositorios de terceros), `dnf`/`yum` (habilitando EPEL automáticamente), `apk`, `pacman`, `snap` y, como último respaldo, un entorno virtual aislado en `/opt/certbot`.
- **Modos de validación soportados (`--ssl-mode`)**:
  - `uvicorn` *(por defecto)*: usa `backend.acme_app:app` temporalmente en el puerto 80 (o el Uvicorn activo de Ánodo si ya escucha en `80`).
  - `apache`: detecta `apache2`/`httpd`, instala `python3-certbot-apache` (o `certbot-apache`) si falta y ejecuta `certonly --apache` sin alterar tus `VirtualHosts`. Si el plugin no puede activarse, usa automáticamente el `DocumentRoot` detectado de Apache en modo `webroot`.
  - `webroot`: usa el directorio que indiques con `--ssl-webroot <ruta>`.
  - `standalone`: usa el servidor temporal propio de Certbot.
  - `duckdns`: validación **DNS-01** mediante la API HTTPS de DuckDNS (`--duckdns-token`), ideal si tu router o proveedor de internet bloquea el puerto 80. Guarda el token en `/etc/letsencrypt/duckdns.env` (`chmod 600`) con scripts de autenticación/limpieza privados (`chmod 700`).
- **Renovación y sincronización automática**: `--ssl-auto-renew` crea el temporizador `anodo-ssl-renew.timer` (o tarea en `/etc/cron.d/anodo-ssl-renew`) y `install.sh` actualiza `--ssl-certfile` / `--ssl-keyfile` en `systemd`, `SysVinit`, `OpenRC` y `run_anodo.sh`.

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

---

## Variables de entorno (`.env`)

`install.sh` crea `${INSTALL_DIR}/.env` con permisos `600`. Variables principales:

```env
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
SSL_DOMAIN=
SSL_CERT_PATH=
SSL_KEY_PATH=
ACME_WEBROOT=
TELEGRAM_BOT_TOKEN=
```

> Puedes configurar el token del bot, las alertas (incluyendo temperatura) y los usuarios de Telegram autorizados directamente desde la interfaz web una vez iniciada la sesión.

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

## Proxy inverso con Apache (HTTPS + WebSocket)

Si prefieres publicar Ánodo detrás de Apache (habilita `proxy`, `proxy_http`, `proxy_wstunnel`, `rewrite` y `ssl` con `a2enmod`):

```apache
<VirtualHost *:443>
    ServerName panel.tu-dominio.com

    SSLEngine on
    SSLCertificateFile    /etc/letsencrypt/live/panel.tu-dominio.com/fullchain.pem
    SSLCertificateKeyFile /etc/letsencrypt/live/panel.tu-dominio.com/privkey.pem

    ProxyPreserveHost On
    RequestHeader set X-Forwarded-Proto "https"

    RewriteEngine On
    RewriteCond %{HTTP:Upgrade} =websocket [NC]
    RewriteRule ^/ws(.*) ws://127.0.0.1:3000/ws$1 [P,L]

    ProxyPass        / http://127.0.0.1:3000/
    ProxyPassReverse / http://127.0.0.1:3000/
</VirtualHost>
```

---

## Comandos del bot de Telegram

Solo ejecuta órdenes de usuarios cuyo **nombre de usuario de Telegram** esté configurado en su perfil y habilitado en el módulo de **Alertas**; cualquier usuario no autorizado recibe un mensaje indicando que no tiene privilegios.

| Comando | Descripción |
| --- | --- |
| `/estado` | Muestra uso de CPU, RAM, disco, temperatura (si hay sensor) y estado de batería/AC |
| `/energia` | Indica el perfil de energía actual y el umbral de apagado |
| `/perfil <ahorro\|equilibrado\|rendimiento>` | Cambia el perfil de energía del servidor |
| `/servicios` | Lista el estado de los servicios supervisados |
| `/reiniciar <id_o_unidad>` | Reinicia un servicio específico |
| `/fastapi` | Lista las aplicaciones FastAPI registradas y su estado |
| `/openvpn` | Muestra el estado de OpenVPN y los clientes conectados |
| `/apagar confirmar` | Envía una orden de apagado controlado al servidor |
| `/ayuda` | Muestra la lista de comandos disponibles |

---

## Idioma por usuario (i18n)

- El selector rápido **ES / EN** está disponible en la pantalla de acceso (guardado en el navegador hasta iniciar sesión).
- Una vez autenticado, cada usuario puede cambiar su idioma desde **Parámetros de usuario**; la preferencia se persiste en la columna `language` de la tabla `admins` en SQLite3 mediante `PUT /api/auth/preferences`.
- Los administradores también pueden definir o cambiar el idioma de cualquier cuenta desde el módulo **Accesos** (`PUT /api/users/:username`).

---

## Seguridad

- **Autenticación PAM**: usa la configuración dedicada `/etc/pam.d/anodo` (`chmod 644`). Las cuentas locales usan hash `scrypt`.
- **Autorización por roles (RBAC)**: cada módulo y acción sensible valida los permisos de la sesión en el backend.
- **Protección de archivos y baúles**: validación estricta de rutas dentro de `FILE_BROWSER_ROOT`, acceso a baúles aislado por propietario, cifrado de doble ranura con `scrypt` y verificación en tiempo constante, contraseñas/llaves enviadas exclusivamente por `stdin` a `gocryptfs`/`encfs`, copias inmutables (`chmod 400`) ocultas del explorador (incluso para administradores) y verificación `SHA-256` + protección contra *path traversal* y enlaces simbólicos inseguros antes de restaurar.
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
- **No se pueden abrir baúles `gocryptfs`/`EncFS`**: confirma que `gocryptfs` o `encfs` y `fuse3` estén instalados y que el usuario del servicio tenga acceso a `/dev/fuse`. Si falta `gocryptfs`, vuelve a ejecutar `install.sh --update` para instalarlo automáticamente.
- **El botón de prueba de Telegram funciona pero no llegan alertas de eventos**: verifica que el interruptor **Activas** esté encendido y guardado en el módulo **Alertas** (el botón de prueba fuerza el envío aunque las alertas estén pausadas), y que cada usuario tenga su `@usuario` configurado en **Parámetros de usuario** y haya enviado `/start` al bot.
- **La actualización automática no se ejecuta**: comprueba el estado del temporizador con `systemctl status anodo-update.timer` y sus registros con `journalctl -u anodo-update.service -n 50`.
- **El botón de instalar PWA no aparece en móvil**: accede al panel mediante un certificado HTTPS válido; los navegadores móviles restringen la instalación de PWAs a contextos seguros.

---

## Cambios recientes

- **Baúles de doble ranura (`gocryptfs` + `EncFS`), copias inmutables y progreso en vivo**: incorporada clave maestra aleatoria de 256 bits con contraseña mínima de 10 caracteres + archivo de recuperación `.anodokey`, conversión segura desde EncFS heredado, copias semanales inmutables (últimas 3, solo restauración) en `.tar` por streaming de bajo consumo de CPU con barra de progreso y `SHA-256` al vuelo, cierre automático opcional y configurable (1–1440 min), e instalación automática de `gocryptfs` tanto en instalaciones nuevas como en `--update`.
- **Alertas de Telegram mejoradas**: corregida la notificación directa al titular del baúl leyendo el `@usuario` configurado en el perfil (incluidas cuentas por entorno), sincronización automática de chats vinculados al enviar eventos y envío asíncrono con registro de errores.
- **Soporte Apache y DuckDNS en Certbot (`install.sh`)**: añadidos `--ssl-mode apache` (con instalación automática de `python3-certbot-apache` y respaldo al `DocumentRoot` detectado) y `--ssl-mode duckdns --duckdns-token` (validación DNS-01 sin puerto 80). Además se fortaleció la instalación de Certbot (`apt`, `dnf`/`yum` + EPEL, `snap` y `venv` `/opt/certbot`), la gestión del servidor ACME temporal y la sincronización de parámetros SSL en `systemd`, `SysVinit`, `OpenRC` y `standalone`.
- **Eliminación del backend de Node.js**: Ánodo funciona exclusivamente con backend **FastAPI + SQLite3**; Vite se mantiene solo para desarrollo y compilación de la interfaz PWA.
- **Detección de temperatura y alertas por Telegram**: lectura automática de sensores Linux (`hwmon` y `thermal_zone`), tarjeta condicional en el resumen, reporte en `/estado` y notificaciones por umbral configurable.
- **Telegram por nombre de usuario**: autorización basada en el usuario configurado y habilitado en cada perfil, con aviso explícito a usuarios sin privilegios.
- **Mejoras en archivos y baúles cifrados**: asistente interactivo para explorar/crear baúles, carga de archivos desde el dispositivo, menú de ordenamiento, toggle de archivos ocultos persistido por usuario, clic/hover en toda la fila y desplazamiento automático del visor en móvil.
- **Despliegue remoto por SSH en `install.sh`**: añadidos `--ssh`, `--ssh-port` y `--ssh-key` para ejecutar Git y compilar la PWA en el equipo cliente (x64/arm64) e instalar, actualizar o desinstalar en servidores remotos reutilizando la sesión SSH (`ControlMaster`).
- **Compatibilidad con Linux de 32 bits (`i386` / `i686`)**: detección de arquitectura en `install.sh` y `start_fastapi.sh` para omitir NodeSource, generar `SESSION_SECRET` con Python 3, respaldar dependencias Python base cuando `uvicorn[standard]` no puede compilar y añadir soporte para `--dist`.
- **Internacionalización completa (ES / EN)**: traducción integral de todos los módulos y vistas guardada por usuario en SQLite3.

---

## Licencia

Distribuido para administración privada e interna de servidores. Ajusta los términos de licencia según las políticas de tu organización.
