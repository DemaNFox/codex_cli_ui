# Run as the Desktop user with Python 3.10+, keyring and the existing bridge origin.
$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'CodexWebHandoff'
$client=Join-Path $root 'handoff.py'
$python=(Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
$pythonw=Join-Path (Split-Path $python) 'pythonw.exe'
$name='Codex Web UI Project Logger'
if(!(Test-Path -LiteralPath "$root\handoff.origin") -or !(Test-Path -LiteralPath $pythonw)){throw 'Install the Windows bridge first'}
$source=Join-Path $PSScriptRoot 'handoff.py'
if((Get-FileHash $source).Hash -ne (Get-FileHash $client).Hash){throw 'Verify and update the bridge client before enabling the task'}
$existing=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
$arguments='-E -P -B -X utf8 "'+$client+'" sync'
if($existing){
    if($existing.Actions.Execute -ne $pythonw -or $existing.Actions.Arguments -ne $arguments){throw 'Task name in use'}
    Start-ScheduledTask -TaskName $name
    return
}
$principal=New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$trigger=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 2)
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$action=New-ScheduledTaskAction -Execute $pythonw -Argument $arguments -WorkingDirectory $root
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
Start-ScheduledTask -TaskName $name
