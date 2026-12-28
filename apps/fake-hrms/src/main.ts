import { createFakeHrms } from './app.ts';

const port = Number(process.env.FAKE_HRMS_PORT ?? 4000);
const host = process.env.FAKE_HRMS_HOST ?? '0.0.0.0';
const hrms = createFakeHrms({
  failRate: Number(process.env.FAKE_HRMS_FAIL_RATE ?? 0),
  latencyMs: Number(process.env.FAKE_HRMS_LATENCY_MS ?? 0),
});
const url = await hrms.listen(port, host);
process.stdout.write(JSON.stringify({ level: 30, service: 'fake-hrms', msg: `listening on ${url}` }) + '\n');

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    hrms.close().finally(() => process.exit(0));
  });
}
