/**
 * `connection: '*'` templates applied by `SubscriptionBooter` to connections
 * added at runtime with `NatsConnectionRegistry.add()`.
 *
 * Real deps: LB4 Application, SubscriptionBooter, NatsConnectionRegistry,
 * decorators, JsonCodec. Mocked: `internals.connect` returns a fake
 * NatsConnection (subscribe / drain / status).
 *
 * The registry runs its onAdd handlers before it records the connection, so
 * the booter must not require `registry.has(name)` or a static declaration
 * for the name it is applying templates to.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import {expect, sinon} from '@loopback/testlab';
import {Application, BindingScope, CoreTags} from '@loopback/core';
import {SubscriptionBooter} from '../../observers/subscription.observer';
import {NatsConnectionRegistry} from '../../services/connection-registry.service';
import {internals} from '../../observers/connection.observer';
import {NatsConnectorComponentBindings as N} from '../../keys';
import {subscribe} from '../../decorators/subscribe.decorator';
import {reply} from '../../decorators/reply.decorator';
import {jsConsume} from '../../decorators/js-consume.decorator';
import {JsonCodec} from '../../providers/codec.provider';
import type {SubscriptionContext} from '../../types';

function fakeConn() {
  const subs: {
    subject: string;
    drain: sinon.SinonStub;
    callback?: (err: Error | null, msg: any) => void;
  }[] = [];
  return {
    subs,
    subscribe: sinon.stub().callsFake((subject: string, opts: any) => {
      const sub = {
        subject,
        drain: sinon.stub().resolves(),
        callback: opts?.callback,
      };
      subs.push(sub);
      return sub;
    }),
    drain: sinon.stub().resolves(),
    status: sinon.stub().returns(
      (async function* () {
        // no status events
      })(),
    ),
  };
}

describe('connection: "*" templates with NatsConnectionRegistry', () => {
  let originalConnect: typeof internals.connect;
  let conns: ReturnType<typeof fakeConn>[];
  let app: Application;
  let registry: NatsConnectionRegistry;

  beforeEach(() => {
    conns = [];
    originalConnect = internals.connect;
    internals.connect = sinon.stub().callsFake(async () => {
      const c = fakeConn();
      conns.push(c);
      return c as any;
    });
  });

  afterEach(async () => {
    await app?.stop();
    internals.connect = originalConnect;
  });

  async function boot(controllers: Function[]) {
    app = new Application();
    // NatsConnectorComponent always binds normalized options; registry-only
    // apps have an empty connections map.
    app.bind(N.NORMALIZED_OPTIONS).to({connections: {}});
    app
      .bind(N.REGISTRY)
      .toClass(NatsConnectionRegistry)
      .inScope(BindingScope.SINGLETON);
    for (const ctor of controllers) {
      app.controller(ctor as any).tag({[CoreTags.CONTROLLER]: 'controller'});
    }
    app.lifeCycleObserver(SubscriptionBooter);
    await app.start();
    registry = await app.get(N.REGISTRY);
  }

  it('add() applies @subscribe / @reply templates to the new connection', async () => {
    const seen: string[] = [];
    class Tenants {
      @subscribe('tenant.events', {connection: '*'})
      onEvent(_p: unknown, ctx: SubscriptionContext) {
        seen.push(ctx.connection);
      }

      @reply('tenant.whoami', {connection: '*'})
      whoami(_p: unknown, ctx: SubscriptionContext) {
        return {connection: ctx.connection};
      }
    }
    await boot([Tenants]);

    await registry.add('tenant-a', {servers: ['nats://localhost:4222']});

    expect(registry.has('tenant-a')).to.be.true();
    const conn = conns[0];
    expect(conn.subs.map(s => s.subject)).to.deepEqual([
      'tenant.events',
      'tenant.whoami',
    ]);

    conn.subs[0].callback!(null, {
      subject: 'tenant.events',
      data: new JsonCodec().encode({k: 1}),
      headers: undefined,
      respond: sinon.stub(),
    });
    await new Promise(r => setImmediate(r));
    expect(seen).to.deepEqual(['tenant-a']);
  });

  it('a tenant named "default" gets the templates without default aliasing', async () => {
    class Tenants {
      @subscribe('tenant.events', {connection: '*'})
      onEvent() {}
    }
    await boot([Tenants]);

    await registry.add('default', {servers: ['nats://localhost:4222']});

    expect(registry.has('default')).to.be.true();
    sinon.assert.calledOnce(conns[0].subscribe);
  });

  it('remove() drains the template subscriptions of that connection only', async () => {
    class Tenants {
      @subscribe('tenant.events', {connection: '*'})
      onEvent() {}
    }
    await boot([Tenants]);
    await registry.add('tenant-a', {servers: ['nats://localhost:4222']});
    await registry.add('tenant-b', {servers: ['nats://localhost:4222']});

    await registry.remove('tenant-a');

    sinon.assert.calledOnce(conns[0].subs[0].drain);
    sinon.assert.notCalled(conns[1].subs[0].drain);
    expect(registry.list()).to.deepEqual(['tenant-b']);
  });

  it('a failing template drains the ones already applied and add() rolls back', async () => {
    class Tenants {
      @subscribe('tenant.events', {connection: '*'})
      onEvent() {}

      // no jetstream configured for registry connections -> throws
      @jsConsume('ORDERS', 'worker', {connection: '*'})
      onJs() {}
    }
    await boot([Tenants]);

    await expect(
      registry.add('tenant-a', {servers: ['nats://localhost:4222']}),
    ).to.be.rejectedWith(/has no jetstream configured/);

    expect(registry.has('tenant-a')).to.be.false();
    expect(app.contains(N.connection('tenant-a').key)).to.be.false();
    sinon.assert.calledOnce(conns[0].subs[0].drain);
    sinon.assert.calledOnce(conns[0].drain);
  });
});
