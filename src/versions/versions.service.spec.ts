import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VersionsService } from './versions.service.js';

function version(created_at: string, ...tags: string[]) {
  return { created_at, metadata: { container: { tags } } };
}

describe('VersionsService', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads all pages, merges latest with its release tag and caches by component', async () => {
    const upstream = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          [
            version('2026-12-11T00:00:00Z'),
            version('2026-12-09T00:00:00Z', 'v1.1.0'),
          ],
          { headers: { Link: '<https://api.github.com/next>; rel="next"' } },
        ),
      )
      .mockResolvedValueOnce(
        Response.json([
          version('2026-12-10T08:00:00Z', 'latest', 'v1', 'v1.2.0'),
        ]),
      )
      .mockImplementation(() =>
        Promise.resolve(
          Response.json([version('2026-12-12T00:00:00Z', 'v2.0.0')]),
        ),
      );
    vi.stubGlobal('fetch', upstream);
    const service = new VersionsService(
      new ConfigService({ GHCR_OWNER: 'test-org', GHCR_TOKEN: 'fake' }),
    );

    const catalog = await service.getVersions('agent', false);
    const { versions } = catalog;
    expect(versions.map(({ tag }) => tag)).toEqual(['v1.2.0', 'v1', 'v1.1.0']);
    expect(versions[0]).toEqual({
      tag: 'v1.2.0',
      label: 'v1.2.0 — Latest (10/12/2026)',
      isLatest: true,
      publishedAt: '2026-12-10T08:00:00Z',
    });
    expect(upstream.mock.calls[1]?.[0]).toContain(
      '/orgs/test-org/packages/container/bktraffic-agent/versions?per_page=100&page=2',
    );
    expect(await service.getVersions('agent', false)).toBe(catalog);
    expect(upstream).toHaveBeenCalledTimes(2);

    await service.getVersions('server', false);
    expect(upstream.mock.calls[2]?.[0]).toContain('/bktraffic-server/versions');
    const [refreshed, concurrent] = await Promise.all([
      service.getVersions('agent', true),
      service.getVersions('agent', true),
    ]);
    expect(refreshed.versions[0]?.tag).toBe('v2.0.0');
    expect(concurrent).toBe(refreshed);
    expect(upstream).toHaveBeenCalledTimes(4);
  });

  it('returns latest when GitHub fails or a token is unavailable', async () => {
    const upstream = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 403 }));
    vi.stubGlobal('fetch', upstream);
    const noToken = new VersionsService(new ConfigService());
    const authenticated = new VersionsService(
      new ConfigService({
        GHCR_OWNER_TYPE: 'user',
        GHCR_OWNER: 'example',
        GHCR_TOKEN: 'fake',
      }),
    );
    expect((await noToken.getVersions('server', false)).versions).toEqual([
      { tag: 'latest', label: 'latest', isLatest: true, publishedAt: null },
    ]);
    expect(upstream).not.toHaveBeenCalled();
    expect(await authenticated.getVersions('server', false)).toEqual({
      ...(await noToken.getVersions('server', false)),
      repository: 'ghcr.io/example/bktraffic-server',
    });
    expect(upstream.mock.calls[0]?.[0]).toContain(
      '/users/example/packages/container/bktraffic-server/versions',
    );
  });

  it('uses a custom HTTPS API and retains the last successful result on failure', async () => {
    const upstream = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json([version('2026-12-10T00:00:00Z', 'v2.0.0')]),
      )
      .mockResolvedValueOnce(Response.json([version('2026-12-10T00:00:00Z')]));
    vi.stubGlobal('fetch', upstream);
    const service = new VersionsService(
      new ConfigService({
        GHCR_TOKEN: 'fake',
        GHCR_API_BASE_URL: 'https://packages.example.com/api/v3/',
        GHCR_AGENT_FALLBACK_IMAGE: 'mirror.example.com/traffic/agent',
        GHCR_AGENT_FALLBACK_TAGS: 'v1.0.0',
      }),
    );
    const live = await service.getVersions('agent', false);
    expect(live.repository).toBe('ghcr.io/bktrafficorg/bktraffic-agent');
    expect(upstream.mock.calls[0]?.[0]).toMatch(
      /^https:\/\/packages\.example\.com\/api\/v3\/orgs\//,
    );
    expect(await service.getVersions('agent', true)).toBe(live);
    expect(await service.getVersions('agent', false)).toBe(live);
  });

  it('uses per-component emergency settings without calling GitHub in static mode', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const service = new VersionsService(
      new ConfigService({
        GHCR_TOKEN: 'fake',
        GHCR_API_BASE_URL: 'http://insecure.example.com',
        GHCR_AGENT_MODE: 'static',
        GHCR_AGENT_FALLBACK_IMAGE: 'mirror.example.com:5000/traffic/agent',
        GHCR_AGENT_FALLBACK_TAGS: 'v2.0.0, invalid tag, v1.0.0, v2.0.0',
        GHCR_SERVER_FALLBACK_TAGS: 'stable',
      }),
    );

    const agent = await service.getVersions('agent', true);
    expect(agent.repository).toBe('mirror.example.com:5000/traffic/agent');
    expect(agent.versions.map(({ tag }) => tag)).toEqual(['v2.0.0', 'v1.0.0']);
    expect(agent.versions[0]?.isLatest).toBe(true);
    const server = await service.getVersions('server', false);
    expect(server.repository).toBe('ghcr.io/bktrafficorg/bktraffic-server');
    expect(server.versions[0]?.tag).toBe('stable');
    expect(upstream).not.toHaveBeenCalled();
  });
});
