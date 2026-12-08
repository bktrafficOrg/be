import {
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Get,
  Query,
  Req,
  Res,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { SkipThrottle, ThrottlerGuard } from '@nestjs/throttler';
import { parseCookie } from 'cookie';
import type { CookieOptions, Request, Response } from 'express';
import type { z } from 'zod';
import { validateDto } from '../../common/validate-dto.pipe.js';
import { applicationConfig } from '../../config/application.config.js';
import { GoogleCallbackDto } from './dto/google-callback.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { AuthService } from './auth.service.js';
import { GoogleOAuthService } from './google-oauth.service.js';
import { createUserSchema } from './dto/identity.schemas.js';
import { UsersService } from './users.service.js';

const REFRESH_COOKIE = 'refresh_token';

@Controller('auth')
@UseGuards(ThrottlerGuard)
export class AuthController {
  private readonly googleEnabled: boolean;
  private readonly refreshCookie: CookieOptions;
  private readonly googleFlowCookie: CookieOptions;
  private readonly googleConsoleCookieName: string;
  private readonly googleFlowCookieName: string;

  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(GoogleOAuthService) private readonly google: GoogleOAuthService,
    @Inject(applicationConfig.KEY) config: ConfigType<typeof applicationConfig>,
  ) {
    this.googleEnabled = Boolean(config.auth.google);
    const secure = config.auth.secureCookies;
    this.refreshCookie = {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      path: '/auth',
    };
    this.googleFlowCookieName = secure
      ? '__Host-google_oauth_flow'
      : 'google_oauth_flow';
    this.googleConsoleCookieName = this.googleFlowCookieName + '_console';
    this.googleFlowCookie = {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: '/',
    };
  }

  @Get('providers')
  @SkipThrottle()
  providers() {
    return { google: this.googleEnabled };
  }

  @Post('register')
  @UsePipes(StandardSchemaValidationPipe)
  @Header('Cache-Control', 'no-store')
  register(
    @Body({ schema: createUserSchema }) payload: z.infer<typeof createUserSchema>,
  ) {
    return this.users.registerUser(payload);
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async login(
    @Body(validateDto(LoginDto)) payload: LoginDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.sendTokens(await this.auth.login(payload), response);
  }

  @Get('google')
  async beginGoogle(
    @Query('console') console: string | undefined,
    @Res() response: Response,
  ) {
    const { url, flow } = await this.google.begin();
    if (console === '1') {
      response.cookie(this.googleConsoleCookieName, '1', {
        ...this.googleFlowCookie,
        maxAge: 600_000,
      });
    } else {
      response.clearCookie(this.googleConsoleCookieName, this.googleFlowCookie);
    }
    response
      .set('Cache-Control', 'no-store')
      .cookie(this.googleFlowCookieName, flow, {
        ...this.googleFlowCookie,
        maxAge: 600_000,
      })
      .redirect(url);
  }

  @Get('google/callback')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async completeGoogle(
    @Query(validateDto(GoogleCallbackDto, { forbidNonWhitelisted: false }))
    payload: GoogleCallbackDto,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    response.clearCookie(this.googleFlowCookieName, this.googleFlowCookie);
    response.clearCookie(this.googleConsoleCookieName, this.googleFlowCookie);
    if (payload.error !== undefined || !payload.code) {
      response.redirect(302, '/');
      return;
    }
    const cookies = parseCookie(request.headers.cookie ?? '');
    const identity = await this.google.complete(
      { code: payload.code, state: payload.state },
      cookies[this.googleFlowCookieName],
    );
    const tokens = this.sendTokens(
      await this.auth.loginWithGoogle(identity),
      response,
    );
    if (cookies[this.googleConsoleCookieName] === '1') {
      response.redirect(303, '/');
    } else {
      response.json(tokens);
    }
  }

  @Post('refresh')
  @Header('Cache-Control', 'no-store')
  @HttpCode(HttpStatus.OK)
  async refresh(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.sendTokens(
      await this.auth.refresh(this.readRefreshToken(request)),
      response,
    );
  }

  @Post('logout')
  @Header('Cache-Control', 'no-store')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    await this.auth.logout(this.readRefreshToken(request));
    response.clearCookie(REFRESH_COOKIE, this.refreshCookie);
    response.clearCookie(this.googleFlowCookieName, this.googleFlowCookie);
    response.clearCookie(this.googleConsoleCookieName, this.googleFlowCookie);
  }

  private readRefreshToken(request: Request) {
    if (request.headers['x-bktraffic-csrf'] !== '1')
      throw new ForbiddenException();
    return parseCookie(request.headers.cookie ?? '')[REFRESH_COOKIE];
  }

  private sendTokens(
    {
      accessToken,
      refreshToken,
      expiresAt,
    }: Awaited<ReturnType<AuthService['login']>>,
    response: Response,
  ) {
    response.cookie(REFRESH_COOKIE, refreshToken, {
      ...this.refreshCookie,
      expires: expiresAt,
    });
    return { access_token: accessToken };
  }
}
