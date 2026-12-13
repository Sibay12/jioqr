@echo off
cd /d "%~dp0"
title QR Serial Bot

if not exist ".env" (
  echo.
  echo  .env file not found. Copying .env.example to .env ...
  copy ".env.example" ".env" >nul
  echo.
  echo  Please open .env in Notepad and fill in BOT_TOKEN, UPI_ID, PAYEE_NAME,
  echo  GMAIL_USER, GMAIL_APP_PASSWORD, ADMIN_PASSWORD and ADMIN_CHAT_ID,
  echo  then run this file again.
  echo.
  pause
  exit /b
)

if not exist "node_modules" (
  echo Installing dependencies, please wait...
  call npm install
  if errorlevel 1 (
    echo.
    echo  npm install failed. Make sure Node.js is installed: https://nodejs.org
    pause
    exit /b
  )
)

echo.
echo Starting QR Serial Bot + Admin Panel...
echo Press Ctrl+C in this window to stop.
echo.
node server.js

pause
