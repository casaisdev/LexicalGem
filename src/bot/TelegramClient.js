const EventEmitter = require('events');

/**
 * Minimal Telegram Bot API client built on the native `fetch` API.
 *
 * It replaces `node-telegram-bot-api` (which depended on the deprecated
 * `request` library) and implements only the subset this bot uses:
 * long polling, `on('message')`, `onText()`, `sendMessage()` and
 * `stopPolling()`. Requests, polling parameters and error shapes mirror
 * node-telegram-bot-api 0.66 so the rest of the code behaves the same.
 */

const DEFAULT_BASE_API_URL = 'https://api.telegram.org';
const DEFAULT_POLLING_INTERVAL = 300; // ms between getUpdates calls
const DEFAULT_POLLING_TIMEOUT = 10; // seconds, Telegram long-polling timeout
const ANOTHER_WEB_HOOK_USED = 409;

class BaseError extends Error {
    constructor(code, message) {
        super(`${code}: ${message}`);
        this.code = code;
    }

    toJSON() {
        return { code: this.code, message: this.message };
    }
}

class FatalError extends BaseError {
    constructor(data) {
        const error = typeof data === 'string' ? null : data;
        const message = error ? error.message : data;
        super('EFATAL', message);
        if (error) this.stack = error.stack;
    }
}

class ParseError extends BaseError {
    constructor(message, response) {
        super('EPARSE', message);
        this.response = response;
    }
}

class TelegramError extends BaseError {
    constructor(message, response) {
        super('ETELEGRAM', message);
        this.response = response;
    }
}

/**
 * Encode a form object as application/x-www-form-urlencoded, serialising
 * nested objects (e.g. reply_markup) as JSON like the Bot API expects.
 * @param {Object} form
 * @returns {URLSearchParams}
 */
function encodeForm(form) {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(form)) {
        if (value === undefined) continue;
        if (value === null) {
            body.append(key, '');
        } else if (typeof value === 'object') {
            body.append(key, JSON.stringify(value));
        } else {
            body.append(key, String(value));
        }
    }
    return body;
}

class TelegramClient extends EventEmitter {
    /**
     * @param {string} token - Bot token
     * @param {Object} [options]
     * @param {boolean|Object} [options.polling] - Enable long polling
     * @param {string} [options.baseApiUrl] - API base URL
     * @param {Function} [options.fetch] - fetch implementation (for tests)
     */
    constructor(token, options = {}) {
        super();
        this.token = token;
        this.options = { ...options };
        this.options.baseApiUrl = options.baseApiUrl || DEFAULT_BASE_API_URL;
        this._fetch = options.fetch || globalThis.fetch;
        this._textRegexpCallbacks = [];

        const pollingOptions = typeof options.polling === 'object' && options.polling !== null
            ? options.polling
            : {};
        this._pollingInterval = typeof pollingOptions.interval === 'number'
            ? pollingOptions.interval
            : DEFAULT_POLLING_INTERVAL;
        const params = typeof pollingOptions.params === 'object' ? pollingOptions.params : {};
        this._pollingParams = {
            ...params,
            offset: typeof params.offset === 'number' ? params.offset : 0,
            timeout: typeof params.timeout === 'number' ? params.timeout : DEFAULT_POLLING_TIMEOUT
        };
        this._lastRequest = null;
        this._abort = false;
        this._pollingTimeout = null;

        if (options.polling) {
            const autoStart = pollingOptions.autoStart;
            if (typeof autoStart === 'undefined' || autoStart === true) {
                this.startPolling();
            }
        }
    }

    _buildURL(method) {
        return `${this.options.baseApiUrl}/bot${this.token}/${method}`;
    }

    /**
     * POST a Bot API method with a urlencoded form body.
     * @param {string} method
     * @param {Object} [form]
     * @returns {Promise<any>} - `result` field of the API response
     */
    async _request(method, form = {}) {
        if (!this.token) {
            throw new FatalError('Telegram Bot Token not provided!');
        }

        let response;
        let text;
        try {
            response = await this._fetch(this._buildURL(method), {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: encodeForm(form)
            });
            text = await response.text();
        } catch (error) {
            throw new FatalError(error);
        }

        const resp = { statusCode: response.status, body: text };
        let data;
        try {
            data = resp.body = JSON.parse(text);
        } catch (err) {
            throw new ParseError(`Error parsing response: ${text}`, resp);
        }

        if (data.ok) {
            return data.result;
        }

        throw new TelegramError(`${data.error_code} ${data.description}`, resp);
    }

    getUpdates(form = {}) {
        return this._request('getUpdates', form);
    }

    sendMessage(chatId, text, form = {}) {
        return this._request('sendMessage', { ...form, chat_id: chatId, text });
    }

    /**
     * Register a callback for text messages matching `regexp`.
     * Callback receives (message, match).
     */
    onText(regexp, callback) {
        this._textRegexpCallbacks.push({ regexp, callback });
    }

    /**
     * Dispatch a single update to listeners.
     * @param {Object} update
     */
    processUpdate(update) {
        const message = update.message;
        if (!message) return;

        this.emit('message', message, { type: message.text ? 'text' : undefined });

        if (message.text) {
            for (const reg of this._textRegexpCallbacks) {
                if (!(reg.regexp instanceof RegExp)) {
                    reg.regexp = new RegExp(reg.regexp);
                }
                const result = reg.regexp.exec(message.text);
                if (!result) continue;
                reg.regexp.lastIndex = 0;
                reg.callback(message, result);
            }
        }
    }

    isPolling() {
        return !!this._lastRequest;
    }

    startPolling() {
        if (this._lastRequest) {
            return Promise.resolve();
        }
        return this._polling();
    }

    /**
     * Stop polling after the in-flight getUpdates request completes.
     * @returns {Promise<void>}
     */
    stopPolling() {
        if (!this._lastRequest) {
            return Promise.resolve();
        }
        const lastRequest = this._lastRequest;
        this._lastRequest = null;
        clearTimeout(this._pollingTimeout);
        this._abort = true;
        return lastRequest.finally(() => {
            this._abort = false;
        });
    }

    _pollingError(error) {
        if (!this.listeners('polling_error').length) {
            console.error('error: [polling_error] %j', error); // eslint-disable-line no-console
            return;
        }
        this.emit('polling_error', error);
    }

    async _getUpdates() {
        try {
            return await this.getUpdates(this._pollingParams);
        } catch (err) {
            if (err.response && err.response.statusCode === ANOTHER_WEB_HOOK_USED) {
                // Polling and webhooks are mutually exclusive: drop the webhook and retry
                await this._request('setWebHook');
                return this.getUpdates(this._pollingParams);
            }
            throw err;
        }
    }

    _polling() {
        this._lastRequest = this._getUpdates()
            .then(updates => {
                updates.forEach(update => {
                    this._pollingParams.offset = update.update_id + 1;
                    this.processUpdate(update);
                });
            })
            .catch(err => this._pollingError(err))
            .finally(() => {
                if (!this._abort) {
                    this._pollingTimeout = setTimeout(() => this._polling(), this._pollingInterval);
                }
            });
        return this._lastRequest;
    }
}

TelegramClient.errors = { BaseError, FatalError, ParseError, TelegramError };

module.exports = TelegramClient;
