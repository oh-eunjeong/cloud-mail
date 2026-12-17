import { env, SELF } from 'cloudflare:test';
import { afterEach, expect, it } from 'vitest';
import KvConst from '../src/const/kv-const';
import r2Service from '../src/service/r2-service';
import settingService from '../src/service/setting-service';
import legacySchema from './fixtures/legacy-schema.sql?raw';

afterEach(async () => {
	const tables = ['account', 'attachments', 'email', 'oauth', 'perm', 'reg_key',
		'role', 'role_perm', 'setting', 'star', 'user', 'verify_record'];
	await env.db.batch(tables.map((table) => env.db.prepare(`DROP TABLE IF EXISTS ${table}`)));
	await env.kv.delete(KvConst.SETTING);
});

async function installLegacyFixture() {
	const statements = legacySchema.split(';').map((sql) => sql.trim()).filter(Boolean);
	await env.db.batch(statements.map((sql) => env.db.prepare(sql)));
	await env.db.prepare(`INSERT INTO setting (
		register, receive, add_email, many_email, title, auto_refresh_time,
		register_verify, add_email_verify, r2_domain
	) VALUES (0, 0, 0, 0, 'Legacy fixture', 7, 1, 1, 'https://storage.test')`).run();
}

async function readWebsiteSettings() {
	const response = await SELF.fetch('https://example.test/api/setting/websiteConfig', {
		headers: { Authorization: 'anonymous' },
	});
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body.code).toBe(200);
	return body.data;
}

it('keeps legacy settings authoritative across partial migrations and a cache miss', async () => {
	await installLegacyFixture();
	await env.db.batch([
		env.db.prepare('ALTER TABLE setting ADD COLUMN login_verify INTEGER NOT NULL DEFAULT 1'),
		env.db.prepare('ALTER TABLE setting ADD COLUMN auto_refresh INTEGER NOT NULL DEFAULT 1'),
		env.db.prepare("ALTER TABLE setting ADD COLUMN notice_title TEXT NOT NULL DEFAULT 'Existing notice'"),
		env.db.prepare('UPDATE setting SET login_verify = 2'),
		env.db.prepare("INSERT INTO email (account_id, user_id, subject) VALUES (1, 1, 'Legacy message')"),
	]);
	await env.kv.put(KvConst.SETTING, JSON.stringify({ autoRefreshTime: 7 }));

	expect(await readWebsiteSettings()).toMatchObject({
		title: 'Legacy fixture', noticeTitle: 'Existing notice',
		autoRefresh: 2, autoRefreshTime: 7, realtimeAvailable: false,
	});
	expect(await env.kv.get(KvConst.SETTING, 'json')).toMatchObject({
		autoRefreshTime: 7, r2Domain: 'https://storage.test',
		bucket: '', region: '', endpoint: '', s3AccessKey: '', s3SecretKey: '',
	});
	expect(await r2Service.storageType({ env })).toBe('R2');
	await env.r2.put('synthetic-legacy-attachment', 'owner attachment fixture');
	const attachment = await SELF.fetch('https://example.test/oss/synthetic-legacy-attachment');
	expect(attachment.status).toBe(200);
	expect(await attachment.text()).toBe('owner attachment fixture');

	await settingService.set({ env }, { autoRefresh: 2 });
	expect(await env.db.prepare('SELECT auto_refresh_time FROM setting').first('auto_refresh_time')).toBe(7);
	await settingService.set({ env }, { autoRefresh: 1 });
	expect(await readWebsiteSettings()).toMatchObject({ autoRefresh: 1, autoRefreshTime: 0 });
	await settingService.set({ env }, { autoRefresh: 2 });
	expect(await readWebsiteSettings()).toMatchObject({ autoRefresh: 2, autoRefreshTime: 20 });

	// Simulate the old build committing before its KV update becomes visible.
	await env.db.prepare('UPDATE setting SET auto_refresh_time = 15').run();
	expect(await readWebsiteSettings()).toMatchObject({ autoRefresh: 2, autoRefreshTime: 15 });
	await env.kv.delete(KvConst.SETTING);
	expect(await readWebsiteSettings()).toMatchObject({ autoRefresh: 2, autoRefreshTime: 15 });
	expect(await env.db.prepare('SELECT auto_refresh, login_verify, login_verify_count FROM setting').first())
		.toMatchObject({ auto_refresh: 1, login_verify: 2, login_verify_count: 1 });
	expect(await env.db.prepare('SELECT subject, unread FROM email').first())
		.toMatchObject({ subject: 'Legacy message', unread: 0 });
	expect(await env.db.prepare('SELECT COUNT(*) AS total FROM setting').first('total')).toBe(1);
});

it('backfills a previously renamed schema without reapplying the backfill', async () => {
	await installLegacyFixture();
	await env.db.batch([
		env.db.prepare('ALTER TABLE setting RENAME COLUMN auto_refresh_time TO auto_refresh'),
		env.db.prepare('UPDATE setting SET auto_refresh = 2'),
	]);
	expect(await readWebsiteSettings()).toMatchObject({ autoRefresh: 2, autoRefreshTime: 20 });
	await env.db.prepare('UPDATE setting SET auto_refresh_time = 5').run();
	await env.kv.delete(KvConst.SETTING);
	expect(await readWebsiteSettings()).toMatchObject({ autoRefresh: 2, autoRefreshTime: 5 });
});
