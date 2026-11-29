@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

REM ===== 微信AI助手 · 一键上传会员数据到腾讯云 =====
REM 用法：本地跑完「导出会员数据(含详情)」后，双击本脚本
REM 作用：把最新的会员/详情/订单 3 个文件直传云端，云端自动加载生效
REM 前提：已按《上云部署指南》完成部署，且云端域名+管理口令已配置

set CFG=data\cloud.conf
set EXPDIR=%~dp0..\导出结果
set FAILED=0

if not exist "%CFG%" goto setup
goto readcfg

:setup
echo ==========================================
echo   首次使用：配置云端连接（仅需一次）
echo ==========================================
echo 打开 腾讯云 - 云开发控制台 - 云托管 - 你的服务，
echo 在「服务配置」里可以看到默认域名，形如：
echo   https://xqy-1234567.sh.run.tcloudbase.com
echo/
set /p CLOUDURL=请粘贴云端域名:
set /p ADMINTOKEN=请粘贴管理口令（部署时环境变量 ADMIN_TOKEN 的值）:
echo/
if "%CLOUDURL%"=="" echo 域名不能为空 & pause & exit /b 1
if "%ADMINTOKEN%"=="" echo 管理口令不能为空 & pause & exit /b 1
if not exist data mkdir data
> "%CFG%" echo cloudUrl=%CLOUDURL%
>> "%CFG%" echo adminToken=%ADMINTOKEN%
echo 已保存到 data\cloud.conf
echo/

:readcfg
set CLOUDURL=
set ADMINTOKEN=
for /f "tokens=1,* delims==" %%a in ('findstr /b /c:"cloudUrl=" "%CFG%"') do set CLOUDURL=%%b
for /f "tokens=1,* delims==" %%a in ('findstr /b /c:"adminToken=" "%CFG%"') do set ADMINTOKEN=%%b
if "%CLOUDURL%"=="" goto setup
if "%ADMINTOKEN%"=="" goto setup

REM -------- 找最新导出文件（按修改时间倒序取第一个） --------
set MEMBERS=
set DETAILS=
set ORDERS=%EXPDIR%\订单数据\.orders_results.jsonl
for /f "delims=" %%f in ('dir /b /o-d /a-d "%EXPDIR%\会员导出_*.json" 2^>nul') do (set MEMBERS=%EXPDIR%\%%f & goto :got1)
:got1
for /f "delims=" %%f in ('dir /b /o-d /a-d "%EXPDIR%\会员详情_*.json" 2^>nul') do (set DETAILS=%EXPDIR%\%%f & goto :got2)
:got2

echo 云端地址：%CLOUDURL%
echo 即将上传：
echo   会员常规：%MEMBERS%
echo   会员详情：%DETAILS%
echo   订单数据：%ORDERS%
echo/
echo 上传中，订单数据较大（约 200MB），请耐心等待进度条走完...
echo/

call :up "%MEMBERS%" members
call :up "%DETAILS%" details
call :up "%ORDERS%" orders

echo/
if "%FAILED%"=="0" (
  echo ==========================================
  echo   全部上传成功，云端数据已自动生效
  echo   可在管理页核对：%CLOUDURL%/admin
  echo ==========================================
) else (
  echo ==========================================
  echo   有文件上传失败，请检查：
  echo   1. 域名/口令是否正确（重配：删除 data\cloud.conf 后重跑）
  echo   2. 网络是否正常
  echo   3. 云端服务是否正常运行
  echo ==========================================
)
pause
exit /b 0

REM -------- 上传子过程：%1=文件路径 %2=参数名 --------
:up
set FP=%~1
set PRM=%~2
if "%FP%"=="" echo   [跳过] %PRM%：本地没有对应文件 & goto :eof
if not exist "%FP%" echo   [跳过] %PRM%：文件不存在 %FP% & goto :eof
echo   [上传] %~nx1 ...
where curl.exe >nul 2>nul
if errorlevel 1 goto :upps
curl.exe -T "%FP%" -H "X-Admin-Token: %ADMINTOKEN%" -S -o "%TEMP%\xqy_body.txt" -w "%%{http_code}" "%CLOUDURL%/api/cloud/upload?file=%PRM%" > "%TEMP%\xqy_code.txt"
for /f %%c in ('type "%TEMP%\xqy_code.txt"') do set CODE=%%c
goto :updone
:upps
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Method Put -InFile '%FP%' -Uri '%CLOUDURL%/api/cloud/upload?file=%PRM%' -Headers @{'X-Admin-Token'='%ADMINTOKEN%'}; Write-Output $r.StatusCode } catch { Write-Output ('ERR:' + $_.Exception.Message) }" > "%TEMP%\xqy_code.txt"
for /f %%c in ('type "%TEMP%\xqy_code.txt"') do set CODE=%%c
:updone
if "%CODE%"=="200" (echo   [成功] %~nx1) else (echo   [失败] HTTP %CODE% & type "%TEMP%\xqy_body.txt" 2>nul & set FAILED=1)
goto :eof
