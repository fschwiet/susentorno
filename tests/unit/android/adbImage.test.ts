import { describe, expect, it } from 'vitest';
import { adbImageName, requireAdbImage } from '../../../src/android/adbTools';
import { AdbImageMissingError } from '../../../src/android/adbToolsError';
import type { DockerResult } from '../../../src/android/dockerCli';

const found: DockerResult = { exitCode: 0, stdout: '[]', stderr: '' };
const failed = (stderr: string): DockerResult => ({ exitCode: 1, stdout: '', stderr });
const noSuchImage = failed('Error: No such image: x');

/** A Docker that answers each inspected name from `answers`, and records the names asked. */
function fakeDocker(answers: Record<string, DockerResult>) {
  const asked: string[] = [];
  const docker = async (args: string[]): Promise<DockerResult> => {
    asked.push(args[args.length - 1]);
    return answers[args[args.length - 1]] ?? failed('unexpected name');
  };
  return { docker, asked };
}

describe('requireAdbImage', () => {
  const short = adbImageName();
  const full = `docker.io/library/${short}`;

  it('accepts an image found by its short name with a single Docker call', async () => {
    const { docker, asked } = fakeDocker({ [short]: found });
    await requireAdbImage(docker, undefined);
    expect(asked).toEqual([short]);
  });

  it('accepts an image that only the fully qualified name finds (Resource Saver cache)', async () => {
    const { docker, asked } = fakeDocker({ [short]: noSuchImage, [full]: found });
    await requireAdbImage(docker, undefined);
    expect(asked).toEqual([short, full]);
  });

  it('reports the image missing, by its short name, when both names say no such image', async () => {
    const { docker } = fakeDocker({ [short]: noSuchImage, [full]: noSuchImage });
    const error = await requireAdbImage(docker, 'test').then(
      () => expect.unreachable('it resolved'),
      (e: Error) => e,
    );
    expect(error).toBeInstanceOf(AdbImageMissingError);
    expect(error.message).toBe(
      `the ADB image ${short} is not built. Run 'susentorno android-setup --isolation-name test' to build it ` +
        '(a susentorno update changes the image)',
    );
  });

  it('says it could not check when the fully qualified lookup fails for another reason', async () => {
    const { docker } = fakeDocker({
      [short]: noSuchImage,
      [full]: failed('Cannot connect to the Docker daemon'),
    });
    const error = await requireAdbImage(docker, undefined).then(
      () => expect.unreachable('it resolved'),
      (e: Error) => e,
    );
    expect(error).not.toBeInstanceOf(AdbImageMissingError);
    expect(error.message).toBe(
      `could not check for the ADB image ${short}. Check that Docker is running: Cannot connect to the Docker daemon`,
    );
  });
});
