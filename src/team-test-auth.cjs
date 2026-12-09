'use strict';

const { randomBytes } = require('node:crypto');

const SESSION_SECONDS = 8 * 60 * 60;
const CODE_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const SESSION_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function createTeamTestAuth({ origin, users, now = Date.now, sameSite = 'Strict' } = {}) {
  const url = new URL(origin);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw new TypeError('Für den Teamtest wird ein gültiger HTTP(S)-Origin benötigt.');
  }
  if (!Array.isArray(users) || users.length === 0 || typeof now !== 'function' || !['Strict', 'Lax'].includes(sameSite)) {
    throw new TypeError('Für den Teamtest fehlen Testkonten oder die Zeitquelle.');
  }

  const secure = url.protocol === 'https:';
  const cookieName = secure ? '__Host-lernwege-team' : 'lernwege-team';
  const cookieOptions = `Path=/; HttpOnly; SameSite=${sameSite}${secure ? '; Secure' : ''}`;
  const usersByCode = new Map();
  const userIds = new Set();
  const codes = users.map((entry) => {
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim() || userIds.has(entry.id)
      || typeof entry.name !== 'string' || !entry.name.trim() || !['teacher', 'student'].includes(entry.role)) {
      throw new TypeError('Die Testkonten benötigen eindeutige IDs, Anzeigenamen und gültige Rollen.');
    }
    const user = { id: entry.id, name: entry.name.trim(), role: entry.role };
    const code = randomBytes(24).toString('base64url');
    userIds.add(user.id);
    usersByCode.set(code, user);
    return Object.freeze({ ...user, code });
  });

  const sessions = new Map();
  const sessionByUser = new Map();

  function sessionIdFromCookie(cookieHeader) {
    if (typeof cookieHeader !== 'string' || cookieHeader.length > 16_384) return null;
    let sessionId = null;
    for (const rawPair of cookieHeader.split(';')) {
      const pair = rawPair.trim();
      if (!pair.startsWith(`${cookieName}=`)) continue;
      if (sessionId !== null) return null;
      sessionId = pair.slice(cookieName.length + 1);
    }
    return SESSION_PATTERN.test(sessionId ?? '') ? sessionId : null;
  }

  function revoke(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    sessionByUser.delete(session.user.id);
  }

  function expire() {
    return `${cookieName}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; ${cookieOptions}`;
  }

  return {
    codes: Object.freeze(codes),
    authenticate(cookieHeader) {
      const sessionId = sessionIdFromCookie(cookieHeader);
      const session = sessions.get(sessionId);
      if (!session) return null;
      if (session.expiresAt <= now()) {
        revoke(sessionId);
        return null;
      }
      return { ...session.user };
    },
    signIn(code) {
      if (typeof code !== 'string' || code.length > 128) return null;
      const normalized = code.trim();
      if (!CODE_PATTERN.test(normalized)) return null;
      const user = usersByCode.get(normalized);
      if (!user) return null;
      revoke(sessionByUser.get(user.id));
      const sessionId = randomBytes(32).toString('base64url');
      sessions.set(sessionId, { user, expiresAt: now() + SESSION_SECONDS * 1000 });
      sessionByUser.set(user.id, sessionId);
      return `${cookieName}=${sessionId}; Max-Age=${SESSION_SECONDS}; ${cookieOptions}`;
    },
    expire,
    signOut(cookieHeader) {
      revoke(sessionIdFromCookie(cookieHeader));
      return expire();
    },
  };
}

module.exports = { createTeamTestAuth };
