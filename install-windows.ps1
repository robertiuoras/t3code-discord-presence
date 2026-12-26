# Installs T3 Code Discord presence for the current Windows user:
#   1. a sign-in task "T3DiscordPresence" that runs the sidecar hidden, starts it now,
#      and starts it again if something kills it
#   2. a Start menu shortcut "T3 Discord settings" that opens the settings window
# Safe to run again (it replaces both). Undo with uninstall-windows.ps1.
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File install-windows.ps1
$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot
$script = Join-Path $dir 't3-discord-presence.mjs'
$vbs = Join-Path $dir 'run-hidden.vbs'
$keep = Join-Path $dir 'keep-running.vbs'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Node.js 22.5 or newer is needed: https://nodejs.org' }
$ver = [version]((& $node -v).TrimStart('v'))
if ($ver -lt [version]'22.5.0') { throw "Node.js 22.5 or newer is needed (found $ver): https://nodejs.org" }

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B `"$keep`" `"$node`" `"$script`"" -WorkingDirectory $dir
# the account's own name: $env:USERDOMAIN is wrong in a remote (ssh) session
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$logon = New-ScheduledTaskTrigger -AtLogOn -User $me
$logon.Delay = 'PT30S'
# unlocking the PC also starts it if it is not running (IgnoreNew: no second copy)
$unlock = New-CimInstance -CimClass (Get-CimClass -Namespace Root/Microsoft/Windows/TaskScheduler -ClassName MSFT_TaskSessionStateChangeTrigger) -ClientOnly -Property @{ StateChange = [uint32]8; UserId = $me; Enabled = $true }
$set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Priority 7
Register-ScheduledTask -TaskName 'T3DiscordPresence' -Action $action -Trigger $logon, $unlock -Settings $set -Force | Out-Null

# a running copy from an older install would keep the old code: stop it, then start fresh
Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" | Where-Object { $_.CommandLine -like '*keep-running.vbs*t3-discord-presence.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*t3-discord-presence.mjs*' -and $_.CommandLine -notlike '*--settings*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-ScheduledTask -TaskName 'T3DiscordPresence'

$lnkPath = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\T3 Discord settings.lnk'
$lnk = (New-Object -ComObject WScript.Shell).CreateShortcut($lnkPath)
$lnk.TargetPath = 'wscript.exe'
$lnk.Arguments = "//B `"$vbs`" `"$node`" `"$script`" --settings"
$lnk.WorkingDirectory = $dir
$lnk.IconLocation = Join-Path $dir 'settings\t3-icon.ico'
$lnk.Description = 'Change what T3 Code shows on your Discord profile'
$lnk.Save()

Write-Output 'Installed. The card appears on Discord within a few seconds while T3 Code runs a chat.'
Write-Output 'Change it: Start menu > "T3 Discord settings", or edit %USERPROFILE%\.t3\discord-presence.json'
