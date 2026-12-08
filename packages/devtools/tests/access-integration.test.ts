import { afterEach, describe, expect, it } from 'bun:test';
import { Module } from '@nl-framework/core';
import { clearHttpRouteRegistrars, createHttpApplication, type HttpApplication } from '@nl-framework/http';
import { NaelDevtoolsModule } from '../src/module';
import { getDevtoolsBus } from '../src/instrumentation';
import { resetDevtoolsIntegrationForTests } from '../src/http/registrar';

let app: HttpApplication | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  getDevtoolsBus().disarm();
  clearHttpRouteRegistrars();
  resetDevtoolsIntegrationForTests();
});

const boot = async (options: { allowRemote?: boolean } = {}) => {
  clearHttpRouteRegistrars();
  resetDevtoolsIntegrationForTests();
  @Module({ imports: [NaelDevtoolsModule.forRoot({ enabled: true, allowInProduction: true, ...options })] })
  class AppModule {}
  app = await createHttpApplication(AppModule, {});
  return app;
};

const get = (path: string, clientAddress?: string, host = 'localhost:3000') =>
  app!.handle(new Request(`http://${host}${path}`, { headers: { host } }), { clientAddress });

describe('devtools access control (mounted)', () => {
  it('serves the dashboard API to a loopback client', async () => {
    await boot();
    expect((await get('/__nael/api/config', '127.0.0.1')).status).toBe(200);
  });

  it('refuses a remote client and a non-local Host', async () => {
    await boot();
    expect((await get('/__nael/api/config', '203.0.113.9')).status).toBe(403);
    expect((await get('/__nael/api/config', '127.0.0.1', 'rebind.evil.example')).status).toBe(403);
    expect((await get('/__nael', '203.0.113.9')).status).toBe(403);
  });

  it('refuses a cross-site POST without the action header', async () => {
    await boot();
    const response = await app!.handle(
      new Request('http://localhost:3000/__nael/api/scheduler/job/run', {
        method: 'POST',
        headers: { host: 'localhost:3000' },
      }),
      { clientAddress: '127.0.0.1' },
    );
    expect(response.status).toBe(403);
  });

  it('allowRemote serves remote clients', async () => {
    await boot({ allowRemote: true });
    expect((await get('/__nael/api/config', '203.0.113.9', 'app.example.com')).status).toBe(200);
  });
});
