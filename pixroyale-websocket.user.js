// ==UserScript==
// @name         PixRoyale WebSocket Console
// @namespace    local.pixroyale
// @version      1.6.0
// @description  WebSocket-консоль, ручная отправка JSON и обработка mini_captcha_round.
// @match        https://pr.pixroyale.fun/*
// @run-at       document-start
// @sandbox      raw
// @grant        none
// ==/UserScript==

(() => {
    'use strict';

    const NativeWS = window.WebSocket;
    const INSTALL_KEY = Symbol.for('local.pixroyale.websocketConsole');
    if (NativeWS[INSTALL_KEY]) return;

    const CONFIG = Object.freeze({
        socketOrigin: 'wss://pr.pixroyale.fun',
        socketPath: '/ws',
        logPackets: false,
        minDelayMs: 2000,
        maxDelayMs: 4000,
    });

    const PACKET = Object.freeze({
        magic: Object.freeze([0xf6, 0x94, 0xc3, 0x01]),
        seedOffset: 4,
        headerSize: 8,
        multiplier: 1664525,
        increment: 1013904223,
    });

    const GRID = Object.freeze({
        cell: 14, gap: 16, left: 23, top: 21,
        columns: 3, rows: 5, count: 5, threshold: 128,
    });

    const GLYPHS = new Map([
        ['010 101 111 101 101', 'А'],
        ['111 100 110 101 111', 'Б'],
        ['110 101 110 101 110', 'В'],
        ['111 100 100 100 100', 'Г'],
        ['010 101 101 111 101', 'Д'],
        ['111 100 110 100 111', 'Е'],
        ['101 101 010 101 101', 'ЖХ'],
        ['111 001 111 001 111', 'З3'],
        ['101 110 100 110 101', 'К'],
        ['101 111 101 101 101', 'М'],
        ['101 101 111 101 101', 'Н'],
        ['111 101 101 101 111', 'О0'],
        ['111 101 101 101 101', 'П'],
        ['111 101 111 100 100', 'Р'],
        ['111 100 100 100 111', 'С'],
        ['111 010 010 010 010', 'Т'],
        ['101 101 111 001 110', 'У'],
        ['010 111 101 111 010', 'Ф'],
        ['101 101 111 001 001', 'Ч4'],
        ['010 110 010 010 111', '1'],
        ['111 001 111 100 111', '2'],
        ['111 100 111 001 111', '5'],
        ['111 100 111 101 111', '6'],
        ['111 001 001 001 001', '7'],
        ['111 101 111 101 111', '8'],
        ['111 101 111 001 111', '9'],
    ]);

    const encoder = new TextEncoder();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const connections = new WeakMap();
    const openSockets = new Set();
    let nextId = 1;
    let roundWaiter = null;

    function log(connection, message, ...details) {
        console.log(`[PixRoyale #${connection.id}] ${message}`, ...details);
    }

    // --- Сетевой протокол ---

    // Seed хранится в big-endian, байты маски используются от младшего к старшему.
    function transform(bytes, seed) {
        for (let i = 0; i < bytes.length; i++) {
            if ((i & 3) === 0) {
                seed = (Math.imul(seed, PACKET.multiplier) + PACKET.increment) >>> 0;
            }
            bytes[i] ^= seed >>> ((i & 3) * 8);
        }
        return bytes;
    }

    function pack(message) {
        const body = encoder.encode(JSON.stringify(message));
        const packet = new Uint8Array(PACKET.headerSize + body.length);
        const seed = crypto.getRandomValues(new Uint32Array(1))[0];

        packet.set(PACKET.magic);
        new DataView(packet.buffer).setUint32(PACKET.seedOffset, seed, false);
        packet.set(body, PACKET.headerSize);
        transform(packet.subarray(PACKET.headerSize), seed);
        return packet;
    }

    async function decodeMessage(data) {
        try {
            if (typeof data === 'string') return JSON.parse(data);
            if (data instanceof Blob) data = await data.arrayBuffer();

            const bytes = ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                : data instanceof ArrayBuffer ? new Uint8Array(data) : null;

            if (!bytes || bytes.length <= PACKET.headerSize ||
                !PACKET.magic.every((byte, i) => bytes[i] === byte)) {
                return null;
            }

            const seed = new DataView(bytes.buffer, bytes.byteOffset, PACKET.headerSize)
                .getUint32(PACKET.seedOffset, false);
            // Копируем тело, чтобы не изменять данные игры.
            const body = transform(bytes.slice(PACKET.headerSize), seed);
            return JSON.parse(decoder.decode(body));
        } catch {
            // Неподдерживаемые пакеты не должны мешать работе игры.
            return null;
        }
    }

    // --- Распознавание символов ---

    function readGlyphPattern(pixels, width, originX) {
        const { cell, top, rows, columns, threshold } = GRID;
        const pattern = [];

        for (let row = 0; row < rows; row++) {
            const y = top + row * cell + cell / 2;
            let bits = '';

            for (let col = 0; col < columns; col++) {
                const x = originX + col * cell + cell / 2;
                const offset = 4 * (y * width + x);
                const brightness = (pixels[offset] + pixels[offset + 1] + pixels[offset + 2]) / 3;
                bits += brightness < threshold ? '1' : '0';
            }
            pattern.push(bits);
        }
        return pattern.join(' ');
    }

    async function readRoundGlyphs(imageDataUrl) {
        if (typeof imageDataUrl !== 'string' ||
            !/^data:image\/[\w.+-]+;base64,/i.test(imageDataUrl)) {
            throw new TypeError('Expected a base64 image data URL');
        }

        const image = new Image();
        image.src = imageDataUrl;
        await image.decode();

        const { cell, gap, left, top, columns, rows, count } = GRID;
        const width = left * 2 + count * columns * cell + (count - 1) * gap;
        const height = top * 2 + rows * cell;
        if (image.naturalWidth !== width || image.naturalHeight !== height) {
            throw new Error(`Expected ${width}×${height}, got ${image.naturalWidth}×${image.naturalHeight}`);
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D context is unavailable');

        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(image, 0, 0);
        const pixels = ctx.getImageData(0, 0, width, height).data;

        return Array.from({ length: count }, (_, i) => {
            const originX = left + i * (columns * cell + gap);
            return GLYPHS.get(readGlyphPattern(pixels, width, originX)) ?? '';
        });
    }

    function formatGlyphs(positions) {
        return positions.map(chars =>
            chars.length > 1 ? `[${[...chars].join('/')}]` : chars || '?'
        ).join('');
    }

    function findMatchingOptions(positions, options) {
        return options.filter(option =>
            typeof option?.label === 'string' &&
            option.label.length === positions.length &&
            positions.every((chars, i) => chars.includes(option.label[i]))
        );
    }

    // --- Отправка и очередь ответов ---

    function sendMessage(socket, message) {
        if (socket?.readyState !== NativeWS.OPEN) {
            throw new Error('Нет открытого WebSocket PixRoyale. Дождись подключения игры.');
        }
        socket.send(pack(message));
    }

    function getActiveSocket() {
        // Последнее открытое соединение; при закрытии используем оставшееся открытое.
        let active = null;
        for (const socket of openSockets) {
            if (socket.readyState === NativeWS.OPEN) active = socket;
        }
        return active;
    }

    function delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function randomDelay() {
        const { minDelayMs, maxDelayMs } = CONFIG;
        return minDelayMs + Math.floor(Math.random() * (maxDelayMs - minDelayMs + 1));
    }

    function enqueueAnswer(connection, captchaId, answerToken) {
        connection.readyToSubmit = connection.readyToSubmit
            .then(async () => {
                await delay(randomDelay());
                if (connection.socket.readyState !== NativeWS.OPEN) {
                    log(connection, 'mini_captcha_round submission skipped:', 'Connection closed');
                    return;
                }
                sendMessage(connection.socket, {
                    type: 'submit_mini_captcha',
                    payload: { captchaId, answerToken },
                });
            })
            .catch(error => log(connection, 'mini_captcha_round submission error:', error));
    }

    async function handleMiniRound(connection, payload) {
        const { captchaId, availableAt, expiresAt, imageDataUrl, options } = payload;
        const roundOptions = Array.isArray(options) ? options : [];
        notifyRound({ availableAt, expiresAt, optionCount: roundOptions.length });

        const positions = await readRoundGlyphs(imageDataUrl);
        const text = formatGlyphs(positions);
        log(connection, 'mini_captcha_round text:', text);

        const matches = findMatchingOptions(positions, roundOptions);
        if (matches.length !== 1) {
            if (matches.length > 1) {
                log(connection, 'mini_captcha_round ambiguous options:', matches);
            } else {
                log(connection, 'mini_captcha_round no matching option:', text);
            }
            return;
        }

        const [option] = matches;
        log(connection, 'mini_captcha_round option:', option);
        const answerToken = option.answerToken ?? option.token;
        if (typeof captchaId !== 'string' || !captchaId ||
            typeof answerToken !== 'string' || !answerToken) {
            log(connection, 'mini_captcha_round submission skipped:', 'Missing captchaId or answer token');
            return;
        }
        enqueueAnswer(connection, captchaId, answerToken);
    }

    // --- Публичный API ---

    function notifyRound(info) {
        const waiter = roundWaiter;
        roundWaiter = null;
        waiter?.resolve(info);
    }

    window.waitForMiniRound = function waitForMiniRound() {
        if (!roundWaiter) {
            let resolve;
            const promise = new Promise(done => { resolve = done; });
            roundWaiter = { promise, resolve };
        }
        return roundWaiter.promise;
    };

    window.prSend = function prSend(message) {
        const obj = typeof message === 'string' ? JSON.parse(message) : message;
        if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
            typeof obj.type !== 'string' || !obj.type.trim()) {
            throw new TypeError('Ожидается JSON-объект с непустым строковым полем type');
        }
        sendMessage(getActiveSocket(), obj);
    };

    // --- Перехват WebSocket ---

    async function onMessage(connection, data) {
        try {
            const message = await decodeMessage(data);
            if (message === null) return;
            if (CONFIG.logPackets) log(connection, 'IN', message);

            if (message?.type === 'mini_captcha_round' && message.payload &&
                typeof message.payload === 'object') {
                await handleMiniRound(connection, message.payload);
            }
        } catch (error) {
            log(connection, 'mini_captcha_round error:', error);
        }
    }

    function isTargetSocket(socket) {
        const url = new URL(socket.url);
        return url.origin === CONFIG.socketOrigin && url.pathname === CONFIG.socketPath;
    }

    function registerSocket(socket) {
        const connection = { id: nextId++, socket, readyToSubmit: Promise.resolve() };
        connections.set(socket, connection);

        socket.addEventListener('message', event => {
            void onMessage(connection, event.data);
        });
        socket.addEventListener('open', () => openSockets.add(socket), { once: true });
        socket.addEventListener('close', () => openSockets.delete(socket), { once: true });
    }

    if (CONFIG.logPackets) {
        NativeWS.prototype.send = new Proxy(NativeWS.prototype.send, {
            apply(send, socket, args) {
                const connection = connections.get(socket);
                if (connection) {
                    void decodeMessage(args[0]).then(message => {
                        if (message !== null) log(connection, 'OUT', message);
                    }).catch(error => log(connection, 'OUT error:', error));
                }
                return Reflect.apply(send, socket, args);
            },
        });
    }

    window.WebSocket = new Proxy(NativeWS, {
        construct(target, args, newTarget) {
            const socket = Reflect.construct(target, args, newTarget);
            if (isTargetSocket(socket)) registerSocket(socket);
            return socket;
        },
    });
    Object.defineProperty(window.WebSocket, INSTALL_KEY, { value: true });
})();
