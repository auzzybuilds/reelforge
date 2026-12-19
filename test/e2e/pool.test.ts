import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { BrowserPool, type BrowserLease } from '../../src/browser/pool.js';
import { BrowserError } from '../../src/errors.js';
import { delay, waitFor } from '../helpers.js';

describe('BrowserPool', () => {
  it('validates its size', () => {
    assert.throws(() => new BrowserPool({ size: 0 }), RangeError);
    assert.throws(() => new BrowserPool({ size: 1.5 }), RangeError);
    assert.throws(() => new BrowserPool({ size: 33 }), RangeError);
    const pool = new BrowserPool({ size: 2 });
    assert.equal(pool.size, 2);
    assert.deepEqual(pool.stats(), { size: 2, active: 0, waiting: 0, launches: 0, disconnects: 0, closed: false });
  });

  it('rejects acquires after close()', async () => {
    const pool = new BrowserPool({ size: 1 });
    await pool.close();
    await pool.close();
    assert.equal(pool.stats().closed, true);
    await assert.rejects(() => pool.acquire(), (error: unknown) => {
      assert.ok(error instanceof BrowserError);
      assert.equal((error as BrowserError).code, 'ERR_POOL_CLOSED');
      return true;
    });
  });
});

describe('BrowserPool with Chromium', () => {
  let pool: BrowserPool;

  before(() => {
    pool = new BrowserPool({ size: 2 });
  });

  after(async () => {
    await pool.close();
  });

  it('reuses one browser across sequential leases', async () => {
    const before = pool.stats().launches;
    const first = await pool.acquire();
    assert.equal(first.reused, false);
    const page1 = await first.newPage({ width: 200, height: 100 });
    await page1.setContent('<h1>one</h1>');
    assert.equal(await page1.evaluate(() => document.querySelector('h1')?.textContent), 'one');
    await first.release();
    await first.release(); // idempotent

    const second = await pool.acquire();
    assert.equal(second.reused, true);
    assert.equal(second.id, first.id);
    const page2 = await second.newPage({ width: 300, height: 150 });
    // A new page has no leftover document state and the requested viewport.
    assert.equal(await page2.evaluate(() => document.querySelector('h1')), null);
    assert.deepEqual(await page2.evaluate(() => [window.innerWidth, window.innerHeight]), [300, 150]);
    assert.equal(await page2.evaluate(() => window.devicePixelRatio), 1);
    const shot = await page2.screenshot({ type: 'png' });
    assert.ok(shot.length > 100);
    await second.release();
    assert.equal(pool.stats().launches - before, 1, 'only one browser launch for both leases');
    assert.equal(pool.stats().active, 0);
    assert.equal(pool.stats().waiting, 0);
  });

  it('gives every lease a private browser context', async () => {
    // Serve a local page on a real origin so localStorage and cookies work without network access.
    const origin = 'http://reelforge.test/';
    const openOriginPage = async (target: import('playwright-core').Page): Promise<void> => {
      await target.route(origin, (route) => route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }));
      await target.goto(origin);
    };
    let lease: BrowserLease | null = null;
    let next: BrowserLease | null = null;
    try {
      lease = await pool.acquire();
      const page = await lease.newPage({ width: 200, height: 100 });
      await openOriginPage(page);
      await page.evaluate(() => {
        localStorage.setItem('secret', 'abc');
        document.cookie = 'session=xyz; path=/';
      });
      const cookies = await page.context().cookies();
      assert.ok(cookies.some((c) => c.name === 'session'));
      await lease.release();
      lease = null;

      next = await pool.acquire();
      const page2 = await next.newPage({ width: 200, height: 100 });
      await openOriginPage(page2);
      // The next lease may reuse the same browser; its context must still be fresh.
      const state = await page2.evaluate(() => ({ storage: localStorage.getItem('secret'), cookie: document.cookie }));
      assert.equal(state.storage, null);
      assert.equal(state.cookie, '');
      assert.deepEqual(await page2.context().cookies(), []);
    } finally {
      if (lease) await lease.release();
      if (next) await next.release();
    }
  });

  it('waits for a free browser when every slot is busy', async () => {
    const order: string[] = [];
    const held: BrowserLease[] = [];
    try {
      held.push(await pool.acquire());
      held.push(await pool.acquire());
      assert.equal(pool.stats().active, 2);
      const pending = pool.acquire().then((lease) => {
        held.push(lease);
        order.push(`third:${lease.id}`);
      });
      await delay(40);
      assert.equal(held.length, 2, 'the third acquire must wait');
      assert.equal(pool.stats().waiting, 1);
      order.push(`release:${held[0]!.id}`);
      await held[0]!.release();
      await pending;
      assert.equal(held.length, 3);
      // The released slot is handed directly to the waiter.
      assert.deepEqual(order, [`release:${held[0]!.id}`, `third:${held[0]!.id}`]);
      // Both busy slots can take a page at the same time.
      const p1 = await held[1]!.newPage({ width: 100, height: 100 });
      const p2 = await held[2]!.newPage({ width: 100, height: 100 });
      await Promise.all([p1.setContent('<p>a</p>'), p2.setContent('<p>b</p>')]);
      assert.deepEqual(await Promise.all([p1.textContent('p'), p2.textContent('p')]), ['a', 'b']);
    } finally {
      for (const lease of held) await lease.release();
    }
    assert.equal(pool.stats().active, 0);
  });

  it('rejects newPage on a released lease', async () => {
    const lease = await pool.acquire();
    await lease.release();
    await assert.rejects(() => lease.newPage({ width: 100, height: 100 }), /already released/);
  });

  it('rejects queued waiters when the pool closes', async () => {
    const local = new BrowserPool({ size: 1 });
    const lease = await local.acquire();
    const waiter = local.acquire().then(() => 'resolved', (error: unknown) => (error as BrowserError).code);
    const waiter2 = local.acquire().then(() => 'resolved', (error: unknown) => (error as BrowserError).code);
    await delay(20);
    assert.equal(local.stats().waiting, 2);
    await local.close();
    assert.equal(await waiter, 'ERR_POOL_CLOSED');
    assert.equal(await waiter2, 'ERR_POOL_CLOSED');
    await lease.release(); // must not throw after close
    assert.equal(local.stats().active, 0);
  });

  it('relaunches a browser that disconnected during a lease', async () => {
    const local = new BrowserPool({ size: 1 });
    try {
      const lease = await local.acquire();
      assert.equal(local.stats().launches, 1);
      await lease.browser.close(); // simulate a browser crash
      await waitFor(() => local.stats().disconnects >= 1, { label: 'disconnect event' });
      await assert.rejects(() => lease.newPage({ width: 100, height: 100 }), /disconnected|closed|Target/);
      await lease.release();
      assert.equal(local.stats().active, 0);

      const fresh = await local.acquire();
      assert.equal(fresh.reused, false);
      assert.equal(local.stats().launches, 2);
      const page = await fresh.newPage({ width: 120, height: 80 });
      await page.setContent('<p>back</p>');
      assert.equal(await page.textContent('p'), 'back');
      await fresh.release();
    } finally {
      await local.close();
    }
  });

  it('recovers when a browser has already exited while idle', async () => {
    const local = new BrowserPool({ size: 1 });
    try {
      const lease = await local.acquire();
      const browser = lease.browser;
      await lease.release();
      await browser.close();
      await waitFor(() => !browser.isConnected(), { label: 'browser exit' });
      const next = await local.acquire();
      assert.equal(next.reused, false);
      assert.equal(local.stats().launches, 2);
      await next.release();
    } finally {
      await local.close();
    }
  });

  it('reports launch failures clearly', async () => {
    const local = new BrowserPool({ size: 1, launch: { executablePath: '/definitely/not/chromium' }, launchTimeoutMs: 5000 });
    try {
      await assert.rejects(
        () => local.acquire(),
        (error: unknown) => {
          assert.ok(error instanceof BrowserError);
          assert.equal((error as BrowserError).code, 'ERR_LAUNCH');
          return true;
        },
      );
      assert.equal(local.stats().active, 0, 'a failed launch must not leave the slot busy');
    } finally {
      await local.close();
    }
  });
});
