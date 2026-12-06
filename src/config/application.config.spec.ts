import { parseApplicationConfig } from './application.config.js';

describe('application configuration', () => {
  it('defaults to H3 resolution 12 and overlap threshold 0.5', () => {
    expect(parseApplicationConfig({}).topology).toMatchObject({
      resolution: 12,
      overlapThreshold: 0.5,
    });
  });

  it('accepts overrides, including H3 resolution zero', () => {
    const env = {
      H3RESOLUTION: '0',
      TOPOLOGY_OVERLAP_THRESHOLD: '1',
      REDIS_CACHE_TTL_SECONDS: '60',
    };
    const config = parseApplicationConfig(env);
    expect(config.topology).toMatchObject({
      resolution: 0,
      overlapThreshold: 1,
    });
    expect(config.redis.ttlSeconds).toBe(60);
  });

  it('loads the CARTO key from the runtime environment', () => {
    expect(parseApplicationConfig({}).cartoBasemapKey).toBeNull();
    expect(
      parseApplicationConfig({
        CARTO_BASEMAP_KEY: ' current ',
        VITE_CARTO_BASEMAP_KEY: 'legacy',
      }).cartoBasemapKey,
    ).toBe('current');
    expect(
      parseApplicationConfig({ VITE_CARTO_BASEMAP_KEY: 'legacy' })
        .cartoBasemapKey,
    ).toBe('legacy');
  });

  it('accepts decimal thresholds, MongoDB replica sets, and TLS Redis URLs', () => {
    const config = parseApplicationConfig({
      TOPOLOGY_OVERLAP_THRESHOLD: ' .5 ',
      MONGODB_URI: 'mongodb://db1:27017,db2:27017/bktraffic?replicaSet=rs0',
      REDIS_URL: 'rediss://redis.example.com:6379',
    });
    expect(config.topology.overlapThreshold).toBe(0.5);
    expect(config.mongo.uri).toContain('db1:27017,db2:27017');
    expect(config.redis.url).toBe('rediss://redis.example.com:6379');
  });

  it('enables welcome emails when both SMTP settings are present', () => {
    expect(parseApplicationConfig({}).smtp).toBeUndefined();
    expect(
      parseApplicationConfig({
        SMTP_URL: 'smtps://smtp.example.com:465',
        SMTP_FROM: 'welcome@example.com',
      }).smtp,
    ).toEqual({
      url: 'smtps://smtp.example.com:465',
      from: 'welcome@example.com',
    });
  });

  it('loads bootstrap admin credentials and preserves password whitespace', () => {
    expect(parseApplicationConfig({}).auth.bootstrapAdmin).toBeUndefined();
    expect(
      parseApplicationConfig({
        BKTRAFFIC_BOOTSTRAP_ADMIN_EMAIL: ' Admin@Example.com ',
        BKTRAFFIC_BOOTSTRAP_ADMIN_PASSWORD: ' initial password 1 ',
      }).auth.bootstrapAdmin,
    ).toEqual({
      email: 'admin@example.com',
      password: ' initial password 1 ',
    });
  });

  it.each([
    ['admin@example.com', undefined, 'PASSWORD'],
    [undefined, 'initial password 1', 'EMAIL'],
    ['invalid-email', 'initial password 1', 'EMAIL'],
    ['admin@example.com', 'letters only', 'PASSWORD'],
  ])(
    'rejects incomplete or invalid bootstrap admin credentials',
    (email, password, field) => {
      expect(() =>
        parseApplicationConfig({
          BKTRAFFIC_BOOTSTRAP_ADMIN_EMAIL: email,
          BKTRAFFIC_BOOTSTRAP_ADMIN_PASSWORD: password,
        }),
      ).toThrow(
        `Invalid configuration for BKTRAFFIC_BOOTSTRAP_ADMIN_${field}.`,
      );
    },
  );

  it.each([
    ['H3RESOLUTION', ''],
    ['H3RESOLUTION', '16'],
    ['H3RESOLUTION', '12.5'],
    ['H3RESOLUTION', '0xc'],
    ['TOPOLOGY_OVERLAP_THRESHOLD', '0'],
    ['TOPOLOGY_OVERLAP_THRESHOLD', '50'],
    ['TOPOLOGY_OVERLAP_THRESHOLD', '5e-1'],
    ['MONGODB_URI', 'http://localhost'],
    ['MONGODB_URI', 'mongodb:///bktraffic'],
    ['REDIS_URL', 'http://localhost'],
    ['REDIS_URL', 'redis:///0'],
    ['SMTP_URL', 'http://smtp.example.com'],
    ['FORECAST_TIME_BUCKET_MS', '0'],
    ['FORECAST_TIME_BUCKET_MS', '300000ms'],
  ])('rejects invalid %s=%s', (key, value) => {
    expect(() => parseApplicationConfig({ [key]: value })).toThrow(key);
  });
});
