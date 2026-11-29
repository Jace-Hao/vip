@echo off
setlocal
cd /d "%~dp0"
title 微信AI助手·控制窗口

rem ---- 查找 Node.js ----
set "NODE_EXE="
if exist "D:\node.js\node.exe" set "NODE_EXE=D:\node.js\node.exe"
if not defined NODE_EXE for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
if not defined NODE_EXE (
  echo [错误] 未找到 Node.js，请确认 D:\node.js 存在或将 Node 加入 PATH。
  pause
  exit /b 1
)

rem ---- 服务未运行则最小化后台拉起 ----
netstat -ano | findstr ":8792" | findstr "LISTENING" >nul
if %errorlevel%==0 goto :open
echo 首次启动，正在后台拉起服务...
start /min "" "%NODE_EXE%" "%~dp0server.mjs"
set /a n=0
:wait
%SystemRoot%\System32\timeout.exe /t 1 /nobreak >nul
set /a n+=1
netstat -ano | findstr ":8792" | findstr "LISTENING" >nul
if not %errorlevel%==0 if %n% lss 30 goto :wait
if %n% geq 30 (
  echo [错误] 服务 30 秒内未就绪，请双击「启动.cmd」查看详细错误。
  pause
  exit /b 1
)

:open
rem ---- 用 Edge / Chrome 无边框窗口打开控制面板 ----
set "APP_URL=http://127.0.0.1:8792/panel"
where msedge >nul 2>nul
if %errorlevel%==0 (
  start "" msedge --app=%APP_URL% --window-size=1200,880
) else (
  where chrome >nul 2>nul
  if %errorlevel%==0 (
    start "" chrome --app=%APP_URL% --window-size=1200,880
  ) else (
    start "" %APP_URL%
  )
)
exit
