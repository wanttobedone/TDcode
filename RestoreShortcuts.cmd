@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
if exist ".tools\node_modules\node-win-x64\bin\node.exe" (
  ".tools\node_modules\node-win-x64\bin\node.exe" scripts\shortcuts.mjs restore
) else (
  node scripts\shortcuts.mjs restore
)
if errorlevel 1 pause
endlocal
