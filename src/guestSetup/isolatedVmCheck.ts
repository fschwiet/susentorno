import {
  buildGetVmCommand,
  buildGetVmNetworkAdapterCommand,
  parseGetVmResult,
  parseVmNetworkAdapterResult,
} from './hyperVQueries';
import type { PowerShellExec } from './powerShellExec';

export type IsolatedVmCheckResult = { ok: true } | { ok: false; message: string };

/**
 * Whether the VM is running with its only adapter on the given Internal switch, so that
 * the wrong VM, or one that is not isolated, is never provisioned. Changes nothing.
 */
export async function checkVmIsolated(
  exec: PowerShellExec,
  vmName: string,
  internalSwitchName: string,
): Promise<IsolatedVmCheckResult> {
  const fail = (message: string): IsolatedVmCheckResult => ({ ok: false, message });

  const vm = parseGetVmResult((await exec.run(buildGetVmCommand(vmName))).stdout, vmName);
  if (!vm) {
    return fail(`no VM named exactly '${vmName}' was found. Check the name (Get-VM), then rerun.`);
  }
  if (vm.state !== 'Running') {
    return fail(
      `VM '${vmName}' is in state '${vm.state}'. Start it yourself, then rerun: this command does not.`,
    );
  }
  const adapters = parseVmNetworkAdapterResult(
    (await exec.run(buildGetVmNetworkAdapterCommand(vmName))).stdout,
  );
  if (adapters.length !== 1) {
    return fail(
      `VM '${vmName}' has ${adapters.length} network adapters. An isolated guest has exactly 1.`,
    );
  }
  const { switchName } = adapters[0];
  if (switchName !== internalSwitchName) {
    return fail(
      `VM '${vmName}' is ${switchName ? `on switch '${switchName}'` : 'not connected to a switch'}, ` +
        `not on the Internal switch '${internalSwitchName}'. Check --vm-name and --isolation-name. ` +
        `If the guest is not isolated yet, run 'susentorno setup-guest-windows' first.`,
    );
  }
  return { ok: true };
}
