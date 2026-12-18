@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [Ошибка] Node.js не найден. Установите Node.js 22+ с https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Устанавливаем зависимости...
  call npm.cmd install
  if errorlevel 1 (
    echo [Ошибка] Не удалось установить зависимости.
    pause
    exit /b 1
  )
)

echo Запускаем SvoiCord...
start "" "http://localhost:3000"
node server.js
pause
