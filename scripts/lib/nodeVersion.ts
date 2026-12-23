const VERSION = /\d+\.\d+\.\d+/;

export function readDockerNodeVersion(dockerfile: string): string {
  const line = dockerfile.split('\n').find((candidate) => /^FROM (\S+\/)?node:\S+$/.test(candidate));
  return extractVersion(line, 'Dockerfile');
}

export function readWindowsNodeVersion(script: string): string {
  const line = script.split('\n').find((candidate) => /^\$nodeVersion = '[^']+'$/.test(candidate.trim()));
  return extractVersion(line, 'ci/windows/install-tools.ps1');
}

export function extractVersion(input: string | undefined, source: string): string {
  const match = input === undefined ? null : VERSION.exec(input);
  if (!match) {
    throw new Error(`Could not find the node version in ${source}`);
  }
  return match[0];
}
