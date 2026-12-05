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
  UseGuards,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { ThrottlerGuard } from '@nestjs/throttler';
import { parseCookie } from 'cookie';
import type { CookieOptions, Request, Response } from 'express';
import { validateDto } from '../../common/validate-dto.pipe.js';
import { applicationConfig } from '../../config/application.config.js';
import { GoogleCallbackDto } from './dto/google-callback.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { AuthService } from './auth.service.js';
import { GoogleOAuthService } from './google-oauth.service.js';

const REFRESH_COOKIE = 'refresh_token';

@Controller('auth')
@UseGuards(ThrottlerGuard)
export class AuthController {
  private readonly refreshCookie: CookieOptions;
  private readonly googleFlowCookie: CookieOptions;
  private readonly googleFlowCookieName: string;

  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(GoogleOAuthService) private readonly google: GoogleOAuthService,
    @Inject(applicationConfig.KEY) config: ConfigType<typeof applicationConfig>,
  ) {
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
    this.googleFlowCookie = {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: '/',
    };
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
  async beginGoogle(@Res() response: Response) {
    const { url, flow } = await this.google.begin();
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
    @Res({ passthrough: true }) response: Response,
  ) {
    const flow = parseCookie(request.headers.cookie ?? '')[
      this.googleFlowCookieName
    ];
    response.clearCookie(this.googleFlowCookieName, this.googleFlowCookie);
    const identity = await this.google.complete(payload, flow);
    return this.sendTokens(await this.auth.loginWithGoogle(identity), response);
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
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    await this.auth.logout(this.readRefreshToken(request));
    response.clearCookie(REFRESH_COOKIE, this.refreshCookie);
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
