#!/usr/bin/env bash
# Instala ffmpeg y yt-dlp en el codespace
set -euo pipefail
sudo apt-get update
sudo apt-get install -y --no-install-recommends ffmpeg
sudo curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp
sudo chmod a+rx /usr/local/bin/yt-dlp
yt-dlp --version
