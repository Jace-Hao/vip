' 重启AI助手：以「最小化」方式延迟拉起新的 server.mjs 实例。
' 由控制面板 /api/service/restart 调用（wscript 启动，自身无窗口）。
' 延迟 3 秒等待旧实例释放 8792 端口，避免端口占用导致启动失败。
Option Explicit
Dim sh, fso, nodeExe, scriptPath
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

If WScript.Arguments.Count < 2 Then WScript.Quit 1
nodeExe = WScript.Arguments(0)      ' 传入当前服务的 node.exe 绝对路径（process.execPath）
scriptPath = WScript.Arguments(1)   ' 传入 server.mjs 绝对路径

If Not fso.FileExists(nodeExe) Then
  nodeExe = "node.exe"              ' 兜底：交给 PATH 解析
End If

sh.CurrentDirectory = fso.GetParentFolderName(scriptPath) ' 脚本所在目录 = 微信AI助手\

WScript.Sleep 3000                  ' 等旧实例退出并释放端口
sh.Run """" & nodeExe & """ """ & scriptPath & """", 2, False   ' 2 = 最小化窗口
