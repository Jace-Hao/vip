@echo off
setlocal
cd /d "%~dp0"

set "CF=%~dp0..\app\cloudflared.exe"
if not exist "%CF%" set "CF=%~dp0app\cloudflared.exe"
if not exist "%CF%" (
  echo [错误] 未找到 cloudflared.exe（项目 app 目录下）。
  pause
  exit /b 1
)

echo 正在通过免费隧道暴露本地服务（端口 8792）...
echo 启动后把显示的 https://xxxx.trycloudflare.com 域名 + /wechat 填到服务号后台「服务器配置」。
echo 关闭本窗口即断开隧道。
echo.
"%CF%" tunnel --url http://127.0.0.1:8792 --no-autoupdate
pause
