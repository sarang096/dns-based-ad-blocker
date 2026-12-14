/**
 * The Windows settings the demo changes, and how they are put back.
 *
 *   detectNetwork()     read-only: Wi-Fi/Ethernet address, router, current DNS setting
 *   applyDemo(state)    needs admin: this laptop's DNS -> 127.0.0.1 / ::1, firewall rule
 *                       for port 53 (devices on the same network only), clear DNS cache
 *   restore(state)      needs admin: DNS setting back to what it was, rule removed
 *
 * Changes that need admin run in a separate PowerShell started with "Run as
 * administrator", so Windows shows its permission prompt (UAC). That PowerShell can't
 * print into our terminal, so it writes "ok" or the error message into a small file.
 */
import { execFile, spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import net from 'node:net';

export const FIREWALL_GROUP = 'DNS blocker demo';

/** PowerShell -EncodedCommand takes the script as UTF-16 base64: no quoting problems. */
const encode = (script) => Buffer.from(script, 'utf16le').toString('base64');
/** A value inside a single-quoted PowerShell string. */
const psq = (value) => `'${String(value).replaceAll("'", "''")}'`;

export function powershell(script, { timeoutMs = 30_000, detached = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encode(script)],
      // detached: a second Ctrl+C in the terminal must not kill a restore half-way.
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 << 20, detached },
      (error, stdout, stderr) => {
        if (error) {
          error.exitCode = error.code;
          error.message = (stderr || error.message).trim();
          reject(error);
        } else resolve(stdout.trim());
      },
    );
  });
}

/** Which network the laptop is on, and its current DNS setting. Needs no admin rights. */
export async function detectNetwork() {
  const json = await powershell(`
$c = Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } | Select-Object -First 1
if (-not $c) { '{}'; exit }
$i = $c.InterfaceIndex
$guid = (Get-NetAdapter -InterfaceIndex $i).InterfaceGuid
$v4 = (Get-ItemProperty "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\$guid" -Name NameServer -ErrorAction SilentlyContinue).NameServer
$v6 = (Get-ItemProperty "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip6\\Parameters\\Interfaces\\$guid" -Name NameServer -ErrorAction SilentlyContinue).NameServer
$blockRules = @(Get-NetFirewallRule -Direction Inbound -Enabled True -Action Block -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*node*' }).Count
[pscustomobject]@{
  alias = $c.InterfaceAlias
  index = $i
  guid = [string]$guid
  ipv4 = @($c.IPv4Address | ForEach-Object { $_.IPAddress })
  ipv6 = @(Get-NetIPAddress -InterfaceIndex $i -AddressFamily IPv6 -ErrorAction SilentlyContinue | ForEach-Object { $_.IPAddress })
  gateway = [string]$c.IPv4DefaultGateway.NextHop
  category = [string](Get-NetConnectionProfile -InterfaceIndex $i -ErrorAction SilentlyContinue | Select-Object -First 1).NetworkCategory
  staticDnsV4 = [string]$v4
  staticDnsV6 = [string]$v6
  dnsNow = @(Get-DnsClientServerAddress -InterfaceIndex $i | ForEach-Object { $_.ServerAddresses })
  nodeBlockRules = $blockRules
} | ConvertTo-Json -Compress
`);
  const info = JSON.parse(json || '{}');
  if (!info.index) return null;
  const list = (text) => String(text ?? '').split(/[\s,]+/).filter((a) => net.isIP(a));
  return {
    alias: info.alias,
    index: Number(info.index),
    guid: info.guid,
    ipv4: [].concat(info.ipv4 ?? []).filter((a) => net.isIPv4(a)),
    ipv6: [].concat(info.ipv6 ?? []).map((a) => a.replace(/%.*$/, '')).filter((a) => net.isIPv6(a)),
    gateway: net.isIPv4(info.gateway) ? info.gateway : null,
    category: info.category || 'Unknown',
    // Empty = "Automatic" (from the router); otherwise addresses typed in by hand.
    staticDns: { v4: list(info.staticDnsV4), v6: list(info.staticDnsV6) },
    dnsNow: [].concat(info.dnsNow ?? []),
    nodeBlockRules: Number(info.nodeBlockRules ?? 0),
  };
}

function checkState(state) {
  if (!Number.isInteger(state.index)) throw new Error('bad interface index in the saved state');
  if (state.guid && !/^\{[0-9a-f-]{36}\}$/i.test(state.guid)) throw new Error('bad interface id in the saved state');
  for (const a of [...state.staticDns.v4, ...state.staticDns.v6]) if (!net.isIP(a)) throw new Error(`bad DNS address ${a}`);
  if (!['Private', 'Public', 'DomainAuthenticated'].includes(state.category)) state.category = 'Private';
}

/** The interface by its id (stable), falling back to its number. */
function interfaceLine(state) {
  return `$i = (Get-NetAdapter -IncludeHidden -ErrorAction SilentlyContinue | Where-Object { [string]$_.InterfaceGuid -eq ${psq(state.guid ?? '')} } | Select-Object -First 1).ifIndex
if (-not $i) { $i = ${state.index} }`;
}

export async function applyDemo(state, resultFile) {
  checkState(state);
  const profile = state.category === 'DomainAuthenticated' ? 'Domain' : state.category;
  await runElevated(
    `${interfaceLine(state)}
Set-DnsClientServerAddress -InterfaceIndex $i -ServerAddresses @('127.0.0.1', '::1')
Get-NetFirewallRule -Group ${psq(FIREWALL_GROUP)} -ErrorAction SilentlyContinue | Remove-NetFirewallRule
foreach ($p in 'UDP', 'TCP') {
  New-NetFirewallRule -DisplayName "${FIREWALL_GROUP} ($p 53)" -Group ${psq(FIREWALL_GROUP)} -Direction Inbound -Action Allow -Protocol $p -LocalPort 53 -RemoteAddress LocalSubnet -Profile ${profile} | Out-Null
}
Clear-DnsClientCache`,
    resultFile,
  );
}

export async function restore(state, resultFile) {
  checkState(state);
  const manual = [...state.staticDns.v4, ...state.staticDns.v6];
  await runElevated(
    `${interfaceLine(state)}
Set-DnsClientServerAddress -InterfaceIndex $i -ResetServerAddresses
${manual.length ? `Set-DnsClientServerAddress -InterfaceIndex $i -ServerAddresses @(${manual.map(psq).join(', ')})` : ''}
Get-NetFirewallRule -Group ${psq(FIREWALL_GROUP)} -ErrorAction SilentlyContinue | Remove-NetFirewallRule
Clear-DnsClientCache`,
    resultFile,
  );
}

export class CancelledError extends Error {}

async function runElevated(script, resultFile) {
  rmSync(resultFile, { force: true });
  const inner = `$ErrorActionPreference = 'Stop'
try {
${script}
  Set-Content -LiteralPath ${psq(resultFile)} -Value 'ok' -Encoding UTF8
} catch {
  Set-Content -LiteralPath ${psq(resultFile)} -Value $_.Exception.Message -Encoding UTF8
  exit 1
}`;
  const outer = `try {
  $p = Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', '${encode(inner)}'
  exit $p.ExitCode
} catch { exit 1223 }`;
  try {
    await powershell(outer, { timeoutMs: 5 * 60_000, detached: true });
  } catch (error) {
    if (error.exitCode === 1223) throw new CancelledError('Windows permission was not given');
    // otherwise the result file says what went wrong
  }
  let result;
  try {
    result = readFileSync(resultFile, 'utf8').replace(/^﻿/, '').trim();
  } catch {
    result = 'the admin PowerShell did not report back';
  }
  rmSync(resultFile, { force: true });
  if (result !== 'ok') throw new Error(result);
}

/**
 * Stops Windows from going to sleep while the demo runs (phones lose the blocker when
 * the laptop sleeps). A small PowerShell holds the "system required" flag and exits
 * by itself when this process is gone.
 */
export function keepAwake() {
  const script = `
$t = Add-Type -Name Power -Namespace DnsBlocker -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
[void]$t::SetThreadExecutionState([uint32]2147483649)
while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 5 }`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encode(script)], { windowsHide: true, stdio: 'ignore' });
  child.on('error', () => {});
  return child;
}

export function openBrowser(url) {
  const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true, detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}
