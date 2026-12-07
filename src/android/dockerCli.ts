import { execa } from 'execa';
import { AdbToolsError } from './adbToolsError';

export interface DockerResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs one docker command to completion. A failure is a result, never a rejection. */
export type DockerCli = (args: string[]) => Promise<DockerResult>;

export const realDockerCli: DockerCli = async (args) => {
  const result = await execa('docker', args, { reject: false });
  return {
    // Undefined when docker could not be started at all, with the reason only in the message.
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr || result.shortMessage || '',
  };
};

export async function requireDocker(docker: DockerCli): Promise<void> {
  const { exitCode, stdout, stderr } = await docker(['version', '--format', '{{.Server.Os}}']);
  if (exitCode !== 0) {
    throw new AdbToolsError(
      `Docker is not available (${stderr.trim()}). Install Docker Desktop if it is missing, start it, then rerun.`,
    );
  }
  if (stdout.trim() !== 'linux') {
    throw new AdbToolsError(
      `Docker is running ${stdout.trim()} containers. Switch Docker Desktop to Linux containers, then rerun.`,
    );
  }
}
