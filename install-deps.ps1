# install-deps.ps1 - Descarga yt-dlp.exe y ffmpeg.exe en .\bin
# Ejecutar: powershell -ExecutionPolicy Bypass -File .\install-deps.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$bin = Join-Path $root 'bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null

function Download-File([string]$url, [string]$out) {
  Write-Host "Descargando $url ..."
  try {
    Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing -MaximumRedirection 5
  } catch {
    Write-Host "Invoke-WebRequest fallo, intentando con curl.exe ..."
    & curl.exe -L --fail -o $out $url
    if ($LASTEXITCODE -ne 0) { throw "No se pudo descargar $url" }
  }
}

# --- yt-dlp ---
$ytdlp = Join-Path $bin 'yt-dlp.exe'
$ytdlpUrls = @(
  'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
  'https://yt-dlp.org/downloads/latest/yt-dlp.exe'
)
$ok = $false
foreach ($u in $ytdlpUrls) {
  try {
    Download-File $u $ytdlp
    $ok = $true
    break
  } catch {
    Write-Host "Fallo: $($_.Exception.Message)"
  }
}
if (-not $ok) { throw "No se pudo descargar yt-dlp.exe. Revisa tu conexion." }
Write-Host "yt-dlp.exe listo."

# --- ffmpeg (essentials zip desde gyan.dev) ---
$ffmpegExe = Join-Path $bin 'ffmpeg.exe'
$ffprobeExe = Join-Path $bin 'ffprobe.exe'
$zip = Join-Path $env:TEMP ("ffmpeg-essentials-" + [guid]::NewGuid().ToString() + ".zip")
$extract = Join-Path $env:TEMP ("ffmpeg-extract-" + [guid]::NewGuid().ToString())
$ffUrls = @(
  'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
  'https://github.com/GyanD/codexffmpeg/releases/download/7.1.1/ffmpeg-7.1.1-essentials_build.zip'
)
$ok = $false
foreach ($u in $ffUrls) {
  try {
    Download-File $u $zip
    $ok = $true
    break
  } catch {
    Write-Host "Fallo: $($_.Exception.Message)"
  }
}
if (-not $ok) { throw "No se pudo descargar ffmpeg. Revisa tu conexion." }

Write-Host "Extrayendo ffmpeg..."
Expand-Archive -Path $zip -DestinationPath $extract -Force
$ff = Get-ChildItem -Path $extract -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
$fp = Get-ChildItem -Path $extract -Recurse -Filter 'ffprobe.exe' | Select-Object -First 1
if (-not $ff) { throw "No se encontro ffmpeg.exe dentro del zip" }
Copy-Item $ff.FullName $ffmpegExe -Force
if ($fp) { Copy-Item $fp.FullName $ffprobeExe -Force }
Remove-Item $zip -Force -ErrorAction SilentlyContinue
Remove-Item $extract -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "ffmpeg.exe listo."

Write-Host ""
Write-Host "=== Verificacion ==="
& $ytdlp --version
& $ffmpegExe -version | Select-Object -First 1
Write-Host ""
Write-Host "Listo. Binarios en: $bin"
