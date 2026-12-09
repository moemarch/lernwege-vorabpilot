'use strict';

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FLOW_VALUE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_FLOW_AGE_MS = 10 * 60 * 1000;
const CLOCK_TOLERANCE_SECONDS = 30;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

class MicrosoftTrialOidcError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MicrosoftTrialOidcError';
    this.code = code;
  }
}

function isGuid(value) {
  return typeof value === 'string' && GUID_PATTERN.test(value);
}

function isFlowValue(value) {
  return typeof value === 'string' && FLOW_VALUE_PATTERN.test(value);
}

function createMicrosoftTrialOidc({ tenantId, clientId, clientSecret, redirectUri, fetchImpl, now = Date.now } = {}) {
  if (!isGuid(tenantId) || !isGuid(clientId) || typeof clientSecret !== 'string' || !clientSecret.trim()
    || typeof now !== 'function' || (fetchImpl !== undefined && typeof fetchImpl !== 'function')) {
    throw new TypeError('Für die Microsoft-Anmeldung fehlen gültige Tenant- und Anwendungsdaten.');
  }
  const tenant = tenantId.toLowerCase();
  const audience = clientId.toLowerCase();
  const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
  const redirect = new URL(redirectUri);
  const insecureLoopback = redirect.protocol === 'http:' && LOOPBACK_HOSTS.has(redirect.hostname);
  if ((!insecureLoopback && redirect.protocol !== 'https:') || redirect.username || redirect.password
    || redirect.search || redirect.hash) {
    throw new TypeError('Für die Microsoft-Anmeldung wird eine feste Web-Umleitungsadresse benötigt.');
  }

  let discovered;
  function configuration() {
    if (!discovered) {
      discovered = (async () => {
        const oidc = await import('openid-client');
        const config = await oidc.discovery(
          new URL(issuer),
          audience,
          { client_secret: clientSecret, id_token_signed_response_alg: 'RS256', [oidc.clockTolerance]: CLOCK_TOLERANCE_SECONDS },
          oidc.ClientSecretPost(clientSecret),
          {
            execute: [oidc.enableNonRepudiationChecks],
            timeout: 12,
            ...(fetchImpl ? { [oidc.customFetch]: fetchImpl } : {}),
          },
        );
        if (config.serverMetadata().issuer !== issuer) throw new Error('Unerwarteter Aussteller.');
        return { oidc, config };
      })().catch(() => {
        discovered = undefined;
        throw new MicrosoftTrialOidcError('oidc_unavailable', 'Die Microsoft-Anmeldung ist vorübergehend nicht verfügbar.');
      });
    }
    return discovered;
  }

  return {
    async createFlow() {
      const { oidc, config } = await configuration();
      const flow = {
        state: oidc.randomState(),
        nonce: oidc.randomNonce(),
        codeVerifier: oidc.randomPKCECodeVerifier(),
        startedAt: now(),
      };
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirect.href,
        scope: 'openid profile',
        response_type: 'code',
        response_mode: 'query',
        state: flow.state,
        nonce: flow.nonce,
        code_challenge_method: 'S256',
        code_challenge: await oidc.calculatePKCECodeChallenge(flow.codeVerifier),
      });
      return { url: url.href, flow };
    },
    async completeFlow(callbackUrl, flow) {
      const age = now() - flow?.startedAt;
      if (!Number.isSafeInteger(flow?.startedAt) || age < 0 || age >= MAX_FLOW_AGE_MS
        || !isFlowValue(flow.state) || !isFlowValue(flow.nonce) || !isFlowValue(flow.codeVerifier)) {
        throw new MicrosoftTrialOidcError('oidc_flow_expired', 'Starte die Microsoft-Anmeldung erneut.');
      }
      let callback;
      try {
        callback = new URL(callbackUrl);
      } catch {
        throw new MicrosoftTrialOidcError('oidc_callback_invalid', 'Die Rückleitung der Microsoft-Anmeldung ist ungültig.');
      }
      if (callback.origin !== redirect.origin || callback.pathname !== redirect.pathname
        || callback.username || callback.password || callback.hash) {
        throw new MicrosoftTrialOidcError('oidc_callback_invalid', 'Die Rückleitung der Microsoft-Anmeldung ist ungültig.');
      }

      const { oidc, config } = await configuration();
      let claims;
      try {
        const tokens = await oidc.authorizationCodeGrant(config, callback, {
          expectedState: flow.state,
          expectedNonce: flow.nonce,
          pkceCodeVerifier: flow.codeVerifier,
          idTokenExpected: true,
        });
        claims = tokens.claims();
      } catch {
        throw new MicrosoftTrialOidcError('oidc_rejected', 'Microsoft konnte diese Anmeldung nicht bestätigen.');
      }
      const oldestIssuedAt = Math.floor(flow.startedAt / 1000) - CLOCK_TOLERANCE_SECONDS;
      const newestIssuedAt = Math.floor(now() / 1000) + CLOCK_TOLERANCE_SECONDS;
      if (claims?.iss !== issuer || claims.aud !== audience || !isGuid(claims.tid) || claims.tid.toLowerCase() !== tenant
        || !isGuid(claims.oid) || !Number.isSafeInteger(claims.iat) || claims.iat < oldestIssuedAt || claims.iat > newestIssuedAt) {
        throw new MicrosoftTrialOidcError('oidc_identity_invalid', 'Dieses Microsoft-Konto konnte nicht eindeutig dem Schultenant zugeordnet werden.');
      }
      const name = typeof claims.name === 'string' ? claims.name.trim().slice(0, 120) : '';
      return { tenantId: tenant, objectId: claims.oid.toLowerCase(), name: name || 'Schulkonto' };
    },
  };
}

module.exports = { createMicrosoftTrialOidc, MicrosoftTrialOidcError };
