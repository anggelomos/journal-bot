import fs from 'node:fs/promises';
import path from 'node:path';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import pino from 'pino';
import {
  makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  DisconnectReason,
  downloadMediaMessage,
  normalizeMessageContent,
  jidDecode,
  isPnUser,
  isLidUser,
  isJidGroup,
  isJidBroadcast,
  isJidNewsletter,
  type WAMessage,
  type WASocket,
  type proto,
} from 'baileys';
import type { Incoming } from './core.ts';
import type { Logger } from './log.ts';

const userOf = (jid: string | null | undefined) => (jid ? jidDecode(jid)?.user : undefined);

function quoteText(quoted: proto.IMessage | null | undefined): string | null {
  const content = normalizeMessageContent(quoted);
  if (!content) return null;
  const text = content.conversation ?? content.extendedTextMessage?.text;
  if (text) return text;
  if (content.imageMessage) return content.imageMessage.caption ? `[image] ${content.imageMessage.caption}` : '[image]';
  if (content.audioMessage) return '[audio]';
  return null;
}

export type ParseOptions = {
  download: () => Promise<Buffer>;
  /** True when a JID is the bot's own account, to tell who wrote a quoted message */
  isBot: (jid: string) => boolean;
};

/** Turns a Baileys message into a core message. Returns null for anything the core doesn't store. */
export function parseMessage(msg: WAMessage, { download, isBot }: ParseOptions): Incoming | null {
  const id = msg.key.id;
  const content = normalizeMessageContent(msg.message);
  if (!id || !content) return null;
  const at = new Date(Number(msg.messageTimestamp ?? Date.now() / 1000) * 1000);
  const chatJid = msg.key.remoteJid ?? null;

  const context = content.extendedTextMessage?.contextInfo ?? content.imageMessage?.contextInfo ?? content.audioMessage?.contextInfo;
  const quoted = context?.stanzaId
    ? {
        id: context.stanzaId,
        text: quoteText(context.quotedMessage),
        fromBot: context.participant ? isBot(context.participant) : undefined,
      }
    : null;
  const base = { id, at, chatJid, quoted };

  const text = content.conversation ?? content.extendedTextMessage?.text;
  if (text) return { ...base, kind: 'text', text };

  const image = content.imageMessage;
  if (image) {
    return {
      ...base, kind: 'image', caption: image.caption ?? '', mimeType: image.mimetype ?? 'image/jpeg',
      width: image.width ?? null, height: image.height ?? null, download,
    };
  }

  const audio = content.audioMessage;
  if (audio) {
    return { ...base, kind: 'audio', mimeType: audio.mimetype ?? 'audio/ogg', seconds: audio.seconds ?? null, ptt: !!audio.ptt, download };
  }

  const reaction = content.reactionMessage;
  if (reaction?.key?.id) return { id, at, chatJid, kind: 'reaction', emoji: reaction.text ?? '', reactedTo: reaction.key.id };
  return null;
}

/** Recognizes my 1:1 chat, whether WhatsApp addresses me by phone number (@s.whatsapp.net) or by LID (@lid) */
export function createAllowlist(myNumber: string, lookupPn: (lid: string) => Promise<string | null | undefined>) {
  const myLids = new Set<string>();

  return {
    rememberLid: (lid: string | null | undefined) => {
      const user = userOf(lid);
      if (user) myLids.add(user);
    },
    async isMyChat(msg: WAMessage): Promise<boolean> {
      const { remoteJid, remoteJidAlt, fromMe } = msg.key;
      // fromMe: echoes of what the bot sent (or typed on the bot's phone)
      if (fromMe || !remoteJid) return false;
      if (isJidGroup(remoteJid) || isJidBroadcast(remoteJid) || isJidNewsletter(remoteJid)) return false;

      for (const jid of [remoteJid, remoteJidAlt]) {
        if (!jid) continue;
        if (isPnUser(jid) && userOf(jid) === myNumber) {
          if (jid !== remoteJid && isLidUser(remoteJid)) myLids.add(userOf(remoteJid)!);
          return true;
        }
        if (isLidUser(jid)) {
          if (myLids.has(userOf(jid)!)) return true;
          const pn = await lookupPn(jid).catch(() => null);
          if (userOf(pn) === myNumber) {
            myLids.add(userOf(jid)!);
            return true;
          }
        }
      }
      return false;
    },
  };
}

export type WhatsAppOptions = {
  authDir: string;
  myNumber: string;
  botNumber?: string;
  onMessage: (m: Incoming) => Promise<void>;
  log: Logger;
};

export async function startWhatsApp({ authDir, myNumber, botNumber, onMessage, log }: WhatsAppOptions) {
  const baileysLog = pino({ level: process.env.BAILEYS_LOG_LEVEL ?? 'warn' });
  const myJid = `${myNumber}@s.whatsapp.net`;
  let sock: WASocket | undefined;
  let connected = false;
  let loggedOut = false;
  let retries = 0;
  let pairingRequested = false;

  const allowlist = createAllowlist(myNumber, (lid) => sock!.signalRepository.lidMapping.getPNForLID(lid));

  async function connect() {
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const version = await fetchLatestBaileysVersion()
      .then((v) => v.version)
      .catch(() => undefined);

    sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, baileysLog) },
      ...(version ? { version } : {}),
      logger: baileysLog,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    const current = sock;

    current.ev.on('creds.update', saveCreds);

    current.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        if (botNumber && !pairingRequested) {
          pairingRequested = true;
          try {
            const code = await current.requestPairingCode(botNumber);
            log.info({ code }, `Pairing code: ${code}. On the bot's phone: WhatsApp > Linked devices > Link with phone number`);
          } catch (err) {
            log.error({ err }, 'pairing code request failed; scan the QR instead');
          }
        }
        log.info('Scan this QR with the bot phone (WhatsApp > Linked devices > Link a device):');
        qrcode.generate(qr, { small: true });
        // Also as an image, for pairing from a screenshot
        await QRCode.toFile(path.join(authDir, '..', 'qr.png'), qr, { width: 400 }).catch(() => {});
      }
      if (connection === 'open') {
        connected = true;
        retries = 0;
        log.info({ me: current.user?.id }, 'WhatsApp connected');
        await fs.rm(path.join(authDir, '..', 'qr.png'), { force: true });
        allowlist.rememberLid(await current.signalRepository.lidMapping.getLIDForPN(myJid).catch(() => null));
      }
      if (connection === 'close') {
        connected = false;
        const status = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        if (status === DisconnectReason.loggedOut) {
          loggedOut = true;
          log.error(`WhatsApp logged the bot out. Delete ${authDir} and restart to pair again.`);
          return;
        }
        const delay = status === DisconnectReason.restartRequired ? 0 : Math.min(60_000, 2_000 * 2 ** retries++);
        log.warn({ status, delay }, 'WhatsApp connection closed; reconnecting');
        setTimeout(() => connect().catch((err) => log.error({ err }, 'reconnect failed')), delay);
      }
    });

    current.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const msg of messages) {
        try {
          // 'append' is history/offline catch-up; only take recent ones
          const ageMs = Date.now() - Number(msg.messageTimestamp ?? 0) * 1000;
          if (type !== 'notify' && ageMs > 24 * 3600_000) continue;
          if (!(await allowlist.isMyChat(msg))) {
            log.debug({ jid: msg.key.remoteJid, fromMe: msg.key.fromMe }, 'ignored message');
            continue;
          }
          const parsed = parseMessage(msg, {
            download: () =>
              downloadMediaMessage(msg, 'buffer', {}, { logger: baileysLog, reuploadRequest: current.updateMediaMessage }),
            isBot: (jid) => [current.user?.id, current.user?.lid].some((own) => own && userOf(own) === userOf(jid)),
          });
          if (parsed) await onMessage(parsed);
          else log.debug({ id: msg.key.id }, 'unsupported message type');
        } catch (err) {
          log.error({ err, id: msg.key.id }, 'failed to handle message');
        }
      }
    });
  }

  await connect();

  return {
    async sendText(text: string): Promise<string> {
      if (!sock || !connected) throw new Error('WhatsApp is not connected');
      const sent = await sock.sendMessage(myJid, { text });
      if (!sent?.key.id) throw new Error('WhatsApp returned no message ID');
      return sent.key.id;
    },
    async sendImage({ data, mimeType, caption }: { data: Buffer; mimeType: string; caption: string }): Promise<string> {
      if (!sock || !connected) throw new Error('WhatsApp is not connected');
      const sent = await sock.sendMessage(myJid, { image: data, mimetype: mimeType, ...(caption ? { caption } : {}) });
      if (!sent?.key.id) throw new Error('WhatsApp returned no message ID');
      return sent.key.id;
    },
    async sendReaction(target: { id: string; chatJid: string | null; fromMe: boolean }, emoji: string): Promise<string> {
      if (!sock || !connected) throw new Error('WhatsApp is not connected');
      // React in the chat the message came in on (it may be addressed by LID)
      const chat = target.chatJid ?? myJid;
      const sent = await sock.sendMessage(chat, { react: { text: emoji, key: { remoteJid: chat, fromMe: target.fromMe, id: target.id } } });
      if (!sent?.key.id) throw new Error('WhatsApp returned no message ID');
      return sent.key.id;
    },
    status: () => ({ whatsapp: loggedOut ? 'logged_out' : connected ? 'connected' : 'disconnected' }),
  };
}
