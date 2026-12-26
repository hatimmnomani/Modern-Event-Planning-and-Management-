@echo off
rem Windows: double-click this file
cd /d "%~dp0"
node -e "const [a,b]=process.versions.node.split(String.fromCharCode(46)).map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)" 2>nul
if errorlevel 1 (
  echo Install Node.js 24 LTS from https://nodejs.org, then run this again.
  pause
  exit /b 1
)
if not exist node_modules call npm ci --omit=dev
if errorlevel 1 (
  pause
  exit /b 1
)
node server\index.ts
pause
