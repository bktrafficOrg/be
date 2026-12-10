import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import { applicationConfig } from '../../config/application.config.js';
import { emailAddress } from './dto/identity.schemas.js';

const GOOGLE_FLOW_AUDIENCE = 'bktraffic-google-sign-in';
const flowSchema = z.object({
  state: z.string().length(43),
  nonce: z.string().length(43),
  codeVerifier: z.string().min(43).max(128),
});
export type GoogleIdentity = {
  subject: string;
  email: string;
  displayName?: string;
};

@Injectable()
export class GoogleOAuthService {
  private readonly client?: OAuth2Client;
  private readonly clientId?: string;

  constructor(
    @Inject(applicationConfig.KEY) config: ConfigType<typeof applicationConfig>,
    @Inject(JwtService) private readonly jwt: JwtService,
  ) {
    if (config.auth.google) {
      this.clientId = config.auth.google.clientId;
      this.client = new OAuth2Client({
        ...config.auth.google,
        transporterOptions: { timeout: 5000 },
      });
    }
  }

  async begin() {
    const client = this.getClient();
    const { codeVerifier, codeChallenge } =
      await client.generateCodeVerifierAsync();
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const url = new URL(
      client.generateAuthUrl({
        scope: ['openid', 'email'],
        state,
        code_challenge: codeChallenge,
        code_challenge_method: CodeChallengeMethod.S256,
      }),
    );
    url.searchParams.set('nonce', nonce);
    const flow = await this.jwt.signAsync(
      { state, nonce, codeVerifier },
      {
        algorithm: 'HS256',
        audience: GOOGLE_FLOW_AUDIENCE,
        expiresIn: '10m',
      },
    );
    return { url: url.href, flow };
  }

  async complete(
    { code, state }: { code: string; state?: string },
    flowCookie: string | undefined,
  ): Promise<GoogleIdentity> {
    const client = this.getClient();
    try {
      if (!flowCookie || !state) throw new Error('OAuth flow was not started.');
      const flow = flowSchema.parse(
        await this.jwt.verifyAsync(flowCookie, {
          algorithms: ['HS256'],
          audience: GOOGLE_FLOW_AUDIENCE,
        }),
      );
      const actualState = Buffer.from(state);
      const expectedState = Buffer.from(flow.state);
      if (
        actualState.length !== expectedState.length ||
        !timingSafeEqual(actualState, expectedState)
      ) {
        throw new Error('OAuth state mismatch.');
      }
      const { tokens } = await client.getToken({
        code,
        codeVerifier: flow.codeVerifier,
      });
      if (!tokens.id_token) throw new Error('Google ID token missing.');
      const ticket = await client.verifyIdToken({
        idToken: tokens.id_token,
        audience: this.clientId,
      });
      const claims = z
        .object({
          sub: z.string().min(1).max(255),
          email: emailAddress,
          name: z.string().trim().min(1).max(120).optional().catch(undefined),
          nonce: z.literal(flow.nonce),
          email_verified: z.literal(true),
        })
        .parse(ticket.getPayload());
      return {
        subject: claims.sub,
        email: claims.email,
        ...(claims.name && { displayName: claims.name }),
      };
    } catch {
      throw new UnauthorizedException('Google sign-in could not be verified.');
    }
  }

  private getClient() {
    if (!this.client)
      throw new NotFoundException('Google sign-in is disabled.');
    return this.client;
  }
}
