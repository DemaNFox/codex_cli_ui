# Compatibility entry point. Desktop logging is manual. Retire only our old task.
$ErrorActionPreference = 'Stop'
$name = 'Codex Web UI Project Logger'
$client = Join-Path $env:LOCALAPPDATA 'CodexWebHandoff\handoff.py'
$arguments = '-E -P -B -X utf8 "' + $client + '" sync'
$task = Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq $name
if ($task) {
    if (@($task.Actions).Count -ne 1 -or
        (Split-Path -Leaf $task.Actions.Execute) -ne 'pythonw.exe' -or
        $task.Actions.Arguments -ne $arguments) {
        throw 'Task name in use by a different action'
    }
    if ($task.Settings.Enabled) {
        Disable-ScheduledTask -InputObject $task | Out-Null
    }
}
Write-Output 'Desktop sync is manual. Run codex-handoff sync --thread UUID on request.'
