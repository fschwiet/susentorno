import { quoteForPowerShell } from '../guestSetup/quoteForPowerShell';
import type { PowerShellExec } from '../guestSetup/powerShellExec';
import { HostNetworkError, MUTATION_TRY_CATCH_SUFFIX, runMutation } from './hostNetworkError';
import { buildRemoveRulesByNameCommand, parseSweepResult } from './hostNetworkFirewallOps';

/** The ADB service's SSH listener, on the Internal-switch host address only. */
export const ADB_SSH_PORT = 15022;

export interface AdbFirewallRule {
  ruleName: string;
  adapterAlias: string;
  hostIp: string;
  nodePath: string;
}

/**
 * Leaves exactly one correctly scoped rule, whatever was there before. Owned by
 * android-setup rather than create-host-network, so a host network that never
 * uses ADB never opens the port.
 */
export async function replaceAdbFirewallRule(
  exec: PowerShellExec,
  rule: AdbFirewallRule,
): Promise<void> {
  await removeAdbFirewallRule(exec, rule.ruleName);
  await runMutation(
    exec,
    `try { New-NetFirewallRule -DisplayName ${quoteForPowerShell(rule.ruleName)} -Direction Inbound -Protocol TCP ` +
      `-LocalPort ${ADB_SSH_PORT} -Program ${quoteForPowerShell(rule.nodePath)} ` +
      `-InterfaceAlias ${quoteForPowerShell(rule.adapterAlias)} -LocalAddress ${quoteForPowerShell(rule.hostIp)} ` +
      `-Action Allow -ErrorAction Stop | Out-Null } ` +
      MUTATION_TRY_CATCH_SUFFIX,
  );
}

/** Throws unless every rule with this name is gone. */
export async function removeAdbFirewallRule(exec: PowerShellExec, ruleName: string): Promise<void> {
  const result = await exec.run(buildRemoveRulesByNameCommand([ruleName]));
  if (result.exitCode !== 0 || parseSweepResult(result.stdout).failed > 0) {
    throw new HostNetworkError(
      `firewall rule '${ruleName}' could not be removed. Remove it in Windows Firewall, then rerun.`,
    );
  }
}

export type AdbFirewallRuleState = 'scoped' | 'missing' | 'wrongly scoped' | 'unknown';

/**
 * Whether guests, and nobody else, are admitted to the ADB port. Every rule with the
 * name has to match, since one that is too wide admits others whatever the rest say.
 * Needs no elevation.
 */
export async function queryAdbFirewallRule(
  exec: PowerShellExec,
  { ruleName, adapterAlias, hostIp, nodePath }: AdbFirewallRule,
): Promise<AdbFirewallRuleState> {
  // All rules are read and then filtered, because "no match" is otherwise an error,
  // which would be indistinguishable from a failed query.
  const result = await exec.run(
    `try { $ErrorActionPreference = 'Stop'; ` +
      `$rules = @(Get-NetFirewallRule | Where-Object { $_.DisplayName -eq ${quoteForPowerShell(ruleName)} } | ForEach-Object { ` +
      `$port = $_ | Get-NetFirewallPortFilter; ` +
      `[ordered]@{ enabled = "$($_.Enabled)"; direction = "$($_.Direction)"; action = "$($_.Action)"; ` +
      `protocol = "$($port.Protocol)"; localPort = "$($port.LocalPort)"; ` +
      `interfaceAlias = "$(($_ | Get-NetFirewallInterfaceFilter).InterfaceAlias)"; ` +
      `localAddress = "$(($_ | Get-NetFirewallAddressFilter).LocalAddress)"; ` +
      `program = "$(($_ | Get-NetFirewallApplicationFilter).Program)" } }); ` +
      `ConvertTo-Json -Compress -InputObject $rules } ` +
      MUTATION_TRY_CATCH_SUFFIX,
  );
  const rules = result.exitCode === 0 ? parseRules(result.stdout) : null;
  if (!rules) return 'unknown';
  if (rules.length === 0) return 'missing';
  const expected = {
    enabled: 'True',
    direction: 'Inbound',
    action: 'Allow',
    protocol: 'TCP',
    localPort: String(ADB_SSH_PORT),
    interfaceAlias: adapterAlias,
    localAddress: hostIp,
    program: nodePath,
  };
  const matches = (rule: Record<string, unknown>): boolean =>
    Object.entries(expected).every(
      ([field, value]) => String(rule[field]).toLowerCase() === value.toLowerCase(),
    );
  return rules.every(matches) ? 'scoped' : 'wrongly scoped';
}

function parseRules(stdout: string): Record<string, unknown>[] | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : null;
  } catch {
    return null;
  }
}

export type AdbEndpointState = 'down' | 'listening' | 'unknown';

/**
 * Whether anything listens on the ADB SSH port at `hostIp`, or at any address
 * when the host network is gone. Every listener is read and then filtered,
 * because Get-NetTCPConnection reports "no match" as an error, which would be
 * indistinguishable from a failed query.
 */
export async function queryAdbEndpoint(
  exec: PowerShellExec,
  hostIp: string | undefined,
): Promise<AdbEndpointState> {
  const addressFilter =
    hostIp === undefined ? '' : ` -and $_.LocalAddress -eq ${quoteForPowerShell(hostIp)}`;
  const result = await exec.run(
    `try { @(Get-NetTCPConnection -State Listen -ErrorAction Stop | ` +
      `Where-Object { $_.LocalPort -eq ${ADB_SSH_PORT}${addressFilter} }).Count } ` +
      MUTATION_TRY_CATCH_SUFFIX,
  );
  const count = result.stdout.trim();
  if (result.exitCode !== 0 || !/^\d+$/.test(count)) return 'unknown';
  return count === '0' ? 'down' : 'listening';
}
