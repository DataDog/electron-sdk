const VERSION = /\d+\.\d+\.\d+/;

export function readDockerNodeVersion(dockerfile: string): string {
  const line = dockerfile.split('\n').find((candidate) => /^FROM (\S+\/)?node:\S+$/.test(candidate));
  return extractVersion(line, 'Dockerfile');
}

export function readWindowsNodeVersion(script: string): string {
  const line = script.split('\n').find((candidate) => /^\$nodeVersion = '[^']+'$/.test(candidate.trim()));
  return extractVersion(line, 'ci/windows/install-tools.ps1');
}

export function readWindowsNodeChecksum(script: string): string {
  const match = /^\$expectedHash = '([^']+)'$/m.exec(script);
  if (!match) {
    throw new Error('Could not find the node archive checksum in ci/windows/install-tools.ps1');
  }
  return match[1];
}

export function findPublishedChecksum(shasums: string, fileName: string): string | undefined {
  return shasums
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name === fileName)?.[0];
}

// Renovate bumps the Windows Node version but cannot update its checksum, and Windows jobs only run after merge.
export async function verifyWindowsChecksum({
  version,
  expectedHash,
  fetchImplementation = fetch,
}: {
  version: string;
  expectedHash: string;
  fetchImplementation?: typeof fetch;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const archive = `node-v${version}-win-x64.zip`;
  const url = `https://nodejs.org/dist/v${version}/SHASUMS256.txt`;
  let shasums: string;
  try {
    const response = await fetchImplementation(url);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    shasums = await response.text();
  } catch (error) {
    throw new Error(`Could not download ${url} to check the Windows node checksum`, { cause: error });
  }
  const publishedHash = findPublishedChecksum(shasums, archive);
  if (publishedHash === undefined) {
    return { ok: false, message: `${archive} is not listed in ${url}.` };
  }
  if (publishedHash !== expectedHash) {
    return {
      ok: false,
      message: `The Windows node checksum does not match ${archive} in ${url}. Set '$expectedHash' in 'ci/windows/install-tools.ps1' to '${publishedHash}'.`,
    };
  }
  return { ok: true };
}

export function extractVersion(input: string | undefined, source: string): string {
  const match = input === undefined ? null : VERSION.exec(input);
  if (!match) {
    throw new Error(`Could not find the node version in ${source}`);
  }
  return match[0];
}
