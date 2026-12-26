# Music Web (local) - YouTube -> MP3

Pequena web local para buscar un artista/cancion en YouTube y descargar el audio como MP3 con un click.

## Requisitos
- Node.js (ya instalado)
- **yt-dlp** (busqueda + descarga)
- **ffmpeg** (conversion a MP3)

## Instalar los complementos (en esta carpeta)
Opcion A (automatica, requiere internet): doble clic en `install-deps.cmd`
(o en PowerShell):
```powershell
cd C:\Users\Cristhian\music-web
powershell -ExecutionPolicy Bypass -File .\install-deps.ps1
```
Esto descarga `yt-dlp.exe` y `ffmpeg.exe` dentro de `.\bin\` (la app los usa automaticamente).

Opcion B (manual): descarga y coloca estos archivos en `C:\Users\Cristhian\music-web\bin\`:
- `yt-dlp.exe` -> https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe
- `ffmpeg.exe` (y `ffprobe.exe`) desde https://www.gyan.dev/ffmpeg/builds/ (essentials zip)

Opcion C (sistema, con winget):
```powershell
winget install yt-dlp.yt-dlp
winget install Gyan.FFmpeg
```

## Ejecutar
Doble clic en `start.cmd`, o:
```powershell
cd C:\Users\Cristhian\music-web
npm start
```
Luego abre: http://localhost:3000

## Uso
1. Escribe el artista (ej. `Grupo 5`) y pulsa "Buscar".
2. Descarga una cancion con "Descargar MP3" (se guarda como `Nombre - Grupo 5.mp3`),
   o pulsa "Descargar TODO en un ZIP" para bajarlas todas en un solo archivo.

## Nota legal
Usa esta herramienta solo para contenido que tengas derecho a descargar (dominio publico, Creative Commons, material propio, etc.). Respetar derechos de autor y los terminos de la plataforma es responsabilidad del usuario.

## Problemas comunes
- Error 403: ejecuta `update-ytdlp.cmd`.
- La app solo acepta conexiones desde este equipo. Para abrirla en la red local usa `HOST=0.0.0.0` (no tiene usuarios ni clave).

## Ajustes
- CACHE_MAX_MB: tamano maximo de la cache (por defecto 2048).

## Ejecutar en GitHub (Codespaces)

1. En el repositorio: **Code → Codespaces → Create codespace**.
2. Espera a que termine la instalacion (Node, ffmpeg y yt-dlp). El servidor arranca solo.
3. Abre la pestana **Ports** y entra al puerto **3000**. Dejalo en privado: la app no tiene contrasena.

Si el servidor no esta activo, ejecuta `npm start`. YouTube suele bloquear servidores en la nube
(error 403 o "confirm you're not a bot"); en ese caso usa la app en tu PC.
Descarga solo contenido que tengas permiso de descargar.

## Desplegar en Render

1. En Render: **New → Blueprint** y elige este repositorio y la rama.
2. Escribe `APP_PASSWORD` (usa una contrasena larga).
3. Al entrar a la web, el usuario puede ser cualquiera; la contrasena es `APP_PASSWORD`.

