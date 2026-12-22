# ─── L4 (memory/TEST-LIST.md): the CLI pipe refuses a second OS user (Windows) ───
# Run while the app is up. Pipe names are visible to every user of the computer (the random part of the name is no
# secret: \\.\pipe\ can be listed), so what protects the CLI is the pipe's access list. Creates a throwaway local user
# and, as that user, finds every sentinel-node-manager-solana pipe, connects and sends a read command: no answer may
# come back. Positive control: the same probe as this user must get an answer. Exit 1 on any failure.
$ErrorActionPreference = 'Stop'
$fail = 0
$dir = 'C:\Users\Public\snm-l4'
New-Item -ItemType Directory -Force $dir | Out-Null
$probe = Join-Path $dir 'probe.js'
@'
const fs = require('fs');
const net = require('net');
const out = process.argv[2];
const pipes = fs.readdirSync('\\\\.\\pipe\\').filter((n) => n.startsWith('sentinel-node-manager-solana-'));
const results = [];
let left = pipes.length;
const done = () => { fs.writeFileSync(out, JSON.stringify({ pipes: pipes.length, results })); process.exit(0); };
if (!left) done();
for (const name of pipes) {
  const s = net.connect(`\\\\.\\pipe\\${name}`);
  let got = '';
  let over = false;
  const finish = (how) => { if (over) return; over = true; results.push({ how, got: got.slice(0, 120) }); s.destroy(); if (--left === 0) done(); };
  s.on('connect', () => s.write('{"type":"run","id":1,"line":"help"}\n'));
  s.on('data', (d) => { got += d; finish('answered'); });
  s.on('error', (e) => finish(`error ${e.code}`));
  setTimeout(() => finish('no answer in 10 s'), 10000);
}
'@ | Set-Content -Path $probe -Encoding ascii
$node = (Get-Command node).Source

# Positive control first: this user's probe must be answered.
$mine = Join-Path $dir 'mine.json'
& $node $probe $mine
$m = Get-Content $mine -Raw | ConvertFrom-Json
if ($m.pipes -lt 1) { Write-Output 'FAIL no sentinel-node-manager-solana pipe found (is the app running?)'; exit 1 }
if (@($m.results | Where-Object { $_.how -eq 'answered' }).Count -ge 1) { Write-Output "PASS control: this user connects ($($m.pipes) pipe(s))" }
else { Write-Output "FAIL control: this user gets no answer either (probe broken?): $($m.results | ConvertTo-Json -Compress)"; $fail = 1 }

$other = "snml4$(Get-Random -Maximum 99999)"
# 14 characters at most: for a longer one net user asks "Do you want to continue (Y/N)?" and, with no one to answer,
# fails (cli-os 50947090894).
$pw = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 10 | ForEach-Object { [char]$_ }) + 'aA1!'
$secure = ConvertTo-SecureString $pw -AsPlainText -Force
# net user, not New-LocalUser: the LocalAccounts module fails to load in PowerShell 7 on the runner (cli-os 50944435171).
$made = net user $other $pw /add 2>&1
if ($LASTEXITCODE -ne 0) { Write-Output "FAIL could not create the second user: $(($made | Out-String).Trim())"; exit 1 }
try {
  $theirs = Join-Path $dir 'theirs.json'
  $cred = New-Object System.Management.Automation.PSCredential(".\$other", $secure)
  $p = Start-Process -FilePath $node -ArgumentList @("`"$probe`"", "`"$theirs`"") -Credential $cred -WorkingDirectory $dir -WindowStyle Hidden -PassThru -Wait
  if (-not (Test-Path $theirs)) { Write-Output "FAIL the second user's probe wrote nothing (exit $($p.ExitCode))"; $fail = 1 }
  else {
    $t = Get-Content $theirs -Raw | ConvertFrom-Json
    $answered = @($t.results | Where-Object { $_.how -eq 'answered' })
    if ($t.pipes -lt 1) { Write-Output 'FAIL the second user saw no pipe (the probe cannot judge)'; $fail = 1 }
    elseif ($answered.Count) { Write-Output "FAIL a second user got an answer from the CLI pipe: $($answered[0].got)"; $fail = 1 }
    else { Write-Output "PASS a second user sees the pipe but gets no answer: $(($t.results | ForEach-Object { $_.how }) -join ', ')" }
  }
} finally {
  net user $other /delete | Out-Null
  Remove-Item -Recurse -Force $dir -ErrorAction Continue
}
if ($fail -eq 0) { Write-Output 'L4: the CLI pipe refuses a second OS user' } else { Write-Output 'L4: FAILED' }
exit $fail
