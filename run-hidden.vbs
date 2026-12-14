' Starts a command with no console window. Usage: wscript.exe //B run-hidden.vbs <exe> [args...]
Set sh = CreateObject("WScript.Shell")
cmd = ""
For Each a In WScript.Arguments
  cmd = cmd & """" & a & """ "
Next
sh.Run Trim(cmd), 0, False
