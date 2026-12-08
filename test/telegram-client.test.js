const { test } = require('node:test');
const assert = require('node:assert/strict');

const TelegramClient = require('../src/bot/TelegramClient');

// Fake token in the Telegram format; never a real one.
const FAKE_TOKEN = `123456:${'A'.repeat(35)}`;

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), { status });
}

function waitFor(predicate, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
            if (predicate()) return resolve();
            if (Date.now() - start > timeoutMs) return reject(new Error('timeout waiting for condition'));
            setTimeout(tick, 10);
        };
        tick();
    });
}

test('sendMessage POSTs a urlencoded form to the Bot API URL', async () => {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url, init });
        return jsonResponse({ ok: true, result: { message_id: 1 } });
    };
    const bot = new TelegramClient(FAKE_TOKEN, { fetch });

    const result = await bot.sendMessage(42, 'hello *world*', { parse_mode: 'Markdown', reply_markup: { remove_keyboard: true } });

    assert.deepEqual(result, { message_id: 1 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `https://api.telegram.org/bot${FAKE_TOKEN}/sendMessage`);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
    const body = new URLSearchParams(calls[0].init.body.toString());
    assert.equal(body.get('chat_id'), '42');
    assert.equal(body.get('text'), 'hello *world*');
    assert.equal(body.get('parse_mode'), 'Markdown');
    assert.equal(body.get('reply_markup'), '{"remove_keyboard":true}');
});

test('errors keep node-telegram-bot-api codes (ETELEGRAM, EPARSE, EFATAL)', async () => {
    const telegramErr = new TelegramClient(FAKE_TOKEN, {
        fetch: async () => jsonResponse({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, 400)
    });
    await assert.rejects(telegramErr.sendMessage(1, 'x'), (err) => {
        assert.equal(err.code, 'ETELEGRAM');
        assert.equal(err.message, 'ETELEGRAM: 400 Bad Request: chat not found');
        assert.equal(err.response.statusCode, 400);
        return true;
    });

    const parseErr = new TelegramClient(FAKE_TOKEN, { fetch: async () => new Response('<html>', { status: 502 }) });
    await assert.rejects(parseErr.sendMessage(1, 'x'), { code: 'EPARSE' });

    const netErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const fatalErr = new TelegramClient(FAKE_TOKEN, { fetch: async () => { throw netErr; } });
    await assert.rejects(fatalErr.sendMessage(1, 'x'), { code: 'EFATAL', message: 'EFATAL: socket hang up' });

    const noToken = new TelegramClient('', { fetch: async () => assert.fail('must not call fetch') });
    await assert.rejects(noToken.sendMessage(1, 'x'), { code: 'EFATAL' });
});

test('polling dispatches message/onText, advances offset, reports polling_error and stops', async () => {
    const getUpdatesBodies = [];
    let call = 0;
    const fetch = async (url, init) => {
        assert.ok(url.endsWith('/getUpdates'));
        getUpdatesBodies.push(new URLSearchParams(init.body.toString()));
        call++;
        if (call === 1) {
            return jsonResponse({ ok: true, result: [{ update_id: 7, message: { message_id: 1, chat: { id: 5 }, text: '/word extra' } }] });
        }
        if (call === 2) {
            return jsonResponse({ ok: false, error_code: 502, description: 'Bad Gateway' }, 502);
        }
        return jsonResponse({ ok: true, result: [] });
    };

    const bot = new TelegramClient(FAKE_TOKEN, { polling: { interval: 5 }, fetch });
    const messages = [];
    const matches = [];
    const pollingErrors = [];
    bot.on('message', (msg) => messages.push(msg));
    bot.on('polling_error', (err) => pollingErrors.push(err));
    bot.onText(/^\/word(?:\s+.+)?$/, (msg, match) => matches.push(match[0]));
    bot.onText(/^\/start$/, () => assert.fail('must not match'));

    await waitFor(() => call >= 3);
    await bot.stopPolling();
    const callsAtStop = call;

    assert.equal(messages.length, 1);
    assert.deepEqual(matches, ['/word extra']);
    assert.equal(pollingErrors.length, 1);
    assert.equal(pollingErrors[0].code, 'ETELEGRAM');
    assert.equal(getUpdatesBodies[0].get('offset'), '0');
    assert.equal(getUpdatesBodies[0].get('timeout'), '10');
    assert.equal(getUpdatesBodies[1].get('offset'), '8');
    assert.equal(bot.isPolling(), false);

    await new Promise((r) => setTimeout(r, 50));
    assert.equal(call, callsAtStop, 'no more requests after stopPolling');
});

test('409 on getUpdates removes the webhook and retries', async () => {
    const methods = [];
    let first = true;
    const fetch = async (url) => {
        const method = url.split('/').pop();
        methods.push(method);
        if (method === 'getUpdates' && first) {
            first = false;
            return jsonResponse({ ok: false, error_code: 409, description: 'Conflict' }, 409);
        }
        return jsonResponse({ ok: true, result: method === 'getUpdates' ? [] : true });
    };
    const bot = new TelegramClient(FAKE_TOKEN, { polling: { interval: 5 }, fetch });
    bot.on('polling_error', () => assert.fail('409 must be handled'));
    await waitFor(() => methods.length >= 3);
    await bot.stopPolling();
    assert.deepEqual(methods.slice(0, 3), ['getUpdates', 'setWebHook', 'getUpdates']);
});

test('smoke: BotManager boots with a fake token and answers /start via mocked fetch', async () => {
    const originalFetch = globalThis.fetch;
    const originalToken = process.env.BOT_TOKEN_CODE;
    const sent = [];
    let polls = 0;
    globalThis.fetch = async (url, init) => {
        const method = url.split('/').pop();
        const body = new URLSearchParams(init.body.toString());
        if (method === 'getUpdates') {
            polls++;
            const result = polls === 1
                ? [{ update_id: 1, message: { message_id: 1, from: { id: 99, first_name: 'Test' }, chat: { id: 99, type: 'private' }, date: 0, text: '/start' } }]
                : [];
            return jsonResponse({ ok: true, result });
        }
        if (method === 'sendMessage') {
            sent.push({ chatId: body.get('chat_id'), text: body.get('text'), parseMode: body.get('parse_mode') });
            return jsonResponse({ ok: true, result: { message_id: 2 } });
        }
        throw new Error(`unexpected method ${method}`);
    };
    process.env.BOT_TOKEN_CODE = FAKE_TOKEN;

    try {
        const BotManager = require('../src/bot/BotManager');
        const manager = new BotManager({ botToken: FAKE_TOKEN, botOptions: { polling: true } });
        assert.equal(await manager.initialize(), true);
        await waitFor(() => sent.length >= 1, 5000);
        await manager.stop();

        assert.equal(sent[0].chatId, '99');
        assert.equal(sent[0].parseMode, 'Markdown');
        assert.ok(sent[0].text.length > 0);
    } finally {
        globalThis.fetch = originalFetch;
        if (originalToken === undefined) delete process.env.BOT_TOKEN_CODE;
        else process.env.BOT_TOKEN_CODE = originalToken;
    }
});
