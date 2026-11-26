<#
  All'accensione del PC toglie lo stato degli schermi che Sunshine si è salvato da uno stream non chiuso
  (config\display_device.state) e riavvia Sunshine.

  Perché (log del 2026-11-26 18:43): se il PC si spegne o si riavvia durante uno stream iniziato con la TV
  accesa, Sunshine all'avvio prova a rimettere «solo la LG». Con la LG spenta in standby (risulta collegata
  ma non si accende) il cambio fallisce (ERROR_GEN_FAILURE), Windows resta senza schermi attivi per Sunshine
  (ERROR_NOT_SUPPORTED), l'encoder non si trova e Moonlight dà 503. Lo stato resta lì e ci riprova a ogni
  avvio. Dopo un'accensione non c'è nessuno stream da ripristinare: gli schermi li sistemano il countdown e
  l'agent (TV accesa → solo la TV).

  Lo lancia l'attività «RemoteAppController-SunshineStato» all'avvio, come SYSTEM
  (installa-sunshine-stato.ps1, da amministratore).
  -DryRun  dice solo cosa farebbe
#>
param([switch]$DryRun, [string]$State = 'C:\Program Files\Sunshine\config\display_device.state')

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$logFile = Join-Path $here 'boot.log'
function Write-Log([string]$msg) {
  Write-Output $msg
  if ($DryRun) { return }
  $line = '{0} [sunshine] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  try { Add-Content -Path $logFile -Value $line -Encoding UTF8 } catch {}
}

if (-not (Test-Path $State)) { Write-Output 'Nessuno stato da togliere'; exit 0 }
Write-Log 'Sunshine ha uno stato degli schermi da uno stream non chiuso: lo tolgo e riavvio Sunshine'
if ($DryRun) { exit 0 }

try {
  Stop-Service SunshineService -Force -ErrorAction Stop
  # Una copia per vedere cosa c'era, sovrascritta ogni volta
  Move-Item $State "$State.vecchio" -Force
  Start-Service SunshineService
  Write-Log 'Fatto'
} catch {
  Write-Log "Non riuscito: $($_.Exception.Message)"
  Start-Service SunshineService -ErrorAction SilentlyContinue
  exit 1
}
