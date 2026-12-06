'use strict';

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
    roleIds: member.roles.cache.map((role) => role.id).filter((roleId) => roleId !== message.guildId),
    joinedAt: member.joinedAt?.toISOString() ?? null,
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
  const originalContent = String(message.content ?? '');
  const receiptContent = originalContent.length > 1000
    ? `${originalContent.slice(0, 1000)}… (truncated)`
    : originalContent || '(no text content)';
  const receivedAt = new Date(message.createdTimestamp).toLocaleString('en-GB', {
    timeZone: 'Asia/Hong_Kong',
    hour12: false,
  });
  return [
    'Message received',
    `Received at: ${receivedAt}`,
    `Thread ID / Channel ID: ${channelId}`,
    `Original message: ${receiptContent}`,
    `Discord username: ${names.username ?? '(unknown)'}`,
    `Server nickname: ${names.serverNickname ?? '(not set)'}`,
    `Resolved nickname: ${names.displayName}`,
    `Volunteer name (without Translator): ${names.volunteerName}`,
  ].join('\n');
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
  resolveName,
  buildMakePayload,
  buildReceiptText,
  sendReceipt,
};
