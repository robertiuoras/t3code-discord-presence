' Runs a command with no console window and starts it again if it is killed or crashes.
' It waits on the process itself, so nothing is polled. Exit code 0 means "meant to stop".
' Usage: wscript.exe //B keep-running.vbs <exe> [args...]
Set sh = CreateObject("WScript.Shell")
cmd = ""
For Each a In WScript.Arguments
  cmd = cmd & """" & a & """ "
Next
fails = 0
Do
  started = Now
  code = 1
  On Error Resume Next
  code = sh.Run(Trim(cmd), 0, True)
  On Error Goto 0
  If code = 0 Then Exit Do
  If DateDiff("s", started, Now) > 600 Then fails = 0
  fails = fails + 1
  pause = 300
  If fails < 7 Then pause = 5 * 2 ^ (fails - 1)
  WScript.Sleep pause * 1000
Loop
