import { randomBytes } from 'node:crypto';
import { registerAs } from '@nestjs/config';
import { mongo } from 'mongoose';
import { z } from 'zod';
import {
  emailAddress,
  newPasswordSchema,
} from '../control-plane/identity/dto/identity.schemas.js';

const positiveInteger = z.int().positive();

const integerFromEnv = z.string().refine(isDigits).transform(Number);
const decimalFromEnv = z
  .string()
  .refine((value) => {
    if (isDigits(value)) return true;

    const [whole, fraction, extra] = value.split('.');
    return (
      extra === undefined &&
      fraction !== undefined &&
      (whole === '' || isDigits(whole)) &&
      isDigits(fraction)
    );
  })
  .transform(Number);

const mongoUri = z.string().refine((value) => {
  try {
    // This validates the URI without opening a connection.
    new mongo.MongoClient(value);
    return true;
  } catch {
    return false;
  }
});

const postgresUri = z.string().refine((value) => {
  const url = URL.parse(value);
  return Boolean(
    url?.hostname &&
    url.pathname.length > 1 &&
    ['postgres:', 'postgresql:'].includes(url.protocol),
  );
});

const redisUrl = z.string().refine((value) => {
  const url = URL.parse(value);
  return Boolean(
    url?.hostname && (url.protocol === 'redis:' || url.protocol === 'rediss:'),
  );
});

export function parseApplicationConfig(env: NodeJS.ProcessEnv) {
  function read<T>(key: string, fallback: string, schema: z.ZodType<T>): T {
    const result = schema.safeParse(env[key]?.trim() ?? fallback);
    if (!result.success) {
      throw new Error(`Invalid configuration for ${key}.`);
    }
    return result.data;
  }

  function readInteger(
    key: string,
    fallback: string,
    schema = positiveInteger,
  ) {
    return read(key, fallback, integerFromEnv.pipe(schema));
  }

  const production = env.NODE_ENV === 'production';
  const bootstrapAdminPassword = env.BKTRAFFIC_BOOTSTRAP_ADMIN_PASSWORD;
  let bootstrapAdmin;
  if (env.BKTRAFFIC_BOOTSTRAP_ADMIN_EMAIL?.trim() || bootstrapAdminPassword) {
    const email = read('BKTRAFFIC_BOOTSTRAP_ADMIN_EMAIL', '', emailAddress);
    const password = newPasswordSchema.safeParse(bootstrapAdminPassword);
    if (!password.success) {
      throw new Error(
        'Invalid configuration for BKTRAFFIC_BOOTSTRAP_ADMIN_PASSWORD.',
      );
    }
    bootstrapAdmin = { email, password: password.data };
  }

  const googleKeys = [
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'GOOGLE_REDIRECT_URI',
  ] as const;
  const google = googleKeys.some((key) => env[key]?.trim())
    ? {
        clientId: read('GOOGLE_CLIENT_ID', '', z.string().min(1)),
        clientSecret: read('GOOGLE_CLIENT_SECRET', '', z.string().min(1)),
        redirectUri: read(
          'GOOGLE_REDIRECT_URI',
          '',
          z.url().refine((uri) => {
            const url = new URL(uri);
            return (
              url.protocol === 'https:' ||
              (!production &&
                url.protocol === 'http:' &&
                ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
            );
          }),
        ),
      }
    : undefined;

  const smtp =
    env.SMTP_URL?.trim() || env.SMTP_FROM?.trim()
      ? {
          url: read(
            'SMTP_URL',
            '',
            z.url().refine((value) => {
              const url = new URL(value);
              return Boolean(
                url.hostname && ['smtp:', 'smtps:'].includes(url.protocol),
              );
            }),
          ),
          from: read('SMTP_FROM', '', z.email()),
          fromName: env.SMTP_FROM_NAME?.trim() || 'BKTraffic',
        }
      : undefined;

  const payosKeys = [
    'PAYOS_CLIENT_ID',
    'PAYOS_API_KEY',
    'PAYOS_CHECKSUM_KEY',
    'PAYOS_RETURN_URL',
    'PAYOS_CANCEL_URL',
  ] as const;
  const httpsUrl = z.url({ protocol: /^https$/ });
  const tomtomUrl = httpsUrl.refine((value) => {
    const { username, password, search, hash } = new URL(value);
    return !(username || password || search || hash);
  });
  const tomtomApiKey = env.TOMTOM_API_KEY?.trim();
  const tomtom = tomtomApiKey
    ? {
        apiKey: tomtomApiKey,
        flowSegmentUrl: read('TOMTOM_FLOW_SEGMENT_URL', '', tomtomUrl),
        searchUrl: read(
          'TOMTOM_SEARCH_URL',
          'https://api.tomtom.com/search/2/search',
          tomtomUrl,
        ),
        reverseUrl: read(
          'TOMTOM_REVERSE_URL',
          'https://api.tomtom.com/search/2/reverseGeocode',
          tomtomUrl,
        ),
        timeoutMs: readInteger(
          'TOMTOM_TIMEOUT_MS',
          '',
          z.int().min(1).max(2_147_483_647),
        ),
      }
    : undefined;
  const payos = payosKeys.some((key) => env[key]?.trim())
    ? {
        clientId: read('PAYOS_CLIENT_ID', '', z.string().min(1)),
        apiKey: read('PAYOS_API_KEY', '', z.string().min(1)),
        checksumKey: read('PAYOS_CHECKSUM_KEY', '', z.string().min(1)),
        returnUrl: read('PAYOS_RETURN_URL', '', httpsUrl),
        cancelUrl: read('PAYOS_CANCEL_URL', '', httpsUrl),
      }
    : undefined;

  const forecastLevels = {
    free_flow: read(
      'FORECAST_FREE_FLOW_RATIO',
      '0.75',
      decimalFromEnv.pipe(z.number().positive().max(1.5)),
    ),
    slow: read(
      'FORECAST_SLOW_RATIO',
      '0.5',
      decimalFromEnv.pipe(z.number().positive().max(1.5)),
    ),
    congested: read(
      'FORECAST_CONGESTED_RATIO',
      '0.3',
      decimalFromEnv.pipe(z.number().positive().max(1.5)),
    ),
  };
  if (!(
    forecastLevels.free_flow > forecastLevels.slow &&
    forecastLevels.slow > forecastLevels.congested
  )) {
    throw new Error(
      'Expected FORECAST_FREE_FLOW_RATIO > FORECAST_SLOW_RATIO > FORECAST_CONGESTED_RATIO.',
    );
  }

  const welcomeDashboardUrl = env.WELCOME_DASHBOARD_URL?.trim()
    ? read('WELCOME_DASHBOARD_URL', '', z.url({ protocol: /^https?$/ }))
    : new URL('/console', google?.redirectUri ?? 'http://localhost:3000').href;

  return {
    agentMaxManagedNodes: readInteger('AGENT_MAX_MANAGED_NODES', '12'),
    agentLeaseTtlSeconds: readInteger('AGENT_LEASE_TTL_SECONDS', '90'),
    agentRateLimitPerMinute: readInteger('AGENT_RATE_LIMIT_PER_MINUTE', '25'),
    welcomeDashboardUrl,
    auth: {
      jwtSecret: read(
        'AUTH_JWT_SECRET',
        production ? '' : randomBytes(32).toString('base64url'),
        z.string().min(32),
      ),
      secureCookies: read(
        'AUTH_SECURE_COOKIES',
        production ? 'true' : 'false',
        (production ? z.literal('true') : z.enum(['true', 'false'])).transform(
          (value) => value === 'true',
        ),
      ),
      google,
      bootstrapAdmin,
    },
    smtp,
    payos,
    agentSlotPriceVnd: readInteger(
      'AGENT_SLOT_PRICE_VND',
      '2000',
      z.int().min(1).max(42_949_672),
    ),
    cartoBasemapKey:
      env.CARTO_BASEMAP_KEY?.trim() ||
      env.VITE_CARTO_BASEMAP_KEY?.trim() ||
      null,
    forecastTimeBucketMs: readInteger('FORECAST_TIME_BUCKET_MS', '300000'),
    forecast: {
      maxClockSkewSeconds: readInteger(
        'FORECAST_MAX_CLOCK_SKEW_SECONDS',
        '30',
        z.int().nonnegative(),
      ),
      retentionSeconds: readInteger(
        'FORECAST_RETENTION_SECONDS',
        '604800',
        z.int().min(1).max(2_147_483_647),
      ),
      staleMinutes: readInteger('FORECAST_STALE_MINUTES', '30'),
      disputeSpread: read(
        'FORECAST_DISPUTE_SPREAD',
        '0.35',
        decimalFromEnv.pipe(z.number().min(0).max(1.5)),
      ),
      defaultFreeFlowSpeed: read(
        'FORECAST_DEFAULT_FREE_FLOW_SPEED',
        '40',
        decimalFromEnv.pipe(z.number().positive()),
      ),
      levels: forecastLevels,
    },
    tomtom,
    port: readInteger('PORT', '3000', z.int().min(1).max(65_535)),
    agentTimeoutMinutes: readInteger('AGENT_TIMEOUT_MINUTES', '5'),
    nodeSubmissionTimeoutMs:
      1.5 * readInteger('NODE_SUBMISSION_BUCKET_MINUTES', '15') * 60_000,
    flHeartbeatTimeoutSeconds: readInteger(
      'FL_HEARTBEAT_TIMEOUT_SECONDS',
      '120',
    ),
    topology: {
      resolution: readInteger('H3RESOLUTION', '12', z.int().min(0).max(15)),
      overlapThreshold: read(
        'TOPOLOGY_OVERLAP_THRESHOLD',
        '0.5',
        decimalFromEnv.pipe(z.number().gt(0).max(1)),
      ),
      maxPoints: readInteger('TOPOLOGY_MAX_POINTS', '2000', z.int().min(2)),
      maxTraversedCells: readInteger('TOPOLOGY_MAX_TRAVERSED_CELLS', '20000'),
    },
    postgres: {
      uri: read(
        'POSTGRES_URL',
        production
          ? ''
          : 'postgresql://bktraffic:bktraffic@127.0.0.1:5432/bktraffic',
        postgresUri,
      ),
      timeoutMs: readInteger('POSTGRES_TIMEOUT_MS', '5000'),
    },
    mongo: {
      uri: read('MONGODB_URI', 'mongodb://127.0.0.1:27017/bktraffic', mongoUri),
      timeoutMs: readInteger('MONGODB_TIMEOUT_MS', '5000'),
    },
    redis: {
      url: read('REDIS_URL', 'redis://127.0.0.1:6379', redisUrl),
      ttlSeconds: readInteger('REDIS_CACHE_TTL_SECONDS', '300'),
      timeoutMs: readInteger('REDIS_TIMEOUT_MS', '1000'),
    },
  };
}

function isDigits(value: string) {
  for (const char of value) {
    if (char < '0' || char > '9') return false;
  }
  return value.length > 0;
}

export const applicationConfig = registerAs('application', () =>
  parseApplicationConfig(process.env),
);
