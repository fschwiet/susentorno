import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Command } from 'commander';
import { requireEnvPathsOrExit } from '../envPaths';
import {
  checkManifestIdempotence,
  previewTransforms,
  type IdempotenceWarning,
} from '../homeJqTransforms';
import { planAllPhases, executePlans, type PhasePlan, type GeneratedScript } from '../weaveShares';
import { templatesDir } from '../templates';
import { readMcpServers } from '../mcpServers';
import { generateMcpPostScript } from '../mcpPostScript';

function formatIdempotenceWarning({ targets, transforms, error }: IdempotenceWarning): string {
  const where = targets.map((t) => `${t.target} (${t.platforms.join(', ')})`).join(', ');
  const chain = transforms.join(', ');
  return error === undefined
    ? `\nupdate-shares: warning: home settings transforms are not idempotent for ${where}: ${chain}. ` +
        'Replay will apply them again and change the result.'
    : `\nupdate-shares: warning: the second application failed for ${where}: ${chain}. ` +
        `Replay will apply them again. jq: ${error}`;
}

interface UpdateSharesOptions {
  dryRun: boolean;
}

export function registerUpdateShares(program: Command): void {
  program
    .command('update-shares')
    .description('Preview home-jq-transforms and copy them into the VM shares')
    .option('-n, --dry-run', 'preview only; do not copy', false)
    .action((options: UpdateSharesOptions) => {
      const paths = requireEnvPathsOrExit('update-shares');
      if (!paths) return;

      // Explicit jq preflight: previewTransforms only touches jq once it has an
      // entry to run, so an empty manifest would otherwise pass without jq.
      if (spawnSync('jq', ['--version']).status !== 0) {
        console.error(
          'update-shares: jq is required on the host for the transform preview — install jq and re-run.',
        );
        process.exitCode = 1;
        return;
      }

      let previews;
      try {
        previews = previewTransforms({ dir: paths.homeJqTransforms });
      } catch (error) {
        console.error(`update-shares: ${(error as Error).message}`);
        process.exitCode = 1;
        return;
      }

      let hasError = false;
      for (const p of previews) {
        console.log(`\n${p.transform}`);
        console.log(`  linux:   ${p.linuxTarget ?? '(none)'}`);
        console.log(`  windows: ${p.windowsTarget ?? '(none)'}`);
        if (p.error) {
          hasError = true;
          console.error(`  ERROR applying to {}: ${p.error}`);
        } else {
          console.log(`  {} -> ${p.output}`);
        }
      }

      // Advisory only: it never changes the exit code or what is copied.
      const failed = new Set(previews.filter((p) => p.error).map((p) => p.transform));
      for (const warning of checkManifestIdempotence({
        dir: paths.homeJqTransforms,
        skipTransforms: failed,
      })) {
        console.error(formatIdempotenceWarning(warning));
      }

      if (hasError) {
        console.error(
          '\nupdate-shares: a transform failed its preview; not copying. Fix the .jq and re-run.',
        );
        process.exitCode = 1;
        return;
      }

      let mcpServers;
      try {
        mcpServers = readMcpServers(paths.mcpServers);
      } catch (error) {
        console.error(`update-shares: ${(error as Error).message}`);
        process.exitCode = 1;
        return;
      }

      let generatedDir: string | null = null;
      let generatedPostScripts: GeneratedScript[] = [];
      if (mcpServers.length > 0) {
        generatedDir = mkdtempSync(join(tmpdir(), 'cfgm-mcp-postscript-'));
        const shPath = join(generatedDir, 'mcp-servers.sh');
        const ps1Path = join(generatedDir, 'mcp-servers.ps1');
        writeFileSync(shPath, generateMcpPostScript(mcpServers, 'sh'));
        writeFileSync(ps1Path, generateMcpPostScript(mcpServers, 'ps1'));
        generatedPostScripts = [
          { ext: 'sh', remainder: 'mcp-servers.sh', sourcePath: shPath },
          { ext: 'ps1', remainder: 'mcp-servers.ps1', sourcePath: ps1Path },
        ];
      }

      try {
        let plans: PhasePlan[];
        try {
          plans = planAllPhases({ templatesDir: templatesDir(), paths, generatedPostScripts });
        } catch (error) {
          console.error(`update-shares: ${(error as Error).message}`);
          process.exitCode = 1;
          return;
        }

        const homeJqPlans: PhasePlan[] = paths.vmSharedTargets.map((target) => ({
          livePhaseDir: target.homeJqTransforms,
          actions: [{ kind: 'dir', src: paths.homeJqTransforms, destRel: '.' }],
        }));

        if (options.dryRun) {
          console.log('\nupdate-shares: dry run — no files copied.');
          return;
        }

        executePlans([...plans, ...homeJqPlans]);
        console.log(
          'update-shares: rewove pre/post scripts and refreshed home-jq-transforms in both shares',
        );
      } finally {
        if (generatedDir) rmSync(generatedDir, { recursive: true, force: true });
      }
    });
}
