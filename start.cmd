@echo off
cd /d "%~dp0"
echo Iniciando Music Web...
echo Abre http://localhost:3000 en tu navegador.
echo (Cierra esta ventana para detener el servidor)
echo.
node server.js
pause
