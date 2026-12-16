import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWsClient } from '../src/websocket/client.js';

test('polls at the stored interval without opening WebSocket and stops when disabled', (t) => {
	const intervalCallbacks = new Map();
	const timeoutCallbacks = new Map();
	const events = new EventEmitter();
	const previous = new Map();
	let nextTimer = 0;
	let sessionToken = 'synthetic-session';
	let enabled = true;
	let pulls = 0;

	const stub = (name, value) => {
		previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, { configurable: true, value });
	};
	t.after(() => {
		for (const [name, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
	});
	stub('localStorage', { getItem: () => sessionToken });
	stub('document', { visibilityState: 'visible', addEventListener: events.on.bind(events) });
	stub('WebSocket', class { constructor() { assert.fail('WebSocket must be disabled'); } });
	stub('window', {
		addEventListener: events.on.bind(events),
		setInterval: (callback, delay) => {
			intervalCallbacks.set(++nextTimer, { callback, delay });
			return nextTimer;
		},
		clearInterval: (id) => intervalCallbacks.delete(id),
		setTimeout: (callback) => {
			timeoutCallbacks.set(++nextTimer, callback);
			return nextTimer;
		},
		clearTimeout: (id) => timeoutCallbacks.delete(id),
	});

	const client = createWsClient('inbox');
	client.start({
		isEnabled: () => enabled,
		realtimeAvailable: () => false,
		pollInterval: () => 7,
		onReconnect: () => { pulls += 1; },
	});
	assert.equal(intervalCallbacks.size, 1);
	const [{ callback, delay }] = intervalCallbacks.values();
	assert.equal(delay, 7000);
	callback();
	for (const pull of timeoutCallbacks.values()) pull();
	timeoutCallbacks.clear();
	assert.equal(pulls, 1);
	document.visibilityState = 'hidden';
	callback();
	assert.equal(timeoutCallbacks.size, 0);
	sessionToken = '';
	events.emit('storage');
	assert.equal(intervalCallbacks.size, 0);
	sessionToken = 'synthetic-session';
	events.emit('storage');
	assert.equal(intervalCallbacks.size, 1);
	enabled = false;
	client.sync();
	assert.equal(intervalCallbacks.size, 0);
	client.stop();
});
