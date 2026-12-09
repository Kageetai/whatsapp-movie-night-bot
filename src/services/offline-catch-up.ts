import type { BinaryNode, WASocket } from '@whiskeysockets/baileys';

// shortcut: Baileys 6.7.24 stalls after one batch and misses status acks; remove after upgrading past upstream #2926/#2866.
export function startOfflineCatchUp(socket: WASocket): void {
  let pending = false;
  let completed = false;
  let closed = false;
  let received = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  function requestBatch(): void {
    if (!pending || closed) return;
    received = 0;
    socket.sendNode({
      tag: 'ib',
      attrs: {},
      content: [{ tag: 'offline_batch', attrs: { count: '100' } }],
    }).catch((error) => console.error('Failed to request offline batch; will retry:', error));
  }

  socket.ws.on('CB:ib,,offline_preview', () => {
    if (closed || completed) return;
    pending = true;
    received = 0;
    clearInterval(timer);
    // Baileys requests the first batch; continue until its completion event.
    timer = setInterval(requestBatch, 10000);
    timer.unref();
  });

  socket.ws.on('frame', (frame: BinaryNode | Uint8Array) => {
    if (!pending || frame instanceof Uint8Array || frame.attrs?.offline === undefined) return;
    received++;
    if (received >= 100) requestBatch();
  });

  socket.ws.on('CB:status', (node: BinaryNode) => {
    if (closed) return;
    socket.sendMessageAck(node).catch((error) => console.error('Failed to acknowledge WhatsApp status:', error));
  });

  socket.ws.on('CB:ib,,offline', () => {
    completed = true;
    pending = false;
    clearInterval(timer);
  });

  socket.ev.on('connection.update', ({ connection }) => {
    if (connection === 'close') {
      closed = true;
      pending = false;
      clearInterval(timer);
    }
  });
}
