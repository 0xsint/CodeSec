@echo off
setlocal
set ROOT_DIR=%~dp0..\..
start "Open Browser" /B "%ROOT_DIR%\node.exe" "%ROOT_DIR%\out\server-cli.js" "codium" "1.121.03429" "824c4c46a288b839f13b24022655329c2aeb9f81" "codium.cmd" "--openExternal" "%*"
endlocal
