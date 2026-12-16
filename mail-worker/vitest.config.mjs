import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		cloudflareTest({
			main: './src/index.js',
			config: false,
			remoteBindings: false,
			miniflare: {
				compatibilityDate: '2025-06-04',
				compatibilityFlags: ['nodejs_compat'],
				bindings: { domain: 'cloud-mail.test' },
				d1Databases: ['db'],
				kvNamespaces: ['kv'],
				r2Buckets: ['r2'],
			},
		}),
	],
});
