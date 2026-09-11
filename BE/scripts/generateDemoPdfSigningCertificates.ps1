[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateLength(16, 256)]
  [string]$Passphrase,
  [string]$OutputDirectory = (Join-Path $PSScriptRoot '..\.runtime\demo-signing')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

<#
Tìm executable OpenSSL để chỉ sinh chứng thư tự ký trên máy local.
Returns: Đường dẫn tuyệt đối của OpenSSL.
#>
function Get-OpenSslPath {
  $command = Get-Command openssl -ErrorAction SilentlyContinue
  if (-not $command) {
    throw 'Không tìm thấy OpenSSL. Cài OpenSSL rồi chạy lại script này.'
  }
  return $command.Source
}

<#
Sinh private key và PKCS#12 demo không có tên/logo CA công cộng.
OpenSsl: Đường dẫn OpenSSL đã kiểm tra.
Subject: Subject X.509 dành riêng cho vai trò ký.
BaseName: Tên file không chứa dữ liệu người dùng.
#>
function New-DemoCertificate {
  param(
    [Parameter(Mandatory = $true)][string]$OpenSsl,
    [Parameter(Mandatory = $true)][string]$Subject,
    [Parameter(Mandatory = $true)][string]$BaseName
  )

  $keyPath = Join-Path $OutputDirectory "$BaseName.key"
  $certificatePath = Join-Path $OutputDirectory "$BaseName.crt"
  $p12Path = Join-Path $OutputDirectory "$BaseName.p12"
  & $OpenSsl req -x509 -newkey rsa:2048 -nodes -days 365 -keyout $keyPath -out $certificatePath -subj $Subject
  if ($LASTEXITCODE -ne 0) { throw "Không thể sinh key demo cho $BaseName." }
  & $OpenSsl pkcs12 -export -out $p12Path -inkey $keyPath -in $certificatePath -passout 'env:DEMO_SIGNING_P12_PASSPHRASE'
  if ($LASTEXITCODE -ne 0) { throw "Không thể đóng gói PKCS#12 demo cho $BaseName." }
  Remove-Item -LiteralPath $keyPath, $certificatePath -Force
  return (Resolve-Path -LiteralPath $p12Path).Path
}

$openSsl = Get-OpenSslPath
$previousPassphrase = $env:DEMO_SIGNING_P12_PASSPHRASE
$env:DEMO_SIGNING_P12_PASSPHRASE = $Passphrase
try {
  New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
  $daoP12 = New-DemoCertificate -OpenSsl $openSsl -Subject '/CN=DEMO - Don vi phat hanh/O=MOI TRUONG THU NGHIEM - KHONG CO GIA TRI PHAP LY/C=VN' -BaseName 'demo-dao'
  $organizationP12 = New-DemoCertificate -OpenSsl $openSsl -Subject '/CN=DEMO - Don vi thuc hien du an/O=MOI TRUONG THU NGHIEM - KHONG CO GIA TRI PHAP LY/C=VN' -BaseName 'demo-organization'
} finally {
  if ($null -eq $previousPassphrase) { Remove-Item Env:DEMO_SIGNING_P12_PASSPHRASE -ErrorAction SilentlyContinue }
  else { $env:DEMO_SIGNING_P12_PASSPHRASE = $previousPassphrase }
}

Write-Host ''
Write-Host 'Dán các dòng sau vào BE/.env cục bộ (không dán vào .env.example và không commit):'
Write-Host 'PDF_SIGNING_ENABLED=true'
Write-Host 'PDF_SIGNING_MODE=DEMO'
Write-Host 'PDF_SIGNING_START_AT=2026-01-01T00:00:00.000Z'
Write-Host 'PDF_SIGNING_SIDECAR_URL=http://pdf-signing-sidecar:8080'
Write-Host "DEMO_SIGNING_P12_PATH_DAO=$daoP12"
Write-Host "DEMO_SIGNING_P12_PATH_ORG=$organizationP12"
Write-Host 'DEMO_SIGNING_P12_PASSPHRASE=<giá trị Passphrase bạn vừa chọn>'
Write-Host ''
Write-Host 'Chứng thư này chỉ dành cho DEMO; PDF sinh ra bắt buộc mang banner không có giá trị pháp lý.'
