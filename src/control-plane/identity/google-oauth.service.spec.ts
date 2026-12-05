import { createHash } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  type GetTokenOptions,
  type Credentials,
  LoginTicket,
  OAuth2Client,
  type VerifyIdTokenOptions,
} from 'google-auth-library';
import { parseApplicationConfig } from '../../config/application.config.js';
import { GoogleOAuthService } from './google-oauth.service.js';

describe('Google authorization code flow', () => {
  const googleClient: {
    getToken(options: GetTokenOptions): Promise<{ tokens: Credentials }>;
    verifyIdToken(options: VerifyIdTokenOptions): Promise<LoginTicket>;
  } = OAuth2Client.prototype;
  const config = parseApplicationConfig({
    GOOGLE_CLIENT_ID: 'test-client',
    GOOGLE_CLIENT_SECRET: 'test-secret',
    GOOGLE_REDIRECT_URI: 'http://localhost:3000/auth/google/callback',
  });
  const service = new GoogleOAuthService(
    config,
    new JwtService({ secret: config.auth.jwtSecret }),
  );
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects a mismatched browser state before exchanging the code', async () => {
    const exchange = vi.spyOn(googleClient, 'getToken');
    const { flow } = await service.begin();
    await expect(
      service.complete({ code: 'example', state: 'a'.repeat(43) }, flow),
    ).rejects.toThrow(UnauthorizedException);
    expect(exchange).not.toHaveBeenCalled();
  });

  it('uses PKCE, validates the token nonce and returns the verified identity', async () => {
    const started = await service.begin();
    const params = new URL(started.url).searchParams;
    const exchange = vi.spyOn(googleClient, 'getToken').mockResolvedValue({
      tokens: { id_token: 'google-id-token' },
    });
    const verified = vi.spyOn(googleClient, 'verifyIdToken').mockResolvedValue(
      new LoginTicket('header', {
        sub: '123456789',
        iss: 'https://accounts.google.com',
        aud: 'test-client',
        nonce: params.get('nonce')!,
        email: 'Owner@Example.com',
        email_verified: true,
        iat: 0,
        exp: 0,
      }),
    );
    const callback = { code: 'example', state: params.get('state')! };
    await expect(service.complete(callback, started.flow)).resolves.toEqual({
      subject: '123456789',
      email: 'owner@example.com',
    });
    const [options] = exchange.mock.calls[0];
    expect(
      createHash('sha256').update(options.codeVerifier!).digest('base64url'),
    ).toBe(params.get('code_challenge'));
    expect(verified).toHaveBeenCalledWith({
      idToken: 'google-id-token',
      audience: 'test-client',
    });

    verified.mockResolvedValue(
      new LoginTicket('header', {
        sub: '123456789',
        iss: 'https://accounts.google.com',
        aud: 'test-client',
        nonce: 'incorrect',
        email: 'Owner@Example.com',
        email_verified: true,
        iat: 0,
        exp: 0,
      }),
    );
    await expect(service.complete(callback, started.flow)).rejects.toThrow(
      UnauthorizedException,
    );

    verified.mockResolvedValue(
      new LoginTicket('header', {
        sub: '123456789',
        iss: 'https://accounts.google.com',
        aud: 'test-client',
        nonce: params.get('nonce')!,
        email: 'owner@example.com',
        email_verified: false,
        iat: 0,
        exp: 0,
      }),
    );
    await expect(service.complete(callback, started.flow)).rejects.toThrow(
      UnauthorizedException,
    );
  });
});
