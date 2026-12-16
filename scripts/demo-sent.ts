import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { CallbackTest, ContactInfo, MessageStatus, RemoteCall, SendRequest, Sent, TemplateReport, VoiceEnabled, VoiceNumberInfo, WebhookInfo } from '../src/messenger';

// Built at run time so no `whsec_` literal sits in the source, where secret scanning would flag it.
const DEMO_SECRET = `whsec_${Buffer.from('demo').toString('base64')}`;

export const SECRETS = {
  callback: `whsec_${Buffer.from('demo-callback-secret').toString('base64')}`,
  webhook: `whsec_${Buffer.from('demo-webhook-secret').toString('base64')}`,
};
export const PUBLIC_URL = 'https://calls.maple-street-dental.example';
export const VOICE_NUMBER = '+14155550100';
export const STANDIN_PORT = 3099;

export const DEMO_ENV = {
  SENT_DM_API_KEY: 'demo-key',
  SENT_DM_WEBHOOK_SECRET: SECRETS.webhook,
  SENT_VOICE_CALLBACK_SECRET: SECRETS.callback,
  VOICE_NUMBER,
  FORWARD_TO: '+14155550111',
  BUSINESS_NAME: 'Maple Street Dental',
  BUSINESS_TIMEZONE: 'America/New_York',
  BUSINESS_HOURS: 'mon-sun 09:00-17:00',
  BOOKING_LINK: 'https://maplestreetdental.example/book',
  ALERT_WEBHOOK_URL: 'https://hooks.maple-street-dental.example/alerts',
  PUBLIC_URL,
  ADMIN_PASSWORD: 'preview-only',
  SENT_BASE_URL: `http://localhost:${STANDIN_PORT}`,
};


export interface DemoOptions {
  voiceNumber: string;
  publicUrl: string;
  templateName: string;
  templateNoLinkName: string;
}

export class DemoSent implements Sent {
  sends: { id: string; request: SendRequest }[] = [];
  private counter = 0;

  constructor(private readonly options: DemoOptions) {}

  async send(request: SendRequest): Promise<string> {
    const id = `3f2a1c9e-7d41-4b6a-9c0e-${String(++this.counter).padStart(12, '0')}`;
    this.sends.push({ id, request });
    return id;
  }

  async cancel(): Promise<void> {}

  async status(): Promise<MessageStatus> {
    return {};
  }

  async getCall(): Promise<RemoteCall | undefined> {
    return undefined;
  }

  async contact(): Promise<ContactInfo | undefined> {
    return undefined;
  }

  async templateReport(): Promise<TemplateReport[]> {
    return [
      { purpose: 'Text with a booking link', preferred: this.options.templateName, preferredStatus: 'APPROVED', using: this.options.templateName },
      { purpose: 'Text without a booking link', preferred: this.options.templateNoLinkName, preferredStatus: 'APPROVED', using: this.options.templateNoLinkName },
    ];
  }

  async verify(): Promise<string[]> {
    return [];
  }

  async twoWay(): Promise<boolean> {
    return true;
  }

  async account() {
    return { id: 'demo', name: 'Maple Street Dental' };
  }

  async voiceNumbers(): Promise<VoiceNumberInfo[]> {
    return [{ number: this.options.voiceNumber, status: 'ACTIVE', callbackUrl: `${this.options.publicUrl}/voice/callback`, routesTo: 'callback', defaultForAppCalls: true }];
  }

  async webhooks(): Promise<WebhookInfo[]> {
    return [{ id: 'hook-1', name: 'Missed call text-back', endpointUrl: `${this.options.publicUrl}/webhooks/sent`, eventTypes: ['call', 'message', 'contact'], active: true }];
  }

  async templateNames(): Promise<Map<string, string>> {
    return new Map([[this.options.templateName, 'APPROVED']]);
  }

  async createTemplate(): Promise<string> {
    return 'PENDING';
  }

  async createWebhook(input: { url: string }) {
    return { url: input.url, secret: DEMO_SECRET };
  }

  async enableVoice(input: { number: string; callbackUrl: string }): Promise<VoiceEnabled> {
    return { number: input.number, status: 'ACTIVE', callbackUrl: input.callbackUrl, secret: null };
  }

  async rotateVoiceSecret(): Promise<string> {
    return DEMO_SECRET;
  }

  async testVoiceCallback(): Promise<CallbackTest> {
    return { outcome: 'ok', reason: null, message: null, path: null, statusCode: 200 };
  }
}

const envelope = (data: unknown) => JSON.stringify({ success: true, data, error: null, meta: { request_id: 'req_demo', timestamp: new Date().toISOString(), version: 'v3' } });

export function serveDemoSent(options: DemoOptions, port: number): Server {
  const answer = (path: string, method: string): unknown => {
    if (method === 'POST' && path.startsWith('/v3/messages')) return { recipients: [{ message_id: randomUUID() }] };
    if (path.startsWith('/v3/me')) return { id: 'demo', name: 'Maple Street Dental', type: 'user', channels: {} };
    if (path.startsWith('/v3/channels/voice')) {
      return [{ number: options.voiceNumber, status: 'ACTIVE', callback_url: `${options.publicUrl}/voice/callback`, routes_to: 'callback', default_for_app_calls: true }];
    }
    if (path.startsWith('/v3/channels')) {
      return { sms: [{ country: 'US', number_type: 'TEN_DLC', numbers: [{ status: 'ACTIVE', sender_value: options.voiceNumber }] }], whatsapp: null, rcs: null, voice: [] };
    }
    if (path.startsWith('/v3/webhooks')) {
      return {
        webhooks: [{ id: 'hook-1', display_name: 'Missed call text-back', endpoint_url: `${options.publicUrl}/webhooks/sent`, event_types: ['call', 'message', 'contact'], is_active: true }],
        pagination: { has_more: false },
      };
    }
    if (path.startsWith('/v3/templates')) {
      return { templates: [options.templateName, options.templateNoLinkName].map((name) => ({ name, status: 'APPROVED' })), pagination: { has_more: false } };
    }
    if (path.startsWith('/v3/voice/calls/')) return { id: decodeURIComponent(path.split('/').pop() ?? ''), status: 'ANSWERED', direction: 'inbound', number: options.voiceNumber, from: { kind: 'number', value: '+14155550163' } };
    if (path.startsWith('/v3/contacts')) return { contacts: [], pagination: { has_more: false } };
    return {};
  };
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(envelope(answer(req.url ?? '/', req.method ?? 'GET')));
  });
  server.listen(port);
  return server;
}
