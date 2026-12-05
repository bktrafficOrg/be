import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
} from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import {
  HumanAuthGuard,
  type HumanRequest,
} from './guards/human-auth.guard.js';
import { PasswordService } from './password.service.js';

const newPassword = z.string().min(12).max(1024);

@Controller('auth/password')
@UseGuards(ThrottlerGuard)
@UsePipes(StandardSchemaValidationPipe)
export class PasswordController {
  constructor(
    @Inject(PasswordService) private readonly passwords: PasswordService,
  ) {}

  @Post('change')
  @UseGuards(HumanAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  change(
    @Body({
      schema: z.strictObject({
        currentPassword: z.string().min(1).max(1024),
        newPassword,
      }),
    })
    body: { currentPassword: string; newPassword: string },
    @Req() request: HumanRequest,
  ) {
    return this.passwords.change(
      request.user,
      body.currentPassword,
      body.newPassword,
    );
  }

  @Post('forgot')
  @HttpCode(HttpStatus.ACCEPTED)
  @Header('Cache-Control', 'no-store')
  requestReset(
    @Body({
      schema: z.strictObject({
        email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
      }),
    })
    body: {
      email: string;
    },
  ) {
    return this.passwords.requestReset(body.email);
  }

  @Post('reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  reset(
    @Body({
      schema: z.strictObject({
        code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
        newPassword,
      }),
    })
    body: {
      code: string;
      newPassword: string;
    },
  ) {
    return this.passwords.reset(body.code, body.newPassword);
  }
}
