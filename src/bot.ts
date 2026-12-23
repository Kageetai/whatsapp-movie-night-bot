import makeWASocket, {
  DisconnectReason,
  WASocket,
  WAMessage,
  makeCacheableSignalKeyStore,
  jidNormalizedUser,
  fetchLatestWaWebVersion,
  WAVersion,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import * as qrcode from 'qrcode-terminal';
import pino from 'pino';
import { handleMessage } from './commands';
import { createPollData } from './services/poll';
import { Config, PreSendError, Suggestion, PollProgress, PollReceipt } from './types';
import { sendDeviceRemovedEmail, sendConnectionOfflineEmail } from './services/alerts';
import { suppressSignalSessionLogs } from './services/logging';
import { openAuthState } from './services/auth-state';

let sock: WASocket | null = null;
let authStore: Awaited<ReturnType<typeof openAuthState>> | undefined;
let groupJid: string | null = null;
let reconnectAttempts = 0;
let deviceRemovedAlertSent = false;
let loggedOut = false;
let logoutEpisode = 0;
let logoutAlertInFlightFor: number | null = null;
let logoutAlertTimer: ReturnType<typeof setTimeout> | undefined;
let connected = false;
let disconnectedSince: number | null = null;
let lastDisconnectCode: number | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let offlineMonitor: ReturnType<typeof setInterval> | undefined;
let offlineAlertSent = false;
let offlineAlertInProgress = false;
const OFFLINE_ALERT_DELAY_MS = 5 * 60 * 1000;

const logger = pino({ level: 'warn' });

function monitorConnection(config: Config): void {
  if (disconnectedSince === null) disconnectedSince = Date.now();
  if (offlineMonitor) return;
  offlineMonitor = setInterval(async () => {
    if (connected || disconnectedSince === null || offlineAlertSent || offlineAlertInProgress ||
        Date.now() - disconnectedSince < OFFLINE_ALERT_DELAY_MS) return;

    const outage = disconnectedSince;
    offlineAlertInProgress = true;
    console.error(`WhatsApp offline for at least 5 minutes (last status: ${lastDisconnectCode}). Reconnection continues.`);
    try {
      if (config.alertEmailTo) {
        await sendConnectionOfflineEmail(config.alertEmailTo, lastDisconnectCode);
      } else {
        console.error('Email alert not sent: ALERT_EMAIL_TO is not configured.');
      }
      if (disconnectedSince === outage) offlineAlertSent = true;
    } catch (error) {
      console.error('Failed to send offline alert email; will retry:', error);
    } finally {
      offlineAlertInProgress = false;
    }
  }, 60000);
  offlineMonitor.unref();
}

async function alertLoggedOut(config: Config, episode: number): Promise<void> {
  if (!loggedOut || episode !== logoutEpisode || deviceRemovedAlertSent ||
      logoutAlertInFlightFor === episode || !config.alertEmailTo) return;
  logoutAlertInFlightFor = episode;
  try {
    await sendDeviceRemovedEmail(config.alertEmailTo);
    if (episode === logoutEpisode && loggedOut) deviceRemovedAlertSent = true;
  } catch (error) {
    console.error('Failed to send re-pairing email; will retry:', error);
  } finally {
    if (logoutAlertInFlightFor === episode) logoutAlertInFlightFor = null;
    if (episode === logoutEpisode && loggedOut && !deviceRemovedAlertSent && !logoutAlertTimer) {
      logoutAlertTimer = setTimeout(() => {
        logoutAlertTimer = undefined;
        void alertLoggedOut(config, episode);
      }, 60000);
      logoutAlertTimer.unref();
    }
  }
}

export async function initBot(
  config: Config,
  onConnected?: () => Promise<void>
): Promise<WASocket | null> {
  suppressSignalSessionLogs();
  loggedOut = false;
  logoutEpisode++;
  deviceRemovedAlertSent = false;
  clearTimeout(logoutAlertTimer);
  logoutAlertTimer = undefined;
  groupJid = config.groupJid;

  monitorConnection(config);
  return connectSocket(config, onConnected).catch((error) => {
    console.error('Failed to initialize WhatsApp:', error);
    scheduleReconnect(config, onConnected);
    return null;
  });
}

function scheduleReconnect(config: Config, onConnected?: () => Promise<void>): void {
  if (reconnectTimer) return;
  reconnectAttempts++;
  const delayMs = reconnectAttempts <= 5
    ? Math.min(1000 * 2 ** reconnectAttempts, 30000)
    : Math.min(60000 * 2 ** Math.min(reconnectAttempts - 6, 3), 300000);
  console.log(`Reconnecting in ${delayMs / 1000}s (attempt ${reconnectAttempts})...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connectSocket(config, onConnected).catch((error) => {
      console.error('Failed to reconnect WhatsApp:', error);
      scheduleReconnect(config, onConnected);
    });
  }, delayMs);
  reconnectTimer.unref();
}

async function connectSocket(config: Config, onConnected?: () => Promise<void>): Promise<WASocket> {
  sock = null;
  connected = false;
  authStore ??= await openAuthState();
  const { state, saveCreds } = authStore;
  let version: WAVersion | undefined;
  try {
    const result = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10000) });
    if (!result.isLatest || !Array.isArray(result.version) || result.version.length !== 3 ||
        !result.version.every((part) => Number.isSafeInteger(part) && part >= 0)) {
      throw new Error('Current protocol version unavailable or invalid');
    }
    version = result.version;
    console.log(`WhatsApp protocol version: ${version.join('.')}`);
  } catch (error) {
    console.warn('WhatsApp protocol fallback: using the installed Baileys version.', error);
  }

  const socket = makeWASocket({
    ...(version ? { version } : {}),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    printQRInTerminal: false,
    logger,
    browser: ['Movie Night Bot', 'Chrome', '120.0.0'],
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    shouldIgnoreJid: (jid) => {
      if (!config.groupJid || jid === config.groupJid ||
          ['@s.whatsapp.net', 'server@c.us', '0@c.us'].includes(jid)) {
        return false;
      }

      // Own-device sync must remain available, including after first-time pairing.
      const normalizedJid = jidNormalizedUser(jid);
      return ![state.creds.me?.id, state.creds.me?.lid].some(
        (ownJid) => ownJid && jidNormalizedUser(ownJid) === normalizedJid
      );
    },
    generateHighQualityLinkPreview: false,
  });
  sock = socket;
  let closeHandled = false;
  const pendingMessages: WAMessage[] = [];
  let socketOpen = false;
  let pendingNotificationsReceived = false;

  socket.ev.on('creds.update', saveCreds);

  socket.ev.on('connection.update', async (update) => {
    if (socket !== sock || closeHandled) return;
    const { connection, lastDisconnect, qr, receivedPendingNotifications } = update;

    if (qr) {
      console.log('\nScan this QR code with WhatsApp:\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'close') {
      closeHandled = true;
      pendingMessages.length = 0;
      connected = false;
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      lastDisconnectCode = statusCode ?? null;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) monitorConnection(config);
      else {
        if (disconnectedSince === null) disconnectedSince = Date.now();
        clearInterval(offlineMonitor);
        offlineMonitor = undefined;
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
        loggedOut = true;
        logoutEpisode++;
      }

      console.log(
        'Connection closed, status:',
        statusCode,
        ', reconnecting:',
        shouldReconnect
      );

      if (!shouldReconnect && !deviceRemovedAlertSent) {
        console.error(
          [
            '',
            '============================================================',
            '🤖 MOVIE NIGHT BOT OFFLINE — WHATSAPP RE-PAIR REQUIRED',
            'WhatsApp removed the linked-device session (status 401).',
            'The bot cannot respond until the authentication database is replaced and a new QR code is scanned.',
            '============================================================',
          ].join('\n')
        );

        if (!config.alertEmailTo) {
          console.error(
            'Email alert not sent: ALERT_EMAIL_TO is not configured.'
          );
        } else {
          await alertLoggedOut(config, logoutEpisode);
        }
      }

      if (shouldReconnect) scheduleReconnect(config, onConnected);
    } else {
      if (connection === 'open') socketOpen = true;
      if (receivedPendingNotifications) pendingNotificationsReceived = true;
      if (!socketOpen || !pendingNotificationsReceived || connected) return;
      connected = true;
      disconnectedSince = null;
      offlineAlertSent = false;
      deviceRemovedAlertSent = false;
      loggedOut = false;
      logoutEpisode++;
      clearTimeout(logoutAlertTimer);
      logoutAlertTimer = undefined;
      clearInterval(offlineMonitor);
      offlineMonitor = undefined;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      reconnectAttempts = 0;
      console.log('Connected to WhatsApp!');
      if (groupJid) {
        console.log(`Listening to group: ${groupJid}`);
      } else {
        console.log(
          'No GROUP_JID configured. Bot will log group IDs when messages are received.'
        );
      }

      await processMessages(pendingMessages.splice(0));

      if (onConnected) {
        try {
          await onConnected();
        } catch (error) {
          console.error('Failed to check suggestion reminder:', error);
        }
      }
    }
  });

  socket.ev.on('messages.upsert', async (m) => {
    await processMessages(m.messages);
  });

  async function processMessages(messages: WAMessage[]): Promise<void> {
    for (const msg of messages) {
      if (socket !== sock || closeHandled) return;
      if (!msg.message) continue;

      const messageContent =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        '';

      if (!messageContent) continue;

      // Commands sent from the linked WhatsApp account should be handled too,
      // while ordinary self-sent messages and bot responses remain ignored.
      if (msg.key.fromMe && !messageContent.trim().startsWith('/')) continue;

      const remoteJid = msg.key.remoteJid;
      if (!remoteJid) continue;

      if (remoteJid.endsWith('@g.us')) {
        if (!groupJid) {
          console.log(`Group message from: ${remoteJid}`);
          console.log('Set GROUP_JID in .env to this value to enable the bot for this group');
        }

        if (groupJid && remoteJid !== groupJid) {
          continue;
        }
      } else {
        continue;
      }

      if (!connected) {
        if (messageContent.trim().startsWith('/')) pendingMessages.push(msg);
        continue;
      }

      const primary = jidNormalizedUser(msg.key.participant || msg.key.remoteJid || '');
      const alternate = msg.key.participantAlt && jidNormalizedUser(msg.key.participantAlt);
      const identities = [primary];
      if (alternate && /@(s\.whatsapp\.net|lid)$/.test(alternate) && alternate !== primary) identities.push(alternate);
      const senderJid = identities.find(jid => jid.endsWith('@s.whatsapp.net')) ?? primary;
      const senderAliases = identities.filter(jid => jid !== senderJid);
      const senderName = msg.pushName || 'Unknown';

      console.log(`[${senderName}]: ${messageContent}`);

      try {
        const response = await handleMessage(messageContent, senderJid, senderName, senderAliases);

        if (response) {
          if (response.imageUrl) {
            await sendImageWithCaption(remoteJid, response.imageUrl, response.text);
          } else {
            await sendMessage(remoteJid, response.text);
          }
        }
      } catch (error) {
        console.error('Error handling message:', error);
      }
    }
  }

  return socket;
}

export async function sendMessage(jid: string, text: string): Promise<void> {
  if (!sock || !connected) {
    throw new PreSendError('WhatsApp not connected');
  }

  await sock.sendMessage(jid, { text });
}

export async function sendImageWithCaption(
  jid: string,
  imageUrl: string,
  caption: string
): Promise<void> {
  if (!sock || !connected) {
    throw new PreSendError('WhatsApp not connected');
  }

  try {
    await sock.sendMessage(jid, {
      image: { url: imageUrl },
      caption,
    });
  } catch (error) {
    console.error('Failed to send image, sending text only:', error);
    await sendMessage(jid, caption);
  }
}

export async function sendSuggestionReminder(): Promise<void> {
  if (!groupJid) {
    throw new PreSendError('No GROUP_JID configured, cannot send suggestion reminder');
  }

  await sendMessage(
    groupJid,
    '🎬 Reminder: There are still no movie suggestions, and the deadline is within 24 hours. Use /suggest <movie title> to add one!'
  );
}

export async function sendPoll(
  suggestions?: Suggestion[],
  progress: PollProgress = () => {}
): Promise<PollReceipt> {
  if (!sock || !connected) throw new PreSendError('WhatsApp not connected');
  if (!groupJid) throw new PreSendError('No GROUP_JID configured, cannot send poll');
  const socket = sock;
  const jid = groupJid;
  const pollData = createPollData(suggestions);
  const intro = await socket.sendMessage(jid, { text: pollData?.introMessage ??
    'No movie suggestions this week! Use /suggest <movie title> to add suggestions for next week.' });
  const introMessageId = intro?.key.id;
  if (!introMessageId) throw new Error('Poll introduction outcome uncertain: message ID missing');
  progress('intro', introMessageId);
  if (!pollData) return { introMessageId };
  const poll = await socket.sendMessage(jid, { poll: pollData.pollData });
  const pollMessageId = poll?.key.id;
  if (!pollMessageId) throw new Error('Poll outcome uncertain: message ID missing');
  progress('poll', pollMessageId);
  return { introMessageId, pollMessageId };
}

export function getSocket(): WASocket | null {
  return sock;
}

export function getGroupJid(): string | null {
  return groupJid;
}

export function getConnectionStatus(): {
  connected: boolean;
  disconnectedSince: string | null;
  lastDisconnectCode: number | null;
  reconnectAttempts: number;
} {
  return {
    connected,
    disconnectedSince: disconnectedSince === null ? null : new Date(disconnectedSince).toISOString(),
    lastDisconnectCode,
    reconnectAttempts,
  };
}
