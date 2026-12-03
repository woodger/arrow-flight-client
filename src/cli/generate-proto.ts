import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const requireFromCli = createRequire(__filename);
const timestampPath = join('google', 'protobuf', 'timestamp.ts');

export async function generateProto(
  projectRoot: string,
  runProcess: (executable: string, args: readonly string[]) => Promise<number>
): Promise<number> {
  const protocScript = requireFromCli.resolve('protoc/protoc.cjs');
  const tsProtoPlugin = join(
    projectRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'protoc-gen-ts_proto.cmd' : 'protoc-gen-ts_proto'
  );
  const output = await mkdtemp(join(tmpdir(), 'arrow-flight-proto-'));

  try {
    const exitCode = await runProcess(process.execPath, [
      protocScript,
      '--proto_path=contracts',
      `--plugin=protoc-gen-ts_proto=${tsProtoPlugin}`,
      `--ts_proto_out=${output}`,
      '--ts_proto_opt=outputServices=nice-grpc,outputServices=generic-definitions,useExactTypes=false,env=node,esModuleInterop=true',
      'contracts/Flight.proto'
    ]);

    if (exitCode !== 0) {
      return exitCode;
    }

    const [flightSource, timestampSource] = await Promise.all([
      readFile(join(output, 'Flight.ts'), 'utf8'),
      readFile(join(output, timestampPath), 'utf8')
    ]);
    const flight = fixFlight(flightSource);
    const timestamp = fixJsonIntegers(timestampSource, /globalThis\.Number\(object\.(seconds)\)/g, 1);
    const generated = join(projectRoot, 'src', 'generated');

    await mkdir(join(generated, 'google', 'protobuf'), { recursive: true });
    await Promise.all([
      writeFile(join(generated, 'Flight.ts'), flight),
      writeFile(join(generated, timestampPath), timestamp)
    ]);
    return 0;
  }
  finally {
    await rm(output, { recursive: true, force: true });
  }
}

function fixFlight(source: string): string {
  const withSafeIntegers = fixJsonIntegers(
    source,
    /globalThis\.Number\(object\.(protocolVersion|protocol_version|totalRecords|total_records|totalBytes|total_bytes|int64Value|int64_value)\)/g,
    10
  );
  const withNormalizedTimestamps = replaceGenerated(
    withSafeIntegers,
    / {2}const seconds = Math\.trunc\(date\.getTime\(\) \/ 1_000\);\r?\n {2}const nanos = \(date\.getTime\(\) % 1_000\) \* 1_000_000;/g,
    [
      '  const millis = date.getTime();',
      '  const seconds = Math.floor(millis / 1_000);',
      '  const nanos = (millis - seconds * 1_000) * 1_000_000;'
    ].join('\n'),
    1
  );
  const withOwnMapEntries = replaceGenerated(
    withNormalizedTimestamps,
    /^([ \t]*)(message\.(?:sessionOptions|errors)|obj\.(?:sessionOptions|errors)|acc)\[([\w.]+)\] = ([^\r\n]+);$/gm,
    '$1setMapEntry($2, $3, $4);',
    9
  );

  return `${withOwnMapEntries}
function setMapEntry<T>(map: Record<string, T>, key: string, value: T): void {
  globalThis.Object.defineProperty(map, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}
`;
}

function fixJsonIntegers(source: string, fields: RegExp, count: number): string {
  const checked = replaceGenerated(source, fields, 'longToNumber(object.$1)', count);

  return replaceGenerated(
    checked,
    /function longToNumber\(int64: \{ toString\(\): string \}\): number \{\r?\n {2}const num = globalThis\.Number\(int64\.toString\(\)\);/g,
    'function longToNumber(int64: unknown): number {\n  const num = globalThis.Number(int64);',
    1
  );
}

// Verify the pinned generator's output before publishing the regenerated files.
function replaceGenerated(
  source: string,
  pattern: RegExp,
  replacement: string,
  expectedCount: number
): string {
  const count = [...source.matchAll(pattern)].length;

  if (count !== expectedCount) {
    throw new Error(`Unexpected ts-proto output for ${pattern.source} (expected ${expectedCount}, found ${count})`);
  }

  return source.replace(pattern, replacement);
}
