'use strict';
/**
 * Keeps the guild member directory (UserID -> nickname/username/avatar)
 * in sync for Excel import matching and nickname display. Identity is the
 * UserID; nickname changes only update display data.
 */
const {
  upsertGuildMember,
  markGuildMemberAbsent,
  replaceGuildMembers,
} = require('../lib/member-directory');

function memberToRecord(member) {
  return {
    guildId: member.guild?.id || member.guildId,
    userId: member.user?.id || member.id,
    username: member.user?.username || null,
    globalName: member.user?.globalName || null,
    nickname: member.nickname || null,
    avatarUrl: typeof member.displayAvatarURL === 'function'
      ? member.displayAvatarURL({ size: 64 })
      : null,
    isBot: Boolean(member.user?.bot),
  };
}

function createMemberSync({ db, getGuildIds }) {
  async function syncGuild(guild) {
    const members = await guild.members.fetch();
    const records = [...members.values()].map(memberToRecord);
    return replaceGuildMembers(db, guild.id, records);
  }

  async function syncAll(client) {
    const guildIds = new Set((getGuildIds() || []).map(String));
    let synced = 0;
    for (const guild of client.guilds.cache.values()) {
      if (guildIds.size && !guildIds.has(guild.id)) continue;
      try {
        synced += await syncGuild(guild);
      } catch (error) {
        console.error('[members] Member sync failed for guild', {
          guildId: guild.id,
          code: error?.code ?? null,
        });
      }
    }
    if (synced) console.info('[members] Member directory synced', { members: synced });
    return synced;
  }

  function onMemberUpsert(member) {
    try {
      upsertGuildMember(db, memberToRecord(member));
    } catch (error) {
      console.error('[members] Member upsert failed', { code: error?.code ?? null });
    }
  }

  function onMemberRemove(member) {
    try {
      markGuildMemberAbsent(db, member.guild?.id, member.user?.id || member.id);
    } catch (error) {
      console.error('[members] Member remove mark failed', { code: error?.code ?? null });
    }
  }

  return { syncAll, syncGuild, onMemberUpsert, onMemberRemove, memberToRecord };
}

module.exports = { createMemberSync, memberToRecord };
