'use strict';

// Exercises the bot with the real grammY Bot, without network access:
// outgoing Bot API calls are captured by an API transformer
// (https://grammy.dev/advanced/transformers) and updates are fed with
// bot.handleUpdate().

const test = require('node:test');
const assert = require('node:assert');

const FAKE_TOKEN = `123456789:${'A'.repeat(35)}`;
process.env.BOT_TOKEN_CODE = FAKE_TOKEN;
process.env.NODE_ENV = 'test';

const BotManager = require('../src/bot/BotManager');
const Constants = require('../src/utils/Constants');

const BOT_INFO = {
    id: 123456789,
    is_bot: true,
    first_name: 'LexicalGem',
    username: 'LexicalGemBot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
};

async function createManager() {
    const manager = new BotManager({ botToken: FAKE_TOKEN, botOptions: { polling: false } });
    assert.strictEqual(await manager.initialize(), true);
    manager.bot.botInfo = BOT_INFO;
    const calls = [];
    manager.bot.api.config.use(async (prev, method, payload) => {
        calls.push({ method, payload });
        return {
            ok: true,
            result: {
                message_id: calls.length,
                date: 0,
                chat: { id: payload.chat_id, type: 'private' },
                text: payload.text,
            },
        };
    });
    return { manager, calls };
}

let updateId = 1;
function textUpdate(text, { edited = false } = {}) {
    const message = {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 42, type: 'private', first_name: 'Ana' },
        from: { id: 42, is_bot: false, first_name: 'Ana', username: 'ana' },
        text,
    };
    if (text.startsWith('/')) {
        message.entities = [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }];
    }
    return { update_id: updateId++, [edited ? 'edited_message' : 'message']: message };
}

test('/start replies with the welcome message in Markdown', async () => {
    const { manager, calls } = await createManager();
    await manager.start();
    await manager.bot.handleUpdate(textUpdate('/start'));
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].method, 'sendMessage');
    assert.strictEqual(calls[0].payload.chat_id, 42);
    assert.strictEqual(calls[0].payload.text, Constants.MESSAGES.WELCOME);
    assert.strictEqual(calls[0].payload.parse_mode, 'Markdown');
    assert.strictEqual(manager.getStats().totalMessages, 1);
    await manager.stop();
});

test('commands addressed to the bot by username are handled', async () => {
    const { manager, calls } = await createManager();
    await manager.bot.handleUpdate(textUpdate('/help@LexicalGemBot'));
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].payload.text, Constants.MESSAGES.HELP);
});

test('every registered command sends exactly one reply', async () => {
    const { manager, calls } = await createManager();
    for (const command of Object.values(Constants.COMMANDS)) {
        const before = calls.length;
        await manager.bot.handleUpdate(textUpdate(command));
        assert.strictEqual(calls.length, before + 1, `${command} should send one message`);
        assert.strictEqual(calls.at(-1).method, 'sendMessage');
    }
});

test('unknown text gets the unknown-command reply', async () => {
    const { manager, calls } = await createManager();
    await manager.bot.handleUpdate(textUpdate('hello there'));
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].payload.text, Constants.MESSAGES.UNKNOWN_COMMAND);
    assert.strictEqual(manager.getStats().totalMessages, 1);
});

test('edited messages are ignored, as before', async () => {
    const { manager, calls } = await createManager();
    await manager.bot.handleUpdate(textUpdate('/start', { edited: true }));
    assert.strictEqual(calls.length, 0);
});

test('stop() is safe when polling was never started', async () => {
    const { manager } = await createManager();
    await manager.stop();
    assert.strictEqual(manager.getStats().isShuttingDown, true);
});
