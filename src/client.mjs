import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { pack, unpack } from '../tools/fixture.mjs';

const host = '127.0.0.1';

// 现场控制端：行分隔 JSON，台架按请求顺序逐一回应。
export async function connectController({ port }) {
  const socket = createConnection({ port, host });
  socket.on('error', () => {});
  await once(socket, 'connect');
  const pending = [];
  socket.on('data', unpack('line', (message) => {
    const resolve = pending.shift();
    if (resolve) resolve(message);
  }));
  return {
    call(operation) {
      return new Promise((resolve) => {
        pending.push(resolve);
        socket.write(pack('line', operation));
      });
    },
    close() { socket.destroy(); },
  };
}

// 设备端：回应带 type，推送带 kind，据此分流；同一连接上按请求顺序配对。
// 连接断开时，挂起的请求拿到 null，由调用方按离线处理。
export async function connectDevice({ port, mode, id: deviceId }) {
  const udp = mode === 'udp';
  const pending = [];
  const hooks = { event: null, close: null };
  let socket;
  const deliver = (message) => {
    if (message && typeof message === 'object' && message.kind !== undefined && message.type === undefined) {
      hooks.event?.(message);
      return;
    }
    const resolve = pending.shift();
    if (resolve) resolve(message);
  };
  if (udp) {
    socket = createSocket('udp4');
    socket.on('message', (data) => {
      try { deliver(JSON.parse(data.toString('utf8'))); } catch { /* 无法解码的本地数据报不提供响应 */ }
    });
    socket.on('error', () => {});
  } else {
    socket = createConnection({ port, host });
    socket.on('error', () => {});
    socket.on('data', unpack(mode, deliver));
    socket.once('close', () => {
      while (pending.length) pending.shift()?.(null);
      hooks.close?.();
    });
    await once(socket, 'connect');
  }
  let seq = 0;
  const send = (object) => {
    const buffer = pack(mode, object);
    if (udp) socket.send(buffer, port, host);
    else socket.write(buffer);
  };
  return {
    id: deviceId,
    mode,
    onEvent(fn) { hooks.event = fn; },
    onClose(fn) { hooks.close = fn; },
    request(operation, requestId) {
      const id = requestId ?? `${deviceId}-${++seq}`;
      return new Promise((resolve) => {
        pending.push(resolve);
        send({ ...operation, id });
      });
    },
    close() { if (udp) socket.close(); else socket.destroy(); },
  };
}
