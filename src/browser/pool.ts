/**
 * A small pool of headless Chromium instances.
 *
 * Each `acquire()` returns an exclusive lease on one browser. Leases create their pages in a
 * private browser context that is closed on release, so one render can never leak state into
 * another. Disconnected or crashed browsers are dropped and relaunched on the next acquire.
 */

import { chromium, type Browser, type BrowserContext, type LaunchOptions, type Page } from 'playwright-core';
import { BrowserError, errorMessage } from '../errors.js';

export interface BrowserPoolOptions {
  /** Number of Chromium instances. Defaults to 1. */
  readonly size?: number;
  /** Extra launch options passed to Playwright. */
  readonly launch?: LaunchOptions;
  /** Launch timeout in milliseconds. Defaults to 60000. */
  readonly launchTimeoutMs?: number;
}

export interface PageOptions {
  readonly width: number;
  readonly height: number;
}

export interface BrowserLease {
  /** Pool slot index, useful for logs. */
  readonly id: number;
  /** The leased browser. Closing it simulates a crash; the pool relaunches on the next acquire. */
  readonly browser: Browser;
  /** True when the lease reuses a browser that was already running. */
  readonly reused: boolean;
  /** Create a page in this lease's private context. The first call fixes the context viewport. */
  newPage(viewport: PageOptions): Promise<Page>;
  /** Close the context and return the browser to the pool. Safe to call more than once. */
  release(): Promise<void>;
}

export interface PoolStats {
  readonly size: number;
  readonly active: number;
  readonly waiting: number;
  readonly launches: number;
  readonly disconnects: number;
  readonly closed: boolean;
}

export const DEFAULT_CHROMIUM_ARGS: readonly string[] = Object.freeze([
  '--disable-gpu',
  '--hide-scrollbars',
  '--mute-audio',
  '--disable-dev-shm-usage',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--force-color-profile=srgb',
  '--font-render-hinting=none',
  '--disable-lcd-text',
]);

interface Waiter {
  readonly resolve: (slot: Slot) => void;
  readonly reject: (error: Error) => void;
}

interface Slot {
  readonly index: number;
  browser: Browser | null;
  busy: boolean;
}

export class BrowserPool {
  readonly size: number;
  private readonly slots: Slot[];
  private readonly waiters: Waiter[] = [];
  private readonly launchOptions: LaunchOptions;
  private readonly launchTimeoutMs: number;
  private closed = false;
  private launches = 0;
  private disconnects = 0;
  private closing: Promise<void> | null = null;

  constructor(options: BrowserPoolOptions = {}) {
    const size = options.size ?? 1;
    if (!Number.isInteger(size) || size < 1 || size > 32) {
      throw new RangeError('BrowserPool size must be an integer between 1 and 32');
    }
    this.size = size;
    this.launchTimeoutMs = options.launchTimeoutMs ?? 60_000;
    this.launchOptions = options.launch ?? {};
    this.slots = Array.from({ length: size }, (_, index) => ({ index, browser: null, busy: false }));
  }

  stats(): PoolStats {
    return {
      size: this.size,
      active: this.slots.filter((s) => s.busy).length,
      waiting: this.waiters.length,
      launches: this.launches,
      disconnects: this.disconnects,
      closed: this.closed,
    };
  }

  /** Acquire an exclusive lease on a browser. Waits when every browser is busy. */
  async acquire(): Promise<BrowserLease> {
    if (this.closed) throw new BrowserError('ERR_POOL_CLOSED', 'Browser pool is closed');
    const slot = await this.takeSlot();
    let browser: Browser;
    const reused = slot.browser !== null && slot.browser.isConnected();
    try {
      browser = await this.ensureBrowser(slot);
    } catch (error) {
      this.giveBack(slot);
      throw error;
    }
    return new Lease(slot, browser, reused, () => this.giveBack(slot));
  }

  private takeSlot(): Promise<Slot> {
    const free = this.slots.find((s) => !s.busy);
    if (free) {
      free.busy = true;
      return Promise.resolve(free);
    }
    return new Promise<Slot>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  private async ensureBrowser(slot: Slot): Promise<Browser> {
    if (slot.browser && slot.browser.isConnected()) return slot.browser;
    slot.browser = null;
    const args = [...DEFAULT_CHROMIUM_ARGS, ...(this.launchOptions.args ?? [])];
    let browser: Browser;
    try {
      browser = await chromium.launch({ headless: true, ...this.launchOptions, args, timeout: this.launchTimeoutMs });
    } catch (error) {
      throw new BrowserError('ERR_LAUNCH', `Could not launch Chromium: ${errorMessage(error)}`, { cause: error });
    }
    if (this.closed) {
      await browser.close().catch(() => undefined);
      throw new BrowserError('ERR_POOL_CLOSED', 'Browser pool is closed');
    }
    this.launches += 1;
    slot.browser = browser;
    browser.on('disconnected', () => {
      this.disconnects += 1;
      if (slot.browser === browser) slot.browser = null;
    });
    return browser;
  }

  /** Return a slot to the pool or hand it directly to the next waiter. */
  private giveBack(slot: Slot): void {
    slot.busy = false;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      if (this.closed) {
        waiter.reject(new BrowserError('ERR_POOL_CLOSED', 'Browser pool is closed'));
        continue;
      }
      slot.busy = true;
      waiter.resolve(slot);
      return;
    }
  }

  /** Close every browser and reject pending acquires. Idempotent. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(new BrowserError('ERR_POOL_CLOSED', 'Browser pool is closed'));
    }
    const browsers = this.slots.map((s) => s.browser).filter((b): b is Browser => b !== null);
    for (const slot of this.slots) slot.browser = null;
    this.closing = Promise.allSettled(browsers.map((b) => b.close())).then(() => undefined);
    return this.closing;
  }
}

class Lease implements BrowserLease {
  readonly id: number;
  readonly reused: boolean;
  readonly browser: Browser;
  private readonly slot: Slot;
  private readonly onRelease: () => void;
  private context: BrowserContext | null = null;
  private contextViewport: PageOptions | null = null;
  private released = false;

  constructor(slot: Slot, browser: Browser, reused: boolean, onRelease: () => void) {
    this.slot = slot;
    this.onRelease = onRelease;
    this.id = slot.index;
    this.browser = browser;
    this.reused = reused;
  }

  async newPage(viewport: PageOptions): Promise<Page> {
    if (this.released) throw new BrowserError('ERR_LEASE_RELEASED', 'This browser lease was already released');
    if (!this.browser.isConnected()) {
      throw new BrowserError('ERR_BROWSER_DISCONNECTED', 'The browser for this lease disconnected');
    }
    if (!this.context) {
      this.context = await this.browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: 1,
        bypassCSP: true,
        serviceWorkers: 'block',
        acceptDownloads: false,
      });
      this.contextViewport = viewport;
      this.context.setDefaultTimeout(30_000);
      this.context.setDefaultNavigationTimeout(30_000);
    }
    const page = await this.context.newPage();
    if (
      !this.contextViewport ||
      this.contextViewport.width !== viewport.width ||
      this.contextViewport.height !== viewport.height
    ) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
    }
    return page;
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    const context = this.context;
    this.context = null;
    if (context) {
      await Promise.race([context.close().catch(() => undefined), delay(5_000)]);
    }
    // If the browser died during the lease, drop it so the next acquire relaunches.
    if (this.slot.browser === this.browser && !this.browser.isConnected()) {
      this.slot.browser = null;
    }
    this.onRelease();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
