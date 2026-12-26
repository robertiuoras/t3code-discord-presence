# Removes what install-windows.ps1 added and clears the Discord card. Your settings file stays.
Unregister-ScheduledTask -TaskName 'T3DiscordPresence' -Confirm:$false -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" | Where-Object { $_.CommandLine -like '*keep-running.vbs*t3-discord-presence.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*t3-discord-presence.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Remove-Item (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\T3 Discord settings.lnk') -ErrorAction SilentlyContinue
Write-Output 'Removed. Settings kept in %USERPROFILE%\.t3\discord-presence.json (delete it to reset).'
