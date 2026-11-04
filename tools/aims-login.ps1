# Gets an AIMS API token (POST /api/v2/token) and stores it in .aims.json for tools/aims.js.
# Run it yourself; it asks for your password in the terminal and never prints the token.
$root = Split-Path $PSScriptRoot -Parent
$cfgPath = Join-Path $root '.aims.json'
$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json

$user = Read-Host 'AIMS username (email)'
$secure = Read-Host 'AIMS password' -AsSecureString
$pass = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))

$body = @{ username = $user; password = $pass } | ConvertTo-Json
try {
  $r = Invoke-RestMethod -Method Post -Uri "$($cfg.base.TrimEnd('/'))/api/v2/token" -ContentType 'application/json' -Body $body
} catch {
  Write-Host "Login failed: $($_.Exception.Message)"; exit 1
} finally { $pass = $null; $body = $null }

$token = $r.responseMessage.access_token
if (-not $token) { $token = $r.access_token }
if (-not $token) { Write-Host 'No access_token in the response:'; $r | ConvertTo-Json -Depth 3 | Write-Host; exit 1 }

$cfg.token = $token
# Write UTF-8 without a BOM (Set-Content -Encoding utf8 adds one in Windows PowerShell 5.1).
[IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
Write-Host 'Token saved to .aims.json (valid about an hour).'
