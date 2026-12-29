# Launcher da Casa dos Canais + Painel-esteira ao vivo (Staging)
# A chave (PIPELINE_READ_TOKEN) é pedida a cada abertura e vive somente nesta sessão.
# Nenhum token é gravado em disco, atalho ou variável permanente.

$ErrorActionPreference = 'Stop'
$RepoDir = 'C:\Users\lucasp\Projetos\muse-avatar-floating'
$SnapshotUrl = 'https://gzihhrnebuzvsbicqnyf.supabase.co/functions/v1/pipeline-writer/pipeline/snapshot'

Set-Location -LiteralPath $RepoDir

Write-Host '=== Casa dos Canais + Painel-esteira (Ao vivo · Staging) ===' -ForegroundColor Cyan
$sec = Read-Host 'Cole a Chave da Casa (PIPELINE_READ_TOKEN)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try {
  $token = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}

if ([string]::IsNullOrWhiteSpace($token)) {
  Write-Host 'Nenhuma chave informada. Encerrando.' -ForegroundColor Yellow
  Start-Sleep -Seconds 2
  exit 1
}

try {
  $env:MUSE_PIPELINE_LIVE         = '1'
  $env:MUSE_CASA_LIVE             = '1'
  $env:MUSE_PIPELINE_SNAPSHOT_URL = $SnapshotUrl
  $env:MUSE_PIPELINE_READ_TOKEN   = $token.Trim()
  $token = $null

  Write-Host 'Abrindo Painel-esteira e Casa dos Canais...' -ForegroundColor Green
  & npx electron . --pipeline-live --casa-live
} finally {
  Remove-Item Env:MUSE_PIPELINE_LIVE, Env:MUSE_CASA_LIVE, Env:MUSE_PIPELINE_SNAPSHOT_URL, Env:MUSE_PIPELINE_READ_TOKEN -ErrorAction SilentlyContinue
}
