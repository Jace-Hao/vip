@echo off
setlocal
cd /d "%~dp0"
title 微信AI助手·服务号自动回复

rem ---- 查找 Node.js ----
set "NODE_EXE="
if exist "D:\node.js\node.exe" set "NODE_EXE=D:\node.js\node.exe"
if not defined NODE_EXE for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
if not defined NODE_EXE (
  echo [错误] 未找到 Node.js，请确认 D:\node.js 存在或将 Node 加入 PATH。
  pause
  exit /b 1
)

rem ---- 端口占用检测（避免重复启动） ----
netstat -ano | findstr ":8792" | findstr "LISTENING" >nul
if %errorlevel%==0 (
  echo [提示] 服务已在运行中（端口 8792 已监听）。
  echo        如打不开管理页，请先运行「停止.cmd」再重新启动。
  start "" http://127.0.0.1:8792/admin
  pause
  exit /b 0
)

echo 正在启动微信AI助手（首次启动需加载会员/订单数据，约十几秒）...
"%NODE_EXE%" "%~dp0server.mjs"
echo.
echo [服务已退出] 如需排查，请把上方错误信息发给维护者。
pause
