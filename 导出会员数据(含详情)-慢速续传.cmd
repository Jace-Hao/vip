@echo off
setlocal
cd /d "%~dp0"
title 洗衣管家 - 会员详情慢速续传

rem ---- 查找 Node.js ----
set "NODE_EXE="
if defined NODE_EXE_OVERRIDE if exist "%NODE_EXE_OVERRIDE%" set "NODE_EXE=%NODE_EXE_OVERRIDE%"
if not defined NODE_EXE for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
if not defined NODE_EXE if exist "D:\node.js\node.exe" set "NODE_EXE=D:\node.js\node.exe"
if not defined NODE_EXE if exist "D:\autoclaw\resources\node\node.exe" set "NODE_EXE=D:\autoclaw\resources\node\node.exe"
if not defined NODE_EXE (
  echo.
  echo [错误] 未找到 Node.js，无法运行本工具。
  goto :end
)

echo.
echo ===== 会员详情「慢速续传」模式 =====
echo 用途：上一次抓取中途被洗衣管家限流后，用本脚本补抓剩下的会员。
echo.
echo 1. 已经抓好的会员会自动跳过，只补抓没抓完的，不会重复。
echo 2. 速度放慢到约 5 秒一位，每 50 位休息 1 分钟，避免再次被限流。
echo 3. 请保持洗衣管家软件打开并处于登录状态，期间不要退出登录。
echo.

"%NODE_EXE%" "%~dp0app\export.mjs" --deep --min-interval=4500 --jitter=1500 --rest-every=50 --rest-sec=60
if errorlevel 1 goto :fail

rem ---- 生成 Excel ----
set "PY_EXE="
if exist "%LOCALAPPDATA%\Python\bin\python.exe" set "PY_EXE=%LOCALAPPDATA%\Python\bin\python.exe"
if not defined PY_EXE for /f "delims=" %%i in ('where py 2^>nul') do if not defined PY_EXE set "PY_EXE=%%i"
if not defined PY_EXE for /f "delims=" %%i in ('where python 2^>nul') do if not defined PY_EXE set "PY_EXE=%%i"
if not defined PY_EXE (
  echo.
  echo [提示] 未找到 Python，未生成 Excel，但 CSV 文件已经准备好了。
  goto :ok
)

"%PY_EXE%" "%~dp0app\make_xlsx.py"
if errorlevel 1 (
  echo.
  echo [提示] Excel 生成失败，CSV 文件已经准备好了。
  goto :ok
)

:ok
rem 刷新会员查询页的数据（有结果才刷新）
if defined PY_EXE if exist "%~dp0查询页面\index.html" "%PY_EXE%" "%~dp0app\build_viewer.py" >nul 2>nul
if not "%LAUNDRY_EXPORT_NOOPEN%"=="1" start "" "%~dp0查询页面"
echo.
echo 全部完成。
goto :end

:fail
echo.
echo 抓取失败，请看上面的提示信息。如果是提示「登录状态已失效」，请重新登录洗衣管家后再运行本脚本。

:end
if not "%LAUNDRY_EXPORT_NOPAUSE%"=="1" pause
endlocal
