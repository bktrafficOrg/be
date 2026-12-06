import { randomBytes } from 'node:crypto';
import { registerAs } from '@nestjs/config';
import { mongo } from 'mongoose';
import { z } from 'zod';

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

  return {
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
    },
    smtp,
    payos,
    cartoBasemapKey:
      env.CARTO_BASEMAP_KEY?.trim() ||
      env.VITE_CARTO_BASEMAP_KEY?.trim() ||
      null,
    forecastTimeBucketMs: readInteger('FORECAST_TIME_BUCKET_MS', '300000'),
    tomtom,
    port: readInteger('PORT', '3000', z.int().min(1).max(65_535)),
    agentTimeoutMinutes: readInteger('AGENT_TIMEOUT_MINUTES', '5'),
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
