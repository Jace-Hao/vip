@echo off
setlocal
cd /d "%~dp0"
title 固定域名隧道 ai.xqyjzxy.xyz

set "CF=%~dp0..\app\cloudflared.exe"
if not exist "%CF%" set "CF=%~dp0app\cloudflared.exe"
if not exist "%CF%" (
  echo [错误] 未找到 cloudflared.exe（项目 app 目录下）。
  pause
  exit /b 1
)

set "CFG=%USERPROFILE%\.cloudflared\config.yml"
if not exist "%CFG%" (
  echo [错误] 尚未配置固定域名，请先运行一次「配置固定域名.cmd」。
  pause
  exit /b 1
)

echo 正在通过固定域名 ai.xqyjzxy.xyz 暴露本地服务（8792）...
echo 本窗口保持打开；关闭即断开。
echo.
"%CF%" tunnel run xqy-ai
pause
