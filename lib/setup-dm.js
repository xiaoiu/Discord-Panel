'use strict';

// Sends the first-run setup verification code to the Discord bot application
// owner via DM, using the bot token from the environment (DISCORD_TOKEN).
// Never logs the token; failures return a short sanitized reason so setup
// can fall back to the code printed in the server log.

const API_BASE = 'https://discord.com/api/v10';
const SNOWFLAKE = /^\d{17,20}$/;

async function discordFetch(token, path, options = {}, fetchImpl = fetch) {
  const response = await fetchImpl(`${API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    // Drain the body without surfacing it (may echo request details).
    try { await response.text(); } catch { /* ignore */ }
    throw new Error(`discord-http-${response.status}`);
  }
  return response.json();
}

function ownerIdFromApplication(app) {
  const teamOwner = app?.team?.owner_user_id;
  if (SNOWFLAKE.test(String(teamOwner || ''))) return String(teamOwner);
  const owner = app?.owner?.id;
  if (SNOWFLAKE.test(String(owner || ''))) return String(owner);
  return null;
}

async function sendSetupCodeDm(code, { token = process.env.DISCORD_TOKEN?.trim(), fetchImpl = fetch } = {}) {
  if (!token) return { sent: false, reason: 'bot-token-not-configured' };
  try {
    const app = await discordFetch(token, '/applications/@me', {}, fetchImpl);
    const ownerId = ownerIdFromApplication(app);
    if (!ownerId) return { sent: false, reason: 'application-owner-not-found' };
    const channel = await discordFetch(token, '/users/@me/channels', {
      method: 'POST',
      body: JSON.stringify({ recipient_id: ownerId }),
    }, fetchImpl);
    if (!channel?.id) return { sent: false, reason: 'dm-channel-not-created' };
    await discordFetch(token, `/channels/${channel.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        content: `Discord 志愿者控制台初始化验证码：**${code}**\n`
          + '10 分钟内有效，输错 5 次作废。如非本人部署操作，请忽略并检查服务器。',
      }),
    }, fetchImpl);
    return { sent: true };
  } catch (error) {
    const reason = String(error?.message || 'dm-failed');
    return { sent: false, reason: /^discord-http-\d+$/.test(reason) ? reason : 'dm-request-failed' };
  }
}

module.exports = { sendSetupCodeDm, ownerIdFromApplication };
