@echo off
setlocal
cd /d "%~dp0"
echo Instalando dependencias (yt-dlp + ffmpeg) en .\bin ...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-deps.ps1"
if errorlevel 1 (
  echo.
  echo Hubo un error instalando dependencias. Revisa tu conexion a internet.
  pause
  exit /b 1
)
echo.
echo Todo listo. Ya puedes ejecutar start.cmd
pause
