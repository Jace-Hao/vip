@echo off
setlocal
cd /d "%~dp0"
title 固定域名配置（一次性）

set "CF=%~dp0..\app\cloudflared.exe"
if not exist "%CF%" set "CF=%~dp0app\cloudflared.exe"
if not exist "%CF%" (
  echo [错误] 未找到 cloudflared.exe（项目 app 目录下）。
  pause
  exit /b 1
)

echo ============================================================
echo   把 ai.xqyjzxy.xyz 永久映射到本服务（一次性配置）
echo.
echo   前提（缺一不可）：
echo     1. 已注册域名 xqyjzxy.xyz
echo     2. 域名已托管到 Cloudflare（在域名注册商处把 NS
echo        改为 Cloudflare 分配的两个 nameserver）
echo     3. 已注册 Cloudflare 账号并添加该站点
echo ============================================================
echo.
pause

echo [1/3] 打开浏览器授权 Cloudflare（请用托管了 xqyjzxy.xyz 的账号登录）...
"%CF%" tunnel login
if errorlevel 1 (
  echo [错误] 授权失败或已取消。
  pause
  exit /b 1
)

echo.
echo [2/3] 创建命名隧道 xqy-ai ...
"%CF%" tunnel create xqy-ai
if errorlevel 1 (
  echo [提示] 创建返回非零（可能隧道已存在），继续下一步...
)

echo.
echo [3/3] 绑定 DNS：ai.xqyjzxy.xyz -^> 本隧道 ...
"%CF%" tunnel route dns xqy-ai ai.xqyjzxy.xyz
if errorlevel 1 (
  echo [错误] DNS 绑定失败。请确认：
  echo   - xqyjzxy.xyz 已在 Cloudflare 托管且状态 Active
  echo   - ai.xqyjzxy.xyz 未被其他 DNS 记录占用
  pause
  exit /b 1
)

rem ---- 写入运行配置 ----
set "CFG=%USERPROFILE%\.cloudflared\config.yml"
if not exist "%USERPROFILE%\.cloudflared" mkdir "%USERPROFILE%\.cloudflared"
> "%CFG%" echo tunnel: xqy-ai
>> "%CFG%" echo ingress:
>> "%CFG%" echo   - hostname: ai.xqyjzxy.xyz
>> "%CFG%" echo     service: http://127.0.0.1:8792
>> "%CFG%" echo   - service: http_status:404

echo.
echo ============================================================
echo   配置完成！
echo   - 已生成 %CFG%
echo   - 以后启动固定隧道请双击「启动固定隧道.cmd」（不要再用「开启公网访问.cmd」）
echo   - 然后回微信后台把服务器 URL 改成： https://ai.xqyjzxy.xyz/wechat
echo   - Token / EncodingAESKey 不用动，重新「提交」即可
echo ============================================================
pause
