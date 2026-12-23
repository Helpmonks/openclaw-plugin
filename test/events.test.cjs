const { it } = require('node:test');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const pluginModule = import('../index.js');

const types = ['email.received', 'email.reply.received', 'conversation.assigned', 'note.mentioned', 'reminder.due', 'conversation.status.changed', 'email.action.required'];
const mailbox = 'b'.repeat(24);
const conversation = 'c'.repeat(24);
const email = 'd'.repeat(24);
const signature = name => createHash('sha256').update(name).digest();
const eventCursor = name => 'e.' + signature(name).toString('hex').slice(0, 24) + '.' + signature(name).toString('base64url');
const checkpointCursor = name => 'c.' + Buffer.concat([signature(name), signature('checkpoint-' + name)]).toString('base64url');
const event = (name, type = 'email.received', extra = {}) => ({ id: eventCursor(name), type, mailbox_id: mailbox, conversation_id: conversation, created_at: '2026-12-22T04:56:00.000Z', email_id: email, ...extra, subject: 'ignored content' });
const frame = item => `id: ${item.id}\nevent: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`;
const checkpoint = name => `id: ${checkpointCursor(name)}\nevent: checkpoint\ndata: {}\n\n`;

const upgradeCheckpoint = (name, target) => checkpoint(name).replace('{}', JSON.stringify({ all_types_cursor: target }));

async function until(condition) {
	const deadline = Date.now() + 6000;
	while (!await condition()) {
		assert.ok(Date.now() < deadline, 'Timed out waiting for the listener');
		await sleep(10);
	}
}

async function fixture(t, respond, config = {}, accept = () => ({ runId: 'run' })) {
	const { default: plugin } = await pluginModule;
	const stateDir = await mkdtemp(join(tmpdir(), 'openclaw-plugin-'));
	const requests = [];
	const calls = [];
	const errors = [];
	const server = createServer((req, res) => {
		requests.push(req);
		res.setHeader('Content-Type', 'text/event-stream');
		if (new URL(req.url, 'http://localhost').searchParams.get('upgrade') === 'resume') res.setHeader('X-Helpmonks-Upgrade', 'resume');
		respond(res, requests.length);
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const tokenEnv = 'HELPMONKS_OPENCLAW_TEST_TOKEN';
	const old = process.env[tokenEnv];
	process.env[tokenEnv] = 'fake-token';
	const pluginConfig = { baseUrl: 'http://127.0.0.1:' + server.address().port, agentId: 'triage', tokenEnv, ...config };
	let service;
	plugin.register({
		pluginConfig,
		registerService: entry => { service = entry; },
		logger: { warn: message => errors.push(message) },
		runtime: { subagent: { run: async options => { calls.push(options); return accept(calls.length); } } },
	});
	t.after(async () => {
		await service.stop();
		server.close();
		server.closeAllConnections();
		if (old === undefined) delete process.env[tokenEnv];
		else process.env[tokenEnv] = old;
		await rm(stateDir, { recursive: true, force: true });
	});
	const start = () => service.start({ stateDir, config: { agents: { entries: { triage: {} } } } });
	const directory = join(stateDir, 'plugins', plugin.id);
	async function state(cursor) {
		for (const name of await readdir(directory)) {
			if (!name.endsWith('.json')) continue;
			const saved = JSON.parse(await readFile(join(directory, name), 'utf8'));
			if (!cursor || saved.cursor === cursor) return saved;
		}
	}
	async function seed(selection, saved) {
		const url = new URL('/api/v1/events/stream', pluginConfig.baseUrl);
		url.searchParams.set('types', [...selection].sort().join(','));
		const scope = createHash('sha256').update(JSON.stringify([url.href, pluginConfig.agentId, pluginConfig.tokenEnv])).digest('hex');
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, scope + '.json'), JSON.stringify({ inbound: null, pending: null, recovered: null, ...saved }));
	}
	return { start, service, directory, pluginConfig, requests, calls, errors, state, seed };
}

it('uses the package name as the plugin and service ID', async t => {
	const { default: plugin } = await pluginModule;
	const { service } = await fixture(t, () => {});
	assert.equal(require('../package.json').name, '@helpmonks/openclaw-plugin');
	assert.equal(plugin.id, 'openclaw-plugin');
	assert.equal(require('../openclaw.plugin.json').id, plugin.id);
	assert.equal(service.id, plugin.id);
});

it('moves legacy checkpoints and preserves the pending session across a failed retry and restart', async t => {
	const pending = event('legacy');
	const next = event('next');
	const { directory, seed, calls, start, errors, service, requests, state } = await fixture(t, res => {
		res.write(frame(pending) + frame(next));
	}, {}, n => n === 1 ? {} : { runId: 'accepted' });
	await seed(types, { cursor: checkpointCursor('legacy'), pending });
	await rename(directory, join(directory, '..', 'helpmonks-events'));
	await start();
	await until(() => errors.length);
	await service.stop();
	await start();
	await until(async () => (await state()).cursor === next.id);
	assert.deepEqual(requests.map(r => r.headers['last-event-id']), [checkpointCursor('legacy'), checkpointCursor('legacy')]);
	const original = 'helpmonks-events-' + signature(pending.id).toString('hex');
	assert.deepEqual(calls.map(c => c.idempotencyKey), [original, original, 'openclaw-plugin-' + signature(next.id).toString('hex')]);
});

it('refuses to overwrite a different checkpoint during migration', async t => {
	const { directory, start, seed, state, requests } = await fixture(t, () => {});
	await seed(types, { cursor: checkpointCursor('old') });
	await rename(directory, join(directory, '..', 'helpmonks-events'));
	await seed(types, { cursor: checkpointCursor('new') });
	await assert.rejects(start(), /Check both directories/);
	assert.equal((await state()).cursor, checkpointCursor('new'));
	assert.equal(requests.length, 0);
});

it('subscribes to all seven events by default and passes only routing metadata', async t => {
	const schema = require('../openclaw.plugin.json').configSchema.properties.types;
	assert.deepEqual(schema.default, types);
	assert.deepEqual(schema.items.enum, types);
	const items = types.map((type, index) => event('cursor-' + index, type, { email_id: index.toString().repeat(24) }));
	items[3].note_id = 'f'.repeat(24);
	items[4].reminder_id = '1'.repeat(24);
	const { start, calls, requests, errors, state } = await fixture(t, res => {
		res.write(checkpoint('start') + ': heartbeat\r\n\r\nid: ' + items[0].id + '\r');
		setImmediate(() => res.write('\nevent: ' + items[0].type + '\r\ndata: ' + JSON.stringify(items[0]) + '\r\n\r\n' + items.map(frame).join('') + checkpoint('heartbeat')));
	}, { mailboxes: [mailbox] });
	await start();
	await until(async () => (await state())?.cursor === checkpointCursor('heartbeat'));
	const url = new URL(requests[0].url, 'http://localhost');
	assert.equal(url.pathname, '/api/v1/events/stream');
	assert.equal(url.searchParams.get('mailboxes'), mailbox);
	assert.deepEqual(url.searchParams.get('types').split(','), [...types].sort());
	assert.equal(requests[0].headers.authorization, 'Bearer fake-token');
	assert.equal(requests[0].headers['last-event-id'], undefined);
	assert.equal(calls.length, 7);
	assert.equal(new Set(calls.map(call => call.idempotencyKey)).size, 7);
	for (const [index, call] of calls.entries()) {
		assert.match(call.sessionKey, /^agent:triage:subagent:openclaw-plugin-[a-f0-9]{64}$/);
		assert.equal(call.deliver, false);
		assert.ok(call.message.includes('get_conversation tool with ' + JSON.stringify({ id: conversation })));
		assert.ok(call.message.includes(JSON.stringify(items[index].type)));
		assert.match(call.extraSystemPrompt, /Never send/);
	}
	assert.doesNotMatch(JSON.stringify([calls, errors, await state()]), /ignored content|fake-token/);
});

it('honors an explicit selection and never dispatches a disabled type', async t => {
	const { start, calls, requests, errors, pluginConfig } = await fixture(t, res => {
		res.write(checkpoint('start') + frame(event('mention', 'note.mentioned')) + frame(event('disabled', 'reminder.due')));
	});
	for (const invalid of [[], ['unknown'], ['note.mentioned', 'note.mentioned']]) {
		pluginConfig.types = invalid;
		await assert.rejects(start(), /Invalid Helpmonks OpenClaw plugin types/);
	}
	assert.equal(requests.length, 0);
	pluginConfig.types = ['note.mentioned', 'conversation.assigned'];
	await start();
	await until(() => errors.some(error => error.includes('out-of-scope')));
	assert.equal(new URL(requests[0].url, 'http://localhost').searchParams.get('types'), 'conversation.assigned,note.mentioned');
	assert.equal(calls.length, 1);
	assert.match(calls[0].message, /note\.mentioned/);
});

it('keeps the received/reply deduplication marker across checkpoints and restarts', async t => {
	const received = event('cursor_received');
	const reply = event('cursor_reply', 'email.reply.received');
	const newReply = event('cursor_new_reply', 'email.reply.received', { email_id: '6'.repeat(24) });
	const { start, service, calls, requests, state } = await fixture(t, (res, n) => {
		res.write(n === 1 ? checkpoint('start') + frame(received) + checkpoint('between') : frame(reply) + frame(newReply));
	});
	await start();
	await until(async () => (await state())?.cursor === checkpointCursor('between'));
	await service.stop();
	await start();
	await until(async () => (await state())?.cursor === newReply.id);
	assert.equal(requests[1].headers['last-event-id'], checkpointCursor('between'));
	assert.equal(calls.length, 2);
	assert.ok(calls[1].message.includes(newReply.email_id));
});

it('replays the pending event from the previous cursor, then stops on HTTP 410', async t => {
	const item = event('cursor_pending');
	const { start, service, calls, errors, requests, state } = await fixture(t, (res, n) => {
		if (n === 1) return res.write(checkpoint('start') + frame(item));
		if (n === 2) return res.write(frame(item));
		res.writeHead(410).end('ignored content');
	}, { types: ['email.received'] }, n => n === 1 ? {} : { runId: 'accepted' });
	await start();
	await until(() => errors.length);
	await service.stop();
	assert.equal(requests[0].url, '/api/v1/events/stream?types=email.received');
	assert.equal((await state()).pending.id, item.id);
	assert.equal((await state()).cursor, checkpointCursor('start'));
	await start();
	await until(async () => (await state()).cursor === item.id);
	await service.stop();
	assert.equal(requests[1].headers['last-event-id'], checkpointCursor('start'));
	assert.equal(calls[0].idempotencyKey, calls[1].idempotencyKey);
	await start();
	await until(() => errors.some(error => error.includes('410')));
	assert.equal(requests[2].headers['last-event-id'], item.id);
	assert.equal(calls.length, 2);
	assert.doesNotMatch(errors.join(), /ignored content|fake-token/);
});

it('retries pending mail under the original filter before switching to all seven without a gap', async t => {
	const pending = event('pending');
	const queued = event('queued', 'email.received', { email_id: '2'.repeat(24) });
	const live = event('live', 'email.received', { email_id: '3'.repeat(24) });
	const boundary = checkpointCursor('all');
	const { start, service, calls, errors, requests, pluginConfig, state } = await fixture(t, (res, n) => {
		if (n === 1) return res.write(checkpoint('old') + frame(pending));
		if (n <= 3) return res.end(frame(pending) + frame(queued) + upgradeCheckpoint('caught-up', boundary));
		if (n > 4) return res.write(checkpoint('restart'));
		res.write(frame(live) + frame({ ...live, type: 'email.reply.received', id: eventCursor('reply') }) + checkpoint('finished'));
	}, { types: ['email.received'], mailboxes: [mailbox] }, n => n < 3 ? {} : { runId: 'accepted' });
	await start();
	await until(() => errors.length === 1);
	await service.stop();
	assert.equal((await state()).pending.id, pending.id);
	delete pluginConfig.types;
	await start();
	await until(() => errors.length === 2);
	await service.stop();
	assert.equal((await state()).pending.id, pending.id);
	assert.equal(requests.length, 2);
	await start();
	await until(() => calls.length === 5);
	await until(async () => (await state(checkpointCursor('finished')))?.cursor === checkpointCursor('finished'));
	await service.stop();
	for (const request of requests.slice(1, 3)) {
		const url = new URL(request.url, 'http://localhost');
		assert.equal(url.searchParams.get('types'), 'email.received');
		assert.equal(url.searchParams.get('upgrade'), 'all');
		assert.equal(url.searchParams.get('mailboxes'), mailbox);
		assert.equal(request.headers['last-event-id'], checkpointCursor('old'));
	}
	assert.equal(new Set(calls.slice(0, 3).map(call => call.idempotencyKey)).size, 1);
	assert.deepEqual(calls.map(call => JSON.parse(call.message.split('\nEvent: ')[1]).id), [pending.id, pending.id, pending.id, queued.id, live.id]);
	assert.equal(requests[3].headers['last-event-id'], boundary);
	assert.deepEqual(new URL(requests[3].url, 'http://localhost').searchParams.get('types').split(','), [...types].sort());
	await start();
	await until(() => requests.length === 5);
	assert.equal(requests[4].headers['last-event-id'], checkpointCursor('finished'));
	assert.equal(errors.length, 2);
});

it('drains every queued email through the intermediate checkpoint across restarts and a failed retry', async t => {
	const first = event('queued-a');
	const second = event('queued-b', 'email.received', { email_id: '2'.repeat(24) });
	const third = event('queued-c', 'email.received', { email_id: '3'.repeat(24) });
	const live = event('live', 'conversation.assigned');
	const boundary = checkpointCursor('intermediate');
	const { start, service, pluginConfig, requests, calls, errors, state } = await fixture(t, (res, n) => {
		if (n === 1) return res.write(checkpoint('intermediate'));
		if (n === 2) return res.write(checkpoint('old') + frame(first));
		if (n === 3) return res.write(frame(first));
		if (n === 4) return res.write(frame(second));
		if (n === 5) return res.write(frame(second) + frame(third));
		if (n === 6) return res.end(upgradeCheckpoint('caught-up', boundary));
		if (n === 7) return res.write(frame(live) + checkpoint('resumed'));
		res.write(checkpoint('done'));
	}, {}, n => n === 1 || n === 3 ? {} : { runId: 'accepted' });
	// Recreate the two files left by the intermediate release.
	await start();
	await until(() => state(boundary));
	await service.stop();
	pluginConfig.types = ['email.received'];
	await start();
	await until(() => errors.length);
	await service.stop();
	delete pluginConfig.types;
	await start();
	await until(() => state(first.id));
	await service.stop();
	await start();
	await until(() => errors.length === 2);
	await service.stop();
	assert.equal((await state(first.id)).pending?.id, second.id);
	await start();
	await until(() => state(third.id));
	await service.stop();
	await start();
	await until(() => state(checkpointCursor('resumed')));
	await service.stop();
	await start();
	await until(() => state(checkpointCursor('done')));
	assert.deepEqual(requests.slice(2).map(req => req.headers['last-event-id']), [checkpointCursor('old'), first.id, first.id, third.id, boundary, checkpointCursor('resumed')]);
	assert.deepEqual(requests.slice(2, 6).map(req => new URL(req.url, 'http://localhost').searchParams.get('pending')), [first.id, null, second.id, null]);
	for (const req of requests.slice(2, 6)) {
		const url = new URL(req.url, 'http://localhost');
		assert.equal(url.searchParams.get('upgrade'), 'resume');
		assert.equal(url.searchParams.get('until'), boundary);
	}
	assert.deepEqual(calls.map(call => JSON.parse(call.message.split('\nEvent: ')[1]).id), [first.id, first.id, second.id, second.id, third.id, live.id]);
	assert.equal(calls[0].idempotencyKey, calls[1].idempotencyKey);
	assert.equal(calls[2].idempotencyKey, calls[3].idempotencyKey);
});

it('recovers a stranded email without overwriting an existing seven-event cursor', async t => {
	const pending = event('stranded');
	const { start, service, pluginConfig, requests, calls, errors, state } = await fixture(t, (res, n) => {
		if (n === 1) return res.write(checkpoint('existing'));
		if (n === 2) return res.write(checkpoint('old') + frame(pending));
		if (n === 3) return res.write(frame(pending) + upgradeCheckpoint('recovered', checkpointCursor('existing')));
		if (n === 4) return res.write(frame(event('other', 'conversation.assigned')));
		res.write(frame(event('same-email-new-filter')) + frame(event('same-reply', 'email.reply.received')) + checkpoint('resumed'));
	}, {}, n => n === 1 ? {} : { runId: 'accepted' });
	await start();
	await until(async () => await state(checkpointCursor('existing')));
	await service.stop();
	pluginConfig.types = ['email.received'];
	await start();
	await until(() => errors.length);
	await service.stop();
	delete pluginConfig.types;
	await start();
	await until(() => state(eventCursor('other')));
	await service.stop();
	await start();
	await until(() => state(checkpointCursor('resumed')));
	assert.equal(calls.length, 3);
	assert.equal(calls[0].idempotencyKey, calls[1].idempotencyKey);
	assert.match(calls[2].message, /conversation.assigned/);
	assert.equal(requests[2].headers['last-event-id'], checkpointCursor('old'));
	assert.equal(new URL(requests[2].url, 'http://localhost').searchParams.get('pending'), pending.id);
	assert.equal(requests[3].headers['last-event-id'], checkpointCursor('existing'));
	assert.equal((await state(checkpointCursor('recovered'))).pending, null);
	assert.equal(errors.length, 1);
});

it('warns once about an older gap even when a newer delivery fails again before restart', async t => {
	const boundary = checkpointCursor('all');
	const pending = event('newer');
	const { start, service, seed, state, requests, calls, errors } = await fixture(t, (res, n) => {
		if (n <= 2) return res.end(frame(pending) + upgradeCheckpoint('recovered', boundary));
		res.write(checkpoint('resumed'));
	}, {}, n => n === 1 ? {} : { runId: 'accepted' });
	await seed(types, { cursor: boundary });
	await seed(['email.received'], { cursor: checkpointCursor('past-skipped-mail'), pending });
	await start();
	await until(() => errors.some(message => message.includes('did not accept')));
	await service.stop();
	assert.match(errors[0], /may have skipped queued emails/);
	assert.equal((await state(checkpointCursor('past-skipped-mail'))).pending.id, pending.id);
	await start();
	await until(() => state(checkpointCursor('resumed')));
	assert.equal(errors.length, 2);
	assert.equal(calls.length, 2);
	assert.equal(calls[0].idempotencyKey, calls[1].idempotencyKey);
	assert.equal(new URL(requests[1].url, 'http://localhost').searchParams.get('pending'), pending.id);
	assert.equal(requests[2].headers['last-event-id'], boundary);
});

it('recovers unfinished deliveries and warns once when an older checkpoint could have skipped queued emails', async t => {
	const boundary = checkpointCursor('advanced');
	const queued = event('queued-after-first');
	const { start, service, pluginConfig, seed, requests, calls, state, errors } = await fixture(t, (res, n) => {
		if (n === 1) return res.write(frame(queued) + upgradeCheckpoint('end', boundary));
		if (n === 3) res.write(frame(event('live', 'conversation.assigned')));
		if (n === 5) res.write(frame(event('new-arrival')));
		res.write(checkpoint('healthy-' + n));
	});
	await seed(types, { cursor: boundary });
	await seed(['email.received'], { cursor: eventCursor('first-accepted') });
	await start();
	await until(() => state(checkpointCursor('healthy-2')));
	await service.stop();
	assert.equal(requests[0].headers['last-event-id'], eventCursor('first-accepted'));
	assert.equal(requests[1].headers['last-event-id'], boundary);
	assert.equal(calls.length, 1);
	assert.deepEqual(errors, []);
	// An unavailable pending email could make the old plugin checkpoint past the rest of the queue.
	const ambiguous = checkpointCursor('past-queued-mail');
	await seed(['email.received'], { cursor: ambiguous });
	await start();
	await until(() => state(checkpointCursor('healthy-3')));
	await service.stop();
	assert.equal(requests[2].headers['last-event-id'], checkpointCursor('healthy-2'));
	assert.equal(calls.length, 2);
	assert.match(calls[1].message, /conversation.assigned/);
	assert.equal((await state(ambiguous)).upgraded, true);
	await start();
	await until(() => state(checkpointCursor('healthy-4')));
	assert.equal(requests[3].headers['last-event-id'], checkpointCursor('healthy-3'));
	assert.equal(errors.length, 1);
	assert.match(errors[0], /may have skipped queued emails.*email_id.*agent.*sessions/i);
	assert.ok(!errors[0].includes(ambiguous) && !errors[0].includes('fake-token'));
	await service.stop();

	// An email-only restart must not erase the evidence before all seven events are enabled.
	await seed(['email.received'], { cursor: ambiguous });
	pluginConfig.types = ['email.received'];
	await start();
	await until(() => state(checkpointCursor('healthy-5')));
	await service.stop();
	delete pluginConfig.types;
	await start();
	await until(() => state(checkpointCursor('healthy-6')));
	assert.equal(requests[5].headers['last-event-id'], checkpointCursor('healthy-4'));
	assert.deepEqual(errors, [errors[0], errors[0]]);
});

it('does not warn when switching between subscriptions created by the current plugin', async t => {
	const { start, service, pluginConfig, requests, errors, state } = await fixture(t, (res, n) => {
		res.write(checkpoint('current-' + n));
	});
	await start();
	await until(() => state(checkpointCursor('current-1')));
	await service.stop();
	pluginConfig.types = ['email.received'];
	await start();
	await until(() => state(checkpointCursor('current-2')));
	await service.stop();
	delete pluginConfig.types;
	await start();
	await until(() => state(checkpointCursor('current-3')));
	assert.equal(requests[2].headers['last-event-id'], checkpointCursor('current-1'));
	assert.deepEqual(errors, []);
});

it('keeps the old pending mail and stops on an expired upgrade cursor', async t => {
	const pending = event('expired');
	const { start, service, pluginConfig, requests, calls, errors, state } = await fixture(t, (res, n) => {
		if (n === 1) return res.write(checkpoint('old') + frame(pending));
		res.writeHead(410).end();
	}, { types: ['email.received'] }, () => ({}));
	await start();
	await until(() => errors.length);
	await service.stop();
	pluginConfig.types = types;
	await start();
	await until(() => errors.some(message => message.includes('410')));
	await service.stop();
	assert.equal(requests.length, 2);
	assert.equal(requests[1].headers['last-event-id'], checkpointCursor('old'));
	assert.equal((await state()).pending.id, pending.id);
	assert.equal(calls.length, 1);
});

it('discards a pending event the server skipped and handles the subsequent event', async t => {
	const inaccessible = event('inaccessible');
	const next = event('next', 'email.received', { email_id: 'e'.repeat(24) });
	const { start, service, calls, errors, requests, state } = await fixture(t, (res, n) => {
		res.write(n === 1 ? checkpoint('start') + frame(inaccessible) : checkpoint('advanced') + frame(next));
	}, {}, n => n === 1 ? {} : { runId: 'accepted' });
	await start();
	await until(() => errors.length);
	await service.stop();
	await start();
	await until(async () => (await state())?.cursor === next.id);
	assert.equal(requests[1].headers['last-event-id'], checkpointCursor('start'));
	assert.equal(calls.length, 2);
	assert.ok(calls[1].message.includes(next.email_id));
	assert.equal((await state()).pending, null);
});

it('rejects invalid configuration, mailbox mismatch and revoked access without dispatch', async t => {
	const { start, service, pluginConfig, calls, errors, requests } = await fixture(t, (res, n) => {
		if (n === 1) return res.write(checkpoint('start') + frame(event('wrong_mailbox')));
		res.writeHead(403).end('ignored content');
	}, { mailboxes: ['e'.repeat(24)] });
	const origin = pluginConfig.baseUrl;
	for (const invalid of ['http://example.org', 'https://host/path', 'https://name:password@host']) {
		pluginConfig.baseUrl = invalid;
		await assert.rejects(start(), /origin/);
	}
	assert.equal(requests.length, 0);
	pluginConfig.baseUrl = origin;
	await start();
	await until(() => errors.length);
	await service.stop();
	await start();
	await until(() => errors.some(error => error.includes('403')));
	assert.equal(calls.length, 0);
	assert.doesNotMatch(errors.join(), /ignored content|fake-token/);
});

it('retries a stalled Gateway handoff with the same key after the connection deadline', async t => {
	const schedule = globalThis.setTimeout;
	let timeout;
	t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
		if (ms === 45000) timeout = callback;
		return schedule(callback, ms, ...args);
	});
	const item = event('cursor_stalled');
	const { start, calls, requests, state } = await fixture(t, (res, n) => {
		res.write((n === 1 ? checkpoint('start') : '') + frame(item));
	}, {}, n => n === 1 ? new Promise(() => {}) : { runId: 'retry' });
	await start();
	await until(() => calls.length === 1);
	timeout();
	await until(async () => (await state()).cursor === item.id);
	assert.equal(requests[1].headers['last-event-id'], checkpointCursor('start'));
	assert.equal(calls[1].idempotencyKey, calls[0].idempotencyKey);
});

it('stops if a pending event is replayed with different routing metadata', async t => {
	const item = event('cursor_pending');
	const { start, service, calls, errors, state } = await fixture(t, (res, n) => {
		res.write(n === 1 ? checkpoint('start') + frame(item) : frame({ ...item, conversation_id: 'e'.repeat(24) }));
	}, {}, () => ({}));
	await start();
	await until(() => errors.length);
	await service.stop();
	await start();
	await until(() => errors.some(error => error.includes('Invalid or out-of-scope')));
	assert.equal(calls.length, 1);
	assert.equal((await state()).cursor, checkpointCursor('start'));
	assert.equal((await state()).pending.conversation_id, conversation);
});
