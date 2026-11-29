@echo off
setlocal
cd /d "%~dp0"
if not exist "data\.server.pid" (
  echo 服务未在运行（无 PID 记录）。
  pause
  exit /b 0
)
set /p PID=<"data\.server.pid"
taskkill /PID %PID% /T /F >nul 2>&1
if %errorlevel%==0 (
  del "data\.server.pid" >nul 2>&1
  echo 已停止微信AI助手服务（PID %PID%）。
) else (
  del "data\.server.pid" >nul 2>&1
  echo 进程 %PID% 已不存在（服务可能已退出），残留记录已清理。
)
pause
