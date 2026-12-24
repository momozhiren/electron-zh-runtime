' Launch start-app.ps1 with no console window at all.
'
' Shortcuts point at wscript.exe with this file as the first argument:
'   wscript.exe "...\runtime\start-app.vbs" -Preset capy
' powershell.exe is a console program, so its own -WindowStyle Hidden still
' flashes a window while it starts; wscript.exe is a GUI program and never does.
Option Explicit
Dim shell, dir, cmd, i, a

Set shell = CreateObject("WScript.Shell")
dir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))

cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "start-app.ps1"""
For i = 0 To WScript.Arguments.Count - 1
  a = WScript.Arguments(i)
  If InStr(a, " ") > 0 Then
    cmd = cmd & " """ & a & """"
  Else
    cmd = cmd & " " & a
  End If
Next

shell.Run cmd, 0, False
