import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';

export const imagePackages = {
  agent: 'bktraffic-agent',
  server: 'bktraffic-server',
} as const;
export type ImageComponent = keyof typeof imagePackages;

export interface ImageVersion {
  tag: string;
  label: string;
  isLatest: boolean;
  publishedAt: string | null;
}

interface ImageCatalog {
  repository: string;
  versions: ImageVersion[];
}

const ttl = 5 * 60_000;
const refreshCooldown = 15_000;
const retryTtl = 60_000;
const imageRepository =
  /^(?:[a-z0-9.-]+(?::[0-9]+)?\/)?[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)+$/;
const packageVersions = z.array(
  z.object({
    created_at: z.iso.datetime({ offset: true }),
    metadata: z
      .object({ container: z.object({ tags: z.array(z.string()) }).optional() })
      .optional(),
  }),
);
const releaseTag = /^v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
const dockerTag = /^[\w][\w.-]{0,127}$/;

@Injectable()
export class VersionsService {
  private readonly logger = new Logger(VersionsService.name);
  private readonly cache = new Map<
    ImageComponent,
    { catalog: ImageCatalog; expiresAt: number; refreshedAt: number }
  >();
  private readonly pending = new Map<ImageComponent, Promise<ImageCatalog>>();
  private readonly lastGood = new Map<ImageComponent, ImageCatalog>();
  readonly owner: string;

  constructor(private readonly config: ConfigService) {
    const owner = config.get<string>('GHCR_OWNER')?.trim();
    this.owner =
      owner && /^[a-z\d]+(?:-[a-z\d]+)*$/i.test(owner)
        ? owner.toLowerCase()
        : 'bktrafficorg';
  }

  private repository(component: ImageComponent) {
    return `ghcr.io/${this.owner}/${imagePackages[component]}`;
  }

  private fallback(component: ImageComponent): ImageCatalog {
    const prefix = `GHCR_${component.toUpperCase()}_FALLBACK`;
    const configuredImage = this.config.get<string>(`${prefix}_IMAGE`)?.trim();
    const repository =
      configuredImage && imageRepository.test(configuredImage)
        ? configuredImage
        : this.repository(component);
    const tags = [
      ...new Set(
        this.config
          .get<string>(`${prefix}_TAGS`)
          ?.split(',')
          .map((tag) => tag.trim())
          .filter((tag) => dockerTag.test(tag)),
      ),
    ];
    if (!tags.length) tags.push('latest');
    return {
      repository,
      versions: tags.map((tag, index) => ({
        tag,
        label: tag,
        isLatest: index === 0,
        publishedAt: null,
      })),
    };
  }

  getVersions(component: ImageComponent, refresh: boolean) {
    const token = this.config.get<string>('GHCR_TOKEN')?.trim();
    const mode = this.config.get<string>(
      `GHCR_${component.toUpperCase()}_MODE`,
    );
    if (mode === 'static' || !token) {
      return Promise.resolve(this.fallback(component));
    }

    const pending = this.pending.get(component);
    if (pending) return pending;
    const cached = this.cache.get(component);
    const now = Date.now();
    if (
      cached &&
      now < cached.expiresAt &&
      (!refresh || now - cached.refreshedAt < refreshCooldown)
    ) {
      return Promise.resolve(cached.catalog);
    }

    const request = this.fetchVersions(component, token)
      .then((versions) => {
        if (!versions.length) throw new Error('No tagged versions');
        const catalog = { repository: this.repository(component), versions };
        this.lastGood.set(component, catalog);
        return { catalog, ttl };
      })
      .catch(() => {
        this.logger.warn(
          `Could not read GHCR package ${imagePackages[component]}`,
        );
        return {
          catalog: this.lastGood.get(component) ?? this.fallback(component),
          ttl: retryTtl,
        };
      })
      .then(({ catalog, ttl: cacheTtl }) => {
        this.cache.set(component, {
          catalog,
          expiresAt: Date.now() + cacheTtl,
          refreshedAt: refresh ? Date.now() : (cached?.refreshedAt ?? 0),
        });
        return catalog;
      })
      .finally(() => this.pending.delete(component));
    this.pending.set(component, request);
    return request;
  }

  private async fetchVersions(
    component: ImageComponent,
    token: string,
  ): Promise<ImageVersion[]> {
    const base = new URL(
      this.config.get<string>('GHCR_API_BASE_URL')?.trim() ||
        'https://api.github.com',
    );
    if (
      base.protocol !== 'https:' ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    ) {
      throw new Error('Invalid GHCR API base URL');
    }

    const scope =
      this.config.get<string>('GHCR_OWNER_TYPE') === 'user' ? 'users' : 'orgs';
    const endpoint = `${base.href.replace(/\/+$/, '')}/${scope}/${this.owner}/packages/container/${imagePackages[component]}/versions`;
    const signal = AbortSignal.timeout(8_000);
    const rows: z.infer<typeof packageVersions> = [];
    for (let page = 1; ; page += 1) {
      const response = await fetch(`${endpoint}?per_page=100&page=${page}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
        },
        redirect: 'error',
        signal,
      });
      if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
      const data = packageVersions.parse(await response.json());
      rows.push(...data);
      if (!response.headers.get('link')?.includes('rel="next"')) break;
    }

    const versions = rows.flatMap(({ created_at: publishedAt, metadata }) => {
      const tags = [
        ...new Set(
          metadata?.container?.tags.filter((tag) => dockerTag.test(tag)),
        ),
      ];
      const latest = tags.includes('latest');
      const preferred =
        tags.find((tag) => releaseTag.test(tag)) ??
        tags.find((tag) => tag !== 'latest') ??
        'latest';
      const date = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC' }).format(
        new Date(publishedAt),
      );
      return tags
        .filter((tag) => tag !== 'latest' || preferred === 'latest')
        .map((tag) => {
          const isLatest = latest && tag === preferred;
          return {
            tag,
            label: `${tag}${isLatest ? ' — Latest' : ''} (${date})`,
            isLatest,
            publishedAt,
          };
        });
    });
    versions.sort(
      (a, b) =>
        Number(b.isLatest) - Number(a.isLatest) ||
        Date.parse(b.publishedAt) - Date.parse(a.publishedAt),
    );
    const seen = new Set<string>();
    const unique = versions.filter(({ tag }) => {
      if (seen.has(tag)) return false;
      seen.add(tag);
      return true;
    });
    return unique;
  }
}
