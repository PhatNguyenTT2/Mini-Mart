'use strict';

const ALLOWED_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * Validate that a database URL is set and targets localhost or 127.0.0.1.
 * Refuses any remote host so local scripts never write to production.
 *
 * @param {string} envName
 * @param {string | undefined} rawUrl
 * @param {{ allowDockerHostRewrite?: boolean }} [options]
 * @returns {{ connectionString: string, host: string, port: number, database: string, ssl: false }}
 */
function assertLocalDbUrl(envName, rawUrl, { allowDockerHostRewrite = false } = {}) {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw new Error(`${envName} is required and must point to localhost or 127.0.0.1`);
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (err) {
    throw new Error(`${envName} is not a valid URL: ${err.message}`);
  }

  if (allowDockerHostRewrite && parsed.hostname === 'host.docker.internal') {
    parsed.hostname = '127.0.0.1';
  }

  if (!ALLOWED_LOCAL_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `Refusing to run against non-local host "${parsed.hostname}" for ${envName}. Only localhost or 127.0.0.1 is allowed.`
    );
  }

  return {
    connectionString: parsed.toString(),
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 5432,
    database: parsed.pathname.replace(/^\//, ''),
    ssl: false
  };
}

/**
 * Strict wrapper without Docker hostname rewriting for legacy scripts.
 */
function requireEnvDbUrl(envName, rawUrl) {
  return assertLocalDbUrl(envName, rawUrl, { allowDockerHostRewrite: false });
}

module.exports = {
  ALLOWED_LOCAL_HOSTS,
  assertLocalDbUrl,
  requireEnvDbUrl
};
