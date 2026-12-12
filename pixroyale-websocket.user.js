// ==UserScript==
// @name         PixRoyale WebSocket Console
// @namespace    local.pixroyale
// @version      1.3.2
// @description  Log PixRoyale WebSocket messages and submit matching mini_captcha_round answers.
// @match        https://pr.pixroyale.fun/*
// @run-at       document-start
// @sandbox      raw
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const writeLog = console.log.bind(console);
  const OriginalWebSocket = window.WebSocket;
  const installed = Symbol.for('local.pixroyale.websocketConsole');
  if (OriginalWebSocket[installed]) return;

  const connections = new WeakMap();
  let nextId = 1;
  let roundWaiter;
  let resolveRound;

  window.waitForMiniRound = function waitForMiniRound() {
    if (!roundWaiter) {
      roundWaiter = new Promise(resolve => { resolveRound = resolve; });
    }
    return roundWaiter;
  };

  // Each pattern maps to all characters with that glyph in templates.txt.
  const glyphs = new Map([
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

  async function readRoundGlyphs(imageDataUrl) {
    if (typeof imageDataUrl !== 'string' || !/^data:image\/[\w.+-]+;base64,/i.test(imageDataUrl)) {
      throw new Error('Expected a base64 image data URL');
    }
    const image = new Image();
    image.src = imageDataUrl;
    await image.decode();

    const cell = 14, gap = 16, left = 23, top = 21;
    const columns = 3, rows = 5, count = 5;
    const width = left * 2 + count * columns * cell + (count - 1) * gap;
    const height = top * 2 + rows * cell;
    if (image.naturalWidth !== width || image.naturalHeight !== height) {
      throw new Error(`Expected ${width}×${height}, got ${image.naturalWidth}×${image.naturalHeight}`);
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, width, height).data;

    const positions = [];
    for (let i = 0; i < count; i++) {
      const originX = left + i * (columns * cell + gap);
      const pattern = [];
      for (let row = 0; row < rows; row++) {
        const y = top + row * cell + cell / 2;
        let bits = '';
        for (let col = 0; col < columns; col++) {
          const x = originX + col * cell + cell / 2;
          const offset = 4 * (y * width + x);
          const brightness = (pixels[offset] + pixels[offset + 1] + pixels[offset + 2]) / 3;
          bits += brightness < 128 ? '1' : '0';
        }
        pattern.push(bits);
      }
      positions.push(glyphs.get(pattern.join(' ')) ?? '');
    }
    return positions;
  }

  function submitRoundAnswer(socket, id, captchaId, positions, options) {
    const text = positions.map(chars => {
      if (chars.length > 1) return '[' + [...chars].join('/') + ']';
      return chars || '?';
    }).join('');
    log(id, 'mini_captcha_round text:', text);

    const matches = options.filter(option =>
      typeof option?.label === 'string' &&
      option.label.length === positions.length &&
      positions.every((chars, index) => chars.includes(option.label[index]))
    );
    if (matches.length !== 1) {
      if (matches.length > 1) log(id, 'mini_captcha_round ambiguous options:', matches);
      else log(id, 'mini_captcha_round no matching option:', text);
      return;
    }

    const [option] = matches;
    log(id, 'mini_captcha_round option:', option);
    const answerToken = option.answerToken ?? option.token;
    if (typeof captchaId !== 'string' || !captchaId || typeof answerToken !== 'string' || !answerToken) {
      log(id, 'mini_captcha_round submission skipped:', 'Missing roundId or answer token');
      return;
    }
    const connection = connections.get(socket);
    connection.readyToSubmit = connection.readyToSubmit.then(async () => {
      await new Promise(resolve => setTimeout(resolve, Math.floor(Math.random() * (4000 - 2000 + 1)) + 2000));
      if (socket.readyState !== OriginalWebSocket.OPEN) {
        log(id, 'mini_captcha_round submission skipped:', 'Connection closed');
        return;
      }
      socket.send(JSON.stringify({ type: 'submit_mini_captcha', payload: { captchaId, answerToken } }));
    }).catch(error => log(id, 'mini_captcha_round submission error:', error.message));
  }

  function onMessage(socket, id, data) {
    //log(id, 'In:', data);
    if (typeof data !== 'string') return;
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message?.type !== 'mini_captcha_round' || !message.payload) return;
    const { captchaId, availableAt, expiresAt, imageDataUrl, options } = message.payload;
    const roundOptions = Array.isArray(options) ? options : [];
    readRoundGlyphs(imageDataUrl)
      .then(positions => submitRoundAnswer(socket, id, captchaId, positions, roundOptions))
      .catch(error => log(id, 'mini_captcha_round error:', error.message));
    if (!roundWaiter) return;
    resolveRound({ availableAt, expiresAt, optionCount: roundOptions.length });
    roundWaiter = undefined;
    resolveRound = undefined;
  }

  function log(id, direction, data) {
    writeLog(new Date().toISOString(), '[PixRoyale WS #' + id + ']', direction, data);
  }

OriginalWebSocket.prototype.send = new Proxy(OriginalWebSocket.prototype.send, {
  apply(send, socket, args) {
    const connection = connections.get(socket);
    if (connection && typeof args[0] === 'string') {
      let message;
      try {
        message = JSON.parse(args[0]);
      } catch {}
      if (message?.type === 'auth') {
          message.deviceToken = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(36)))).replaceAll('+', '-').replaceAll('/', '_');
          message.fingerprint = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(64)))).replaceAll('+', '-').replaceAll('/', '_');
          message.hardwareFp = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(64)))).replaceAll('+', '-').replaceAll('/', '_');
          return Reflect.apply(send, socket, [JSON.stringify(message)]);
      }
    }

    return Reflect.apply(send, socket, args);
  }
});

  window.WebSocket = new Proxy(OriginalWebSocket, {
    construct(target, args, newTarget) {
      const socket = Reflect.construct(target, args, newTarget);
      const url = new URL(socket.url);
      if (url.origin === 'wss://pr.pixroyale.fun' && url.pathname === '/ws') {
        const id = nextId++;
        connections.set(socket, { id, readyToSubmit: Promise.resolve() });
        socket.addEventListener('message', event => onMessage(socket, id, event.data));
      }
      return socket;
    }
  });

  Object.defineProperty(window.WebSocket, installed, { value: true });
})();
