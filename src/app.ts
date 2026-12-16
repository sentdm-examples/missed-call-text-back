import { type Alerts, createAlerts } from './alerts';
import { type Api, createApi } from './api';
import { type Background, createBackground } from './background';
import { type Calls, createCalls } from './calls';
import type { Config } from './config';
import type { Sent } from './messenger';
import { type Replies, createReplies } from './replies';
import type { Store } from './store';
import { type Texts, createTexts } from './texts';

export interface App {
  api: Api;
  calls: Calls;
  texts: Texts;
  replies: Replies;
  alerts: Alerts;
  background: Background & { idle(): Promise<void> };
  tick(): Promise<void>;
}

export function createApp(deps: {
  config: Config;
  store: Store;
  sent: Sent;
  now?: () => Date;
  fetcher?: typeof fetch;
  background?: Background & { idle(): Promise<void> };
  saveDeadlineMs?: number;
}): App {
  const { config, store, sent } = deps;
  const background = deps.background ?? createBackground();
  const clock = deps.now ? { now: deps.now } : {};
  const alerts = createAlerts({ store, config, background, ...(deps.fetcher && { fetcher: deps.fetcher }), ...clock });
  const texts = createTexts({ store, sent, config, ...clock });
  const calls = createCalls({ store, sent, config, texts, alerts, background, ...clock, ...(deps.saveDeadlineMs !== undefined && { saveDeadlineMs: deps.saveDeadlineMs }) });
  const replies = createReplies({ store, config, texts, alerts, ...clock });

  let ticking: Promise<void> | undefined;
  const run = async () => {
    for (const step of [() => calls.reconcile(), () => texts.recover(), () => texts.syncStatuses(), () => alerts.drain()]) {
      await step().catch((err: unknown) => console.error(`Background check failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  };

  const app: App = {
    api: createApi({ config, store, sent, calls, texts, replies, tick: () => app.tick(), ...clock }),
    calls,
    texts,
    replies,
    alerts,
    background,
    tick() {
      ticking ??= run().finally(() => {
        ticking = undefined;
      });
      return ticking;
    },
  };
  return app;
}
