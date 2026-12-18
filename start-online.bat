@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [Ошибка] Node.js не найден. Установите Node.js 22+ с https://nodejs.org/
  pause
  exit /b 1
)

where ssh >nul 2>nul
if errorlevel 1 (
  echo [Ошибка] Встроенный клиент OpenSSH ^(ssh^) не найден в Windows.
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

powershell -NoProfile -Command "try { Invoke-WebRequest -Uri 'http://127.0.0.1:3000/api/server-info' -UseBasicParsing -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }"
if errorlevel 1 (
  echo Запускаем сервер SvoiCord...
  start "SvoiCord Server" cmd /k "cd /d ""%~dp0"" && node server.js"
  timeout /t 2 /nobreak >nul
  start "" "http://localhost:3000"
) else (
  echo Сервер SvoiCord уже запущен на порту 3000.
)

echo.
echo ========================================================================
echo  Поднимаем HTTPS-туннель через встроенный Windows SSH ^(localhost.run^)...
echo  Ничего лишнего не скачивается. Скопируйте ссылку https://....lhr.life
echo  и отправьте друзьям. Не закрывайте это окно, пока общаетесь!
echo ========================================================================
echo.
ssh -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -R 80:127.0.0.1:3000 nokey@localhost.run
pause
