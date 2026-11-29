@echo off
cd /d "%~dp0"

REM ===== 微信AI助手 · 打包云部署代码包 =====
REM 作用：把部署所需的代码打成 部署包.zip，供腾讯云控制台上传
REM 生成：微信AI助手\部署包.zip

echo 正在打包部署代码...
echo   包含：server.mjs、admin.html、lib\、package.json、Dockerfile
echo/
powershell -NoProfile -Command "Compress-Archive -Path 'server.mjs','admin.html','package.json','Dockerfile','lib' -DestinationPath '部署包.zip' -Force"
if exist "部署包.zip" (
  echo.
  echo 打包完成：%~dp0部署包.zip
  echo 下一步：腾讯云 云开发控制台 - 云托管 - 新建服务 - 上传此 zip
) else (
  echo.
  echo 打包失败！请检查 PowerShell 是否可用，或手动把
  echo server.mjs、admin.html、lib、package.json、Dockerfile
  echo 五个内容选中，右键 - 发送到 - 压缩文件夹，命名为 部署包.zip
)
pause
