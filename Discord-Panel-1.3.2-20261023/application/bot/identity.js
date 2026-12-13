'use strict';

const DISCORD_MAX_MESSAGE_LEN = 1950;
const DISCORD_MARKDOWN_CHARACTERS = new Set(['\\', '`', '*', '_', '~', '|', '[', ']', '(', ')', '<', '>']);

function escapeDiscordMarkdown(value) {
  let escaped = '';
  for (const char of String(value ?? '')) {
    if (DISCORD_MARKDOWN_CHARACTERS.has(char)) escaped += '\\';
    escaped += char;
  }
  return escaped;
}

function sanitizeSingleLine(value, maxLen = 120) {
  return String(value ?? '')
    .replace(/[\r\n\t\u0000-\u001f]+/g, ' ')
    .replace(/([\[\]()<>`*_~|\\])/g, '\\$1')
    .trim()
    .slice(0, maxLen);
}

function sanitizeReceiptBody(content, maxLen = 900) {
  const cleaned = escapeDiscordMarkdown(String(content ?? '')
    .replace(/[\r\n]+/g, ' ↵ ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]+/g, '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gi, '$1 ($2)')
    .replace(/`/g, 'ˋ')
    .trim());
  if (!cleaned) return '(no text content)';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}… (truncated)` : cleaned;
}

function resolveName(member, fallbackAuthorId) {
  const serverNickname = member.nickname ?? null;
  const username = member.user.username ?? null;
  const globalName = member.user.globalName ?? null;
  const displayName = serverNickname || globalName || username || fallbackAuthorId;
  const rawDisplayName = String(displayName ?? '');
  const volunteerName = rawDisplayName
    .replace(/\s*[-‐‑‒–—]\s*Translator\s*$/iu, '')
    .trim() || rawDisplayName.trim();
  const nameSource = serverNickname
    ? 'server_nickname'
    : globalName
      ? 'global_display_name'
      : username
        ? 'username'
        : 'user_id';
  return { serverNickname, username, globalName, displayName, volunteerName, nameSource };
}

function buildMakePayload({ message, member, names, contentForMake }) {
  return {
    skipped: false,
    userId: message.author.id,
    serverNickname: names.serverNickname,
    displayName: names.displayName,
    volunteerName: names.volunteerName,
    nameSource: names.nameSource,
    username: names.username,
    globalName: names.globalName,
    roleIds: member.roles?.cache
      ? member.roles.cache.map((role) => role.id).filter((roleId) => roleId !== message.guildId)
      : [],
    joinedAt: member.joinedAt?.toISOString?.() ?? null,
    guildId: message.guildId,
    channelId: message.channelId,
    messageId: message.id,
    content: contentForMake,
    messageTimestamp: message.createdTimestamp ?? null,
    messageUrl: `https://discord.com/channels/${message.guildId}/${message.channelId}/${message.id}`,
    lookup: { memberFound: true, nicknameFound: Boolean(names.serverNickname) },
  };
}

function buildReceiptText({ message, names, channelId }) {
  const receiptContent = sanitizeReceiptBody(message.content, 900);
  const receivedAt = new Date(message.createdTimestamp).toLocaleString('en-GB', {
    timeZone: 'Asia/Hong_Kong',
    hour12: false,
  });
  const text = [
    'Message received',
    `Received at: ${receivedAt}`,
    `Thread ID / Channel ID: ${String(channelId || '').replace(/[^0-9]/g, '')}`,
    `Original message: ${receiptContent}`,
    `Discord username: ${names.username ? sanitizeSingleLine(names.username) : '(unknown)'}`,
    `Server nickname: ${names.serverNickname ? sanitizeSingleLine(names.serverNickname) : '(not set)'}`,
    `Resolved nickname: ${sanitizeSingleLine(names.displayName)}`,
    `Volunteer name (without Translator): ${sanitizeSingleLine(names.volunteerName)}`,
  ].join('\n');
  return text.length > DISCORD_MAX_MESSAGE_LEN
    ? `${text.slice(0, DISCORD_MAX_MESSAGE_LEN - 1)}…`
    : text;
}

async function sendReceipt(message, names, channelId) {
  const receiptText = buildReceiptText({ message, names, channelId });
  try {
    await message.reply({ content: receiptText, allowedMentions: { parse: [] } });
    console.info('[receipt] Sent acknowledgement', { messageId: message.id, threadId: channelId });
    return 'sent';
  } catch (error) {
    console.error('[receipt] Failed to send acknowledgement', {
      messageId: message.id,
      status: error?.status ?? null,
      code: error?.code ?? null,
    });
    return 'failed';
  }
}

module.exports = {
  sanitizeSingleLine,
  sanitizeReceiptBody,
  resolveName,
  buildMakePayload,
  buildReceiptText,
  sendReceipt,
};
