'use strict';
const path = require('node:path');

const PORT = Number(process.env.PANEL_PORT || 80);
const HOST = process.env.PANEL_HOST || '0.0.0.0';
const STATE_DIR = process.env.PANEL_STATE_DIR || '/var/lib/discord-panel';
const PRIVATE_DIR = process.env.DISCORD_PANEL_PRIVATE_DIR || path.join(STATE_DIR, 'private');
const SHARED_DIR = process.env.DISCORD_PANEL_SHARED_DIR || path.join(STATE_DIR, 'shared');
const USERS_FILE = path.join(PRIVATE_DIR, 'panel-users.json');
const CONFIG_FILE = path.join(SHARED_DIR, 'bot-config.json');
const DEFAULT_HISTORY_DB_FILE = path.join(SHARED_DIR, 'received-messages.sqlite');
const SETTINGS_FILE = path.join(PRIVATE_DIR, 'panel-settings.json');
const ROOT_BOOTSTRAP_FILE = process.env.PANEL_ROOT_BOOTSTRAP_FILE
  || path.join(__dirname, '..', 'root-admin-bootstrap.txt');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const { developerModeEnabled } = require('./idle-policy');
const DEVELOPER_MODE = developerModeEnabled();
const SNOWFLAKE = /^\d{17,20}$/;
const MESSAGE_LANGUAGE_MODES = new Set(['en']);

function normalizeMessageLanguage() {
  return 'en';
}

module.exports = {
  PORT,
  HOST,
  STATE_DIR,
  PRIVATE_DIR,
  SHARED_DIR,
  USERS_FILE,
  CONFIG_FILE,
  DEFAULT_HISTORY_DB_FILE,
  SETTINGS_FILE,
  ROOT_BOOTSTRAP_FILE,
  PUBLIC_DIR,
  SESSION_TTL_MS,
  DEVELOPER_MODE,
  SNOWFLAKE,
  MESSAGE_LANGUAGE_MODES,
  normalizeMessageLanguage,
};
