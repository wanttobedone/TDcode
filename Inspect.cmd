@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
if exist ".tools\node_modules\node-win-x64\bin\node.exe" (
  ".tools\node_modules\node-win-x64\bin\node.exe" inspect.mjs --prompt
) else (
  node inspect.mjs --prompt
)
pause
endlocal
