import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { DockerProxy, FakeNeon, LABEL, docker, startAgent, waitFor } from './docker-harness.js';

// Records what the real agent reports to Neon while Docker Compose redeploys a
// service with a new image version, for the server's container alert tests
// (docs/alerts.md 8.2: event sequences are recorded, never written by hand).
//
// Run from the repo root: npx tsx packages/agent/src/test-support/record-compose-deploy.ts
// Writes lib/alerts/fixtures/compose-redeploy.json.

const PROJECT = 'neontestdeploy';
const OUT = resolve('lib/alerts/fixtures/compose-redeploy.json');

const compose = `name: ${PROJECT}
services:
  app:
    image: alpine:\${TAG}
    command: ["sleep", "600"]
    labels: ["${LABEL}"]
`;

async function main() {
  docker('pull', '-q', 'alpine:3.21');
  docker('pull', '-q', 'alpine:3.22');
  const dir = mkdtempSync(join(tmpdir(), 'neon-deploy-'));
  writeFileSync(join(dir, 'compose.yml'), compose);
  // Asynchronous, so the agent (in this process) sees events while Compose runs.
  const up = (tag: string) =>
    promisify(execFile)('docker', ['compose', 'up', '-d'], { cwd: dir, env: { ...process.env, TAG: tag } });

  const neon = new FakeNeon();
  await neon.start();
  const proxy = new DockerProxy();
  await proxy.restore();
  const agent = startAgent(neon, proxy);
  try {
    await up('3.21');
    await agent.start();
    const ours = () => neon.containerPosts.map((p) => p.containers.filter((c) => c.labels['com.docker.compose.project'] === PROJECT));
    await waitFor('the first version running', () => ours().at(-1)?.some((c) => c.status === 'running'));
    const before = neon.containerPosts.length;

    await up('3.22');
    await waitFor('the new version running', () =>
      ours().at(-1)?.some((c) => c.status === 'running' && c.imageTags.includes('alpine:3.22')),
    );
    // Let any read already prompted finish.
    await new Promise((r) => setTimeout(r, 2000));

    const reports = ours().slice(before - 1);
    writeFileSync(
      OUT,
      JSON.stringify(
        {
          recorded: new Date().toISOString(),
          docker: docker('version', '--format', '{{.Server.Version}}'),
          compose: docker('compose', 'version', '--short'),
          what: 'docker compose up -d changing image alpine:3.21 -> alpine:3.22; each entry is one report the agent sent, filtered to the test project',
          reports,
        },
        null,
        2,
      ) + '\n',
    );
    console.log(`Wrote ${reports.length} reports to ${OUT}`);
  } finally {
    agent.stop();
    await neon.stop();
    await proxy.close();
    execFileSync('docker', ['compose', 'down'], { cwd: dir, stdio: 'ignore' });
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
