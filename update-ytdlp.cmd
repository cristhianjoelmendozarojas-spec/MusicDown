@echo off
cd /d "%~dp0"
if exist "bin\yt-dlp.exe" (bin\yt-dlp.exe -U) else (echo No existe bin\yt-dlp.exe. Ejecuta install-deps.cmd)
pause
