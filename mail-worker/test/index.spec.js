import { describe, expect, it } from 'vitest';
import { SELF } from 'cloudflare:test';

describe('Cloud Mail Worker', () => {
	it('requires a WebSocket upgrade on the realtime route', async () => {
		const response = await SELF.fetch('https://example.test/realtime');

		expect(response.status).toBe(426);
		expect(await response.text()).toBe('Expected WebSocket upgrade');
	});

	it('initializes and serves public settings for a single configured domain', async () => {
		const response = await SELF.fetch('https://example.test/api/setting/websiteConfig', {
			headers: { Authorization: 'anonymous' },
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			code: 200,
			data: { title: 'Cloud Mail', domainList: ['@cloud-mail.test'] },
		});
	});
});
