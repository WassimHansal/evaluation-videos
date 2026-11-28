# =====================================================================
# prepare_et_generer_sql.ps1
# Script PowerShell adapté à votre dossier "tri des vidéos_"
#
# Ce qu'il fait :
#   1) Remuxe sans perte (instantané, sans ré-encodage) les fichiers .mov
#      en .mp4 (+faststart) pour une compatibilité 100 % navigateur
#      (Chrome, Firefox, Safari, iOS, Android).
#   2) Génère le fichier "supabase_insert_videos.sql" exact à partir
#      des fichiers réellement présents dans le dossier (gère les trous
#      de numérotation automatiquement).
#
# Utilisation (dans PowerShell, placé dans votre dossier de vidéos) :
#   .\prepare_et_generer_sql.ps1 -BaseUrl "https://NOM-DU-BUCKET.s3.fr-par.scw.cloud/videos"
#   .\prepare_et_generer_sql.ps1 -BaseUrl "https://NOM-DU-BUCKET.s3.fr-par.scw.cloud/videos" -RemuxMov
# =====================================================================

param(
  [Parameter(Mandatory = $true)]
  [string]$BaseUrl,

  [switch]$RemuxMov,

  [string]$OutputSql = "supabase_insert_videos.sql"
)

$BaseUrl = $BaseUrl.TrimEnd("/")

if ($RemuxMov) {
  if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
    Write-Error "FFmpeg introuvable. Installez-le d'abord : winget install Gyan.FFmpeg"
    exit 1
  }
  $movs = Get-ChildItem -File -Filter "*.mov" | Sort-Object Name
  Write-Host "Remux sans perte de $($movs.Count) fichier(s) .mov vers .mp4..."
  foreach ($f in $movs) {
    $cible = [System.IO.Path]::ChangeExtension($f.FullName, ".mp4")
    if (-not (Test-Path $cible)) {
      ffmpeg -loglevel error -i $f.FullName -c copy -movflags +faststart $cible
      if ($LASTEXITCODE -eq 0) {
        Write-Host "  OK : $($f.Name) -> $([System.IO.Path]::GetFileName($cible))"
      } else {
        Write-Warning "  Échec remux direct pour $($f.Name), ré-encodage H.264/AAC conseillé."
      }
    }
  }
}

$videos = Get-ChildItem -File | Where-Object { $_.Extension -match '^\.(mp4|mov|webm)$' } | Sort-Object Name

if ($videos.Count -eq 0) {
  Write-Error "Aucune vidéo (.mp4, .mov, .webm) trouvée dans le dossier courant."
  exit 1
}

$lignes = New-Object System.Collections.Generic.List[string]
$lignes.Add("-- Généré automatiquement pour $($videos.Count) vidéos")
$lignes.Add("insert into public.videos (url, titre) values")

for ($i = 0; $i -lt $videos.Count; $i++) {
  $nom = $videos[$i].Name
  $url = "$BaseUrl/$nom".Replace("'", "''")
  $titre = $nom.Replace("'", "''")
  $sep = if ($i -lt $videos.Count - 1) { "," } else { "" }
  $lignes.Add("  ('$url', '$titre')$sep")
}

$lignes.Add("on conflict (url) do nothing;")

[System.IO.File]::WriteAllLines((Join-Path (Get-Location) $OutputSql), $lignes, [System.Text.UTF8Encoding]::new($false))
Write-Host "Terminé : $OutputSql généré avec $($videos.Count) vidéos."
